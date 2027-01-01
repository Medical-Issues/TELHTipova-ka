const fs = require("fs");
require("crypto");
const express = require("express");
const router = express.Router();
const path = require('path');
const {
    requireLogin, prepareDashboardData, getGroupDisplayLabel, generateLeftPanel,
    getLeagueStatusData, getTableTipsData, checkAndApplyTableTipsLockers,
    generateTimeWidget, getAllowedLeagues, createMatchImage, logUserAction, renderErrorHtml
} = require("../utils/fileUtils");
const { Users, Matches, TableTips, ChosenSeason, Players, Settings, Teams, Faq, TeamLinks, TeamLinkExclusions, LeagueBrandings, TeamBonuses, Leagues, LeagueStatus} = require('../utils/mongoDataAccess');
const { buildStatisticsBoard } = require('../utils/statisticsBoard');
const { getStandingsCriteria, rankTeams } = require('../utils/standings');
const { calculateTeamMatchStats } = require('../utils/teamMatchStats');
const { isRegularSeasonFinished: calculateRegularSeasonFinished } = require('../utils/regularSeasonCompletion');
const { buildTeamStatisticsOverview, buildTeamStatisticsDetail } = require('../utils/teamStatistics');
const { formatMatchScore, getMatchDecisionLabel, serializePlayedMatch } = require('../utils/matchDecision');
const { FRIENDLY_LEAGUE_NAME, isFriendlyMatch, isVisibleFriendlyMatch } = require('../utils/matchType');
const { getFriendlyMatchTip, getFriendlyMatchTipPoints, getFriendlyMatchTipLeaderboard } = require('../utils/friendlyMatchTips');
const { resolveDefaultLeague } = require('../utils/upcomingDefaultLeague');
const { getZoneProbabilityJob, retryZoneProbabilityCalculation } = require('../utils/zoneProbabilityService');
const { summarizePendingMatches } = require('../utils/pendingMatchSummary');
const {
    getLeagueBrandingImageFilename,
    findLeagueBranding,
    getLeagueBrandingStyle,
    getLeagueBrandingVariables
} = require('../utils/leagueBranding');
const { applySeasonalTheme } = require('../utils/seasonalThemes');
const escapeHtml = require('escape-html');

function renderFriendlyTipsLeftPanel(matches, users, season, publicFriendlyTeamIds) {
    const visibleMatches = publicFriendlyTeamIds
        ? matches.filter(match => isVisibleFriendlyMatch(match, publicFriendlyTeamIds))
        : matches;
    const leaderboard = getFriendlyMatchTipLeaderboard(visibleMatches, users, season);
    const tableRows = leaderboard.map((tipper, index) => `
        <tr>
            <td class="rank-cell"><span class="rank-badge rank-${index + 1}">${index + 1}.</span></td>
            <td><strong>${escapeHtml(tipper.username)}</strong></td>
            <td class="points numbers" style="text-align:center;"><span class="points-pill">${tipper.points} b</span></td>
            <td class="numbers" style="text-align:center;">${tipper.evaluated}</td>
        </tr>`).join('');

    return `
    <section class="stats-container">
        <div class="left-panel">
            <section class="global_stats modern-stats-card">
                <div class="stats-card-header"><div class="stats-card-title">🤝 Body tipérů · přátelská utkání</div></div>
                <div class="table-responsive-wrapper">
                    <table class="points-table stats-overview-table">
                        <thead><tr><th class="position">Místo</th><th>Tipér</th><th style="text-align:center;">Body</th><th style="text-align:center;">Vyhodnoceno</th></tr></thead>
                        <tbody>${tableRows || '<tr><td colspan="4" style="text-align:center;color:var(--text-dim);">Zatím nejsou vyhodnocené tipy.</td></tr>'}</tbody>
                    </table>
                </div>
            </section>
            <aside class="friendly-league-notice"><span>🤝 Přátelská utkání</span><p>Body se počítají pouze za správné tipy a nezapočítávají se do soutěžních tabulek.</p></aside>
        </div>
    </section>`;
}

function isTransferEnabledForSeason(transferLeagues, season, leagueName) {
    if (leagueName === FRIENDLY_LEAGUE_NAME) return true;
    if (Array.isArray(transferLeagues)) {
        return transferLeagues.includes(leagueName);
    }

    const seasonLeagues = transferLeagues?.[season];
    if (Array.isArray(seasonLeagues)) {
        return seasonLeagues.includes(leagueName);
    }
    if (seasonLeagues && typeof seasonLeagues === 'object') {
        return seasonLeagues[leagueName] === true;
    }
    return false;
}

function buildTeamStandingsPositions(teams, matches, season, liga, leagueObj, bonusesBySeason, statusData) {
    const calculated = calculateTeamMatchStats(matches, teams, { season, liga });
    const regularSeasonFinished = calculateRegularSeasonFinished(statusData?.[season]?.[liga] || {}, matches, {
        season,
        liga,
        maxMatches: leagueObj?.maxMatches
    });
    const leagueBonuses = bonusesBySeason?.[season]?.[liga] || {};
    const scoredTeams = teams.map(team => {
        const stats = calculated[String(team.id)] || {};
        let bonus = leagueBonuses[team.id] ?? leagueBonuses[String(team.id)] ?? {};
        if (typeof bonus === 'number') bonus = { points: bonus };
        const previousStats = team.stats?.[season] || {};
        const teamStats = {
            ...previousStats,
            ...stats,
            points: (stats.points || 0) + (Number(bonus.points) || 0),
            gf: (stats.gf || 0) + (Number(bonus.gf) || 0),
            ga: (stats.ga || 0) + (Number(bonus.ga) || 0),
            tiebreaker: Number(bonus.tiebreaker ?? previousStats.tiebreaker) || 0
        };
        return { ...team, stats: { ...(team.stats || {}), [season]: teamStats } };
    });
    const scores = Object.fromEntries(scoredTeams.map(team => [String(team.id), {
        gf: team.stats[season].gf,
        ga: team.stats[season].ga
    }]));
    const groups = new Map();
    scoredTeams.forEach(team => {
        const group = leagueObj?.isMultigroup ? String(team.group || 1) : 'default';
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group).push(team);
    });

    const positions = new Map();
    for (const group of groups.values()) {
        let criteria;
        try {
            const stage = regularSeasonFinished ? 'group' : 'groupInProgress';
            criteria = getStandingsCriteria(leagueObj || {}, stage);
        } catch (error) {
            criteria = getStandingsCriteria({}, 'group');
        }
        const ranked = rankTeams(group, { season, matches, liga, scores, criteria });
        ranked.forEach((team, index) => positions.set(String(team.id), index + 1));
    }
    return positions;
}

async function getTeamStatisticsContext(req) {
    const seasonParam = req.query.season;
    const leagueParam = req.query.league ?? req.query.liga;
    if ((seasonParam !== undefined && typeof seasonParam !== 'string') ||
        (leagueParam !== undefined && typeof leagueParam !== 'string')) {
        return { error: 'Vyberte platnou sezónu a ligu.' };
    }
    if ((seasonParam !== undefined && (!seasonParam.trim() || seasonParam.length > 100)) ||
        (leagueParam !== undefined && (!leagueParam.trim() || leagueParam.length > 100))) {
        return { error: 'Vyberte platnou sezónu a ligu.' };
    }

    const chosenSeason = await ChosenSeason.findAll();
    const season = String((seasonParam || chosenSeason || '')).trim();
    if (!season || season.length > 100) return { error: 'Vyberte platnou sezónu a ligu.' };

    const [allowedLeagues, settings, allSeasonMatches] = await Promise.all([
        getAllowedLeagues(season),
        Settings.findAll(),
        Matches.findMany({ season })
    ]);
    const defaultLeague = resolveDefaultLeague(
        settings?.defaultLeague?.[season],
        allowedLeagues,
        allSeasonMatches,
        { season }
    );
    const liga = String((leagueParam || defaultLeague)).trim();
    if (!liga || liga.length > 100) return { error: 'Vyberte platnou sezónu a ligu.' };

    const [allTeams, leaguesData, bonusesBySeason, statusData] = await Promise.all([
        Teams.findMany({ season, liga }),
        Leagues.findAll(),
        TeamBonuses.findAll(),
        LeagueStatus.findAll()
    ]);
    const matches = (Array.isArray(allSeasonMatches) ? allSeasonMatches : [])
        .filter(match => String(match?.liga) === liga);
    const leagueObj = (leaguesData?.[season]?.leagues || []).find(item => String(item?.name ?? item) === liga) || null;
    if (!allowedLeagues.includes(liga) && !leagueObj && !allTeams.length && !matches.length) {
        return { error: 'Vyberte platnou sezónu a ligu.' };
    }

    const teams = (Array.isArray(allTeams) ? allTeams : []).filter(team => team.active === true);
    return { season, liga, teams, matches: Array.isArray(matches) ? matches : [], leagueObj, bonusesBySeason, statusData };
}

function toPragueDateTime(value) {
    if (!value) return null;
    const rawValue = value instanceof Date ? value.toISOString() : String(value);
    if (!/[zZ]|[+-]\d{2}:\d{2}$/.test(rawValue)) {
        return rawValue.replace(' ', 'T').slice(0, 16);
    }

    const date = new Date(rawValue);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleString('sv-SE', { timeZone: 'Europe/Prague', hour12: false }).replace(' ', 'T').slice(0, 16);
}

// Převede "YYYY-MM-DDTHH:MM" (pražský wall-clock z toPragueDateTime) na epoch ms
function pragueWallTimeToEpoch(pragueStr) {
    if (!pragueStr) return null;
    const guess = new Date(pragueStr + ':00Z');
    if (Number.isNaN(guess.getTime())) return null;
    const pragueOfGuess = guess.toLocaleString('sv-SE', { timeZone: 'Europe/Prague', hour12: false }).replace(' ', 'T').slice(0, 16);
    const diffMs = new Date(pragueStr + ':00Z') - new Date(pragueOfGuess + ':00Z');
    return guess.getTime() + diffMs;
}

// Jednoduchá XSS ochrana - sanitizace HTML tagů
function sanitizeInput(input) {
    if (typeof input !== 'string') return input;
    return input
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#x27;')
        .replace(/&/g, '&amp;');
}

// Middleware pro sanitizaci req.body
function sanitizeBody(req, res, next) {
    if (req.body) {
        for (const key in req.body) {
            if (typeof req.body[key] === 'string') {
                req.body[key] = sanitizeInput(req.body[key]);
            }
        }
    }
    next();
}

router.use(sanitizeBody);

// Middleware pro zajištění CSRF tokenu v session
router.use((req, res, next) => {
    if (!req.session.csrfToken) {
        req.session.csrfToken = require('crypto').randomBytes(32).toString('hex');
        req.session.save((err) => {
            if (err) console.error('Chyba při ukládání session:', err);
        });
    }
    next();
});

async function applyLeagueBrandingToContent(req, html, settingsData = null) {
    if (['/history', '/statistics', '/faq', '/calendar'].includes(req.path)) return html;

    let season = req.query.season;
    let league = req.query.liga;
    if (req.path === '/image-exporter') {
        if (req.query.exporterSeason && req.query.exporterSeason !== 'all') season = req.query.exporterSeason;
        if (req.query.exporterLiga && req.query.exporterLiga !== 'all') league = req.query.exporterLiga;
    }

    if (!season || typeof season !== 'string') season = await ChosenSeason.findAll();
    if (!league || typeof league !== 'string') {
        const [settings, allowedLeagues] = await Promise.all([
            settingsData === null ? Settings.findAll() : settingsData,
            getAllowedLeagues(season)
        ]);
        const defaultLeague = settings?.defaultLeague?.[season];
        league = req.resolvedDefaultLeague && allowedLeagues.includes(req.resolvedDefaultLeague)
            ? req.resolvedDefaultLeague
            : defaultLeague && allowedLeagues.includes(defaultLeague)
            ? defaultLeague
            : (allowedLeagues.find(name => name !== FRIENDLY_LEAGUE_NAME) || allowedLeagues[0] || '');
    }
    if (!season || !league) return html;

    const brandings = await LeagueBrandings.findAll();
    const branding = findLeagueBranding(brandings, league, season);
    if (!branding) return html;

    const logo = getLeagueBrandingImageFilename(branding.logo);
    const safeLeague = escapeHtml(league);
    const safeSeason = escapeHtml(season);
    const logoHtml = logo
        ? `<img src="/images/${encodeURIComponent(logo)}" alt="" class="league-branding-content-logo">`
        : '';
    const contentBrand = `<div class="league-branding-content">${logoHtml}<span>${safeLeague}</span><small>Sezóna ${safeSeason}</small></div>`;
    const standaloneContentBrand = contentBrand.replace('class="league-branding-content"', 'class="league-branding-content league-branding-content-standalone"');
    const addBranding = (openingTag, attributes) => {
        let themedTag = openingTag.replace(/>$/, ` ${attributes}>`);
        const styleAttribute = themedTag.match(/\sstyle=(["'])([\s\S]*?)\1/i);
        if (styleAttribute) {
            themedTag = themedTag.replace(styleAttribute[0], ` style="${styleAttribute[2]}; ${getLeagueBrandingStyle(branding)}"`);
        } else {
            themedTag = themedTag.replace(/>$/, ` style="${getLeagueBrandingStyle(branding)}">`);
        }
        return themedTag;
    };
    const brandedHtml = html
        .replace(/<html\b[^>]*>/i, openingTag => addBranding(openingTag, 'data-league-branding="true"'))
        .replace(/<body\b[^>]*>/i, openingTag => addBranding(openingTag, 'data-league-branding="true"'))
        .replace(/<main\b[^>]*>/i, openingTag => addBranding(openingTag, `data-league-branding="true" data-league-name="${safeLeague}" data-league-season="${safeSeason}"`));
    const mainTag = brandedHtml.match(/<main\b[^>]*>/i);
    if (!mainTag) return brandedHtml;

    const contentStart = mainTag.index + mainTag[0].length;
    const beforeContent = brandedHtml.slice(0, contentStart);
    const afterContent = brandedHtml.slice(contentStart);
    const sectionHeaderPattern = /<div\b(?=[^>]*\bclass=["'][^"']*\bsection-header\b[^"']*["'])[^>]*>/i;
    if (sectionHeaderPattern.test(afterContent)) {
        return beforeContent + afterContent.replace(sectionHeaderPattern, openingTag => `${openingTag}${contentBrand}`);
    }
    return beforeContent + standaloneContentBrand + afterContent;
}

router.use((req, res, next) => {
    const send = res.send;
    res.send = function sendWithLeagueBranding(body) {
        if (typeof body !== 'string' || !body.includes('<body class="usersite">')) {
            return send.call(this, body);
        }

        Settings.findAll()
            .then(settings => applyLeagueBrandingToContent(req, body, settings)
                .then(html => send.call(this, applySeasonalTheme(html, settings))))
            .catch(error => {
                console.error('Chyba při aplikaci vzhledu lig na obsah:', error);
                send.call(this, body);
            });
        return this;
    };
    next();
});

async function renderUserHeader({ username, selectedLiga, uniqueLeagues = [], activeTab = 'matches', csrfToken = '', timeWidgetHtml = '', headerCenterHtml = '' }) {
    const initials = (username ? username.substring(0, 2).toUpperCase() : 'U');
    const isFriendlyLeague = selectedLiga === FRIENDLY_LEAGUE_NAME;
    const escapeHtml = (value = '') => String(value).replace(/[&<>"']/g, (char) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    })[char]);
    return `
    <header class="app-header">
        <script>
            (() => {
                const beginNavigation = () => document.body.classList.add('is-navigating');

                document.addEventListener('click', (event) => {
                    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

                    const target = event.target instanceof Element ? event.target : event.target.parentElement;
                    const link = target?.closest('a[href]');
                    if (!link || (link.target && link.target !== '_self') || link.hasAttribute('download')) return;

                    const destination = new URL(link.href, window.location.href);
                    if (destination.origin !== window.location.origin || destination.href === window.location.href) return;
                    if (destination.pathname === window.location.pathname && destination.search === window.location.search && destination.hash) return;

                    beginNavigation();
                });

                document.addEventListener('submit', (event) => {
                    if (event.defaultPrevented) return;
                    if (event.target instanceof HTMLFormElement && event.target.method.toLowerCase() === 'get') beginNavigation();
                });

                document.addEventListener('click', (event) => {
                    const target = event.target instanceof Element ? event.target : event.target.parentElement;
                    const menuToggle = target?.closest('.mobile-nav-toggle');
                    if (menuToggle) {
                        const header = menuToggle.closest('.app-header');
                        const isExpanded = menuToggle.getAttribute('aria-expanded') === 'true';
                        header?.classList.toggle('is-mobile-menu-open', !isExpanded);
                        menuToggle.setAttribute('aria-expanded', String(!isExpanded));
                        menuToggle.setAttribute('aria-label', isExpanded ? 'Otevřít navigaci' : 'Zavřít navigaci');
                        menuToggle.querySelector('span').textContent = isExpanded ? 'Menu' : 'Zavřít';
                        return;
                    }

                    if (target?.closest('.nav-pills a')) {
                        const header = target.closest('.app-header');
                        header?.classList.remove('is-mobile-menu-open');
                        const toggle = header?.querySelector('.mobile-nav-toggle');
                        toggle?.setAttribute('aria-expanded', 'false');
                        toggle?.setAttribute('aria-label', 'Otevřít navigaci');
                        if (toggle) toggle.querySelector('span').textContent = 'Menu';
                    }

                    const trigger = target?.closest('.league-select-trigger');
                    const openDropdown = document.querySelector('.league-select-wrap.is-open');

                    if (trigger) {
                        const dropdown = trigger.closest('.league-select-wrap');
                        const willOpen = !dropdown.classList.contains('is-open');
                        openDropdown?.classList.remove('is-open');
                        openDropdown?.querySelector('.league-select-trigger')?.setAttribute('aria-expanded', 'false');
                        if (openDropdown) openDropdown.querySelector('.league-select-menu').hidden = true;
                        dropdown.classList.toggle('is-open', willOpen);
                        trigger.setAttribute('aria-expanded', String(willOpen));
                        dropdown.querySelector('.league-select-menu').hidden = !willOpen;
                        if (willOpen) dropdown.querySelector('[role="option"]')?.focus();
                        return;
                    }

                    if (openDropdown && !openDropdown.contains(target)) {
                        openDropdown.classList.remove('is-open');
                        openDropdown.querySelector('.league-select-trigger')?.setAttribute('aria-expanded', 'false');
                        openDropdown.querySelector('.league-select-menu').hidden = true;
                    }
                });

                document.addEventListener('keydown', (event) => {
                    if (event.key === 'Escape') {
                        const header = document.querySelector('.app-header.is-mobile-menu-open');
                        if (header) {
                            header.classList.remove('is-mobile-menu-open');
                            const toggle = header.querySelector('.mobile-nav-toggle');
                            toggle?.setAttribute('aria-expanded', 'false');
                            toggle?.setAttribute('aria-label', 'Otevřít navigaci');
                            if (toggle) toggle.querySelector('span').textContent = 'Menu';
                        }
                    }

                    const dropdown = event.target.closest?.('.league-select-wrap.is-open');
                    if (!dropdown) return;
                    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                        const options = [...dropdown.querySelectorAll('[role="option"]')];
                        const currentIndex = options.indexOf(document.activeElement);
                        const nextIndex = event.key === 'ArrowDown'
                            ? (currentIndex + 1) % options.length
                            : (currentIndex - 1 + options.length) % options.length;
                        event.preventDefault();
                        options[nextIndex]?.focus();
                        return;
                    }
                    if (event.key !== 'Escape') return;
                    dropdown.classList.remove('is-open');
                    dropdown.querySelector('.league-select-menu').hidden = true;
                    const trigger = dropdown.querySelector('.league-select-trigger');
                    trigger?.setAttribute('aria-expanded', 'false');
                    trigger?.focus();
                });

                const sizeLeagueDropdowns = () => {
                    document.querySelectorAll('.league-select-wrap').forEach((dropdown) => {
                        const trigger = dropdown.querySelector('.league-select-trigger');
                        const label = dropdown.querySelector('.league-select-label');
                        const options = [...dropdown.querySelectorAll('.league-select-option')];
                        if (!trigger || !label || options.length === 0) return;

                        const probe = document.createElement('span');
                        const optionStyle = getComputedStyle(options[0]);
                        Object.assign(probe.style, {
                            position: 'fixed',
                            visibility: 'hidden',
                            whiteSpace: 'nowrap',
                            fontFamily: optionStyle.fontFamily,
                            fontSize: optionStyle.fontSize,
                            fontWeight: optionStyle.fontWeight,
                            letterSpacing: optionStyle.letterSpacing,
                        });
                        document.body.append(probe);

                        const longestOptionWidth = Math.max(...options.map((option) => {
                            probe.textContent = option.textContent.replace('✓', '').trim();
                            return probe.getBoundingClientRect().width;
                        }));
                        probe.remove();

                        const triggerStyle = getComputedStyle(trigger);
                        const labelWidth = label.getBoundingClientRect().width;
                        const horizontalPadding = parseFloat(triggerStyle.paddingLeft) + parseFloat(triggerStyle.paddingRight);
                        const gaps = 16;
                        const chevron = 7;
                        const border = parseFloat(triggerStyle.borderLeftWidth) + parseFloat(triggerStyle.borderRightWidth);
                        const width = Math.ceil(longestOptionWidth + labelWidth + horizontalPadding + gaps + chevron + border);
                        dropdown.style.width = width + 'px';
                    });
                };

                if (document.readyState === 'loading') {
                    document.addEventListener('DOMContentLoaded', sizeLeagueDropdowns, { once: true });
                } else {
                    sizeLeagueDropdowns();
                }
                window.addEventListener('resize', sizeLeagueDropdowns);

                window.addEventListener('pageshow', () => document.body.classList.remove('is-navigating'));
            })();
        </script>
        <div class="header-top">
            <div class="header-brand-row">
                <a href="/?liga=${encodeURIComponent(selectedLiga || '')}" class="brand">
                    <img class="brand-logo-img" src="/images/logo.png" alt="Logo">
                    <div class="brand-title">Tipovačka<span>.</span></div>
                </a>
                <button type="button" class="mobile-nav-toggle" aria-controls="user-main-navigation" aria-expanded="false" aria-label="Otevřít navigaci">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
                        <path d="M4 6h16M4 12h16M4 18h16"></path>
                    </svg>
                    <span>Menu</span>
                </button>
            </div>

            <nav class="nav-pills" id="user-main-navigation" aria-label="Hlavní navigace">
                <a href="/?liga=${encodeURIComponent(selectedLiga || '')}" class="nav-pill ${activeTab === 'matches' ? 'active' : ''}">Zápasy</a>
                ${!isFriendlyLeague ? `<a href="/table-tip?liga=${encodeURIComponent(selectedLiga || '')}" class="nav-pill ${activeTab === 'table-tip' ? 'active' : ''}">Základní část</a>` : ''}
                ${!isFriendlyLeague ? `<a href="/prestupy?liga=${encodeURIComponent(selectedLiga || '')}" class="nav-pill ${activeTab === 'prestupy' ? 'active' : ''}">Přestupy</a>` : ''}
                <a href="/image-exporter?liga=${encodeURIComponent(selectedLiga || '')}" class="nav-pill ${activeTab === 'exporter' ? 'active' : ''}">Exportér</a>
                <a href="/statistics" class="nav-pill ${activeTab === 'statistics' ? 'active' : ''}">Statistiky</a>
                <a href="/calendar" class="nav-pill ${activeTab === 'calendar' ? 'active' : ''}">Kalendář</a>
                <a href="/faq" class="nav-pill ${activeTab === 'faq' ? 'active' : ''}">FAQ</a>
                <a href="/history" class="nav-pill ${activeTab === 'history' ? 'active' : ''}">Historie</a>
            </nav>

            <div class="user-menu">
                ${uniqueLeagues && uniqueLeagues.length > 0 ? `
                <form class="league-dropdown" method="GET" style="margin:0;">
                    <div class="league-select-wrap">
                        <button type="button" class="league-select-trigger" aria-haspopup="listbox" aria-expanded="false" aria-controls="league-select-menu">
                            <span class="league-select-label">Liga</span>
                            <span class="league-select-value">${escapeHtml(selectedLiga)}</span>
                            <span class="league-select-chevron" aria-hidden="true"></span>
                        </button>
                        <div class="league-select-menu" id="league-select-menu" role="listbox" aria-label="Vyber ligu" hidden>
                            ${uniqueLeagues.map(l => `<button type="submit" class="league-select-option${l === selectedLiga ? ' is-selected' : ''}" role="option" aria-selected="${l === selectedLiga}" name="liga" value="${escapeHtml(l)}">${escapeHtml(l)}${l === selectedLiga ? '<span class="league-option-check" aria-hidden="true">✓</span>' : ''}</button>`).join('')}
                        </div>
                    </div>
                </form>` : ''}

                <button type="button" class="bell-btn" id="notify-toggle-btn" onclick="toggleNotifications()" title="Push notifikace">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
                        <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
                    </svg>
                </button>

                <div class="user-avatar">
                    <div class="avatar-circle">${initials}</div>
                    ${username ? `<a href="/auth/account" class="user-name" title="Nastavení účtu">${username}</a>` : `<span class="user-name">Uživatel</span>`}
                    ${username ? `<a href="/auth/logout" class="logout-link" title="Odhlásit se">Odhlásit</a>` : `<a href="/auth/login" class="logout-link">Přihlásit</a>`}
                </div>
            </div>
        </div>

        <div class="time-bar">
            <div class="time-bar-inner">
                <div class="time-badge">
                    <div class="live-dot"></div>
                    <span>${timeWidgetHtml}</span>
                </div>
                ${headerCenterHtml ? `<div class="time-bar-center">${headerCenterHtml}</div>` : ''}
                <div class="time-bar-version">
                    <a href="#" onclick="showVersionNotificationManual(); return false;" id="version-badge" class="version-link">v<span id="current-version">...</span></a>
                </div>
            </div>
        </div>
    </header>
    <input type="hidden" id="globalCsrfToken" value="${csrfToken}">
    `;
}

function renderPendingTipsSummary(summary, currentPragueTimeISO) {
    if (!summary.availableCount) return '';
    if (!summary.pendingCount) {
        return '<div id="pending-tips-summary" class="pending-tips-summary is-complete" role="status"><span class="pending-tips-complete">Máš všechno natipováno</span></div>';
    }

    const countLabel = summary.pendingCount === 1
        ? 'zápas'
        : [2, 3, 4].includes(summary.pendingCount) ? 'zápasy' : 'zápasů';
    const matchId = escapeHtmlGlobal(String(summary.nextMatch.id));
    let deadlineLabel = '';
    if (summary.nextMatchStart) {
        const dateLabel = summary.nextMatchStart.slice(0, 10) === currentPragueTimeISO.slice(0, 10)
            ? summary.nextMatchStart.slice(11, 16)
            : `${summary.nextMatchStart.slice(8, 10)}. ${summary.nextMatchStart.slice(5, 7)}. ${summary.nextMatchStart.slice(11, 16)}`;
        deadlineLabel = `· Uzávěrka ${dateLabel}`;
    }

    return `
        <div id="pending-tips-summary" class="pending-tips-summary" role="status" aria-live="polite">
            <a class="pending-tips-summary-link" href="#match-${matchId}" aria-label="Zbývá natipovat ${summary.pendingCount} ${countLabel}. Přejít na nejbližší zápas bez tipu.">
                <strong class="pending-tips-count">Zbývá natipovat ${summary.pendingCount} ${countLabel}</strong>
                <span class="pending-tips-deadline">${deadlineLabel}</span>
            </a>
        </div>`;
}

function renderNotificationScript(csrfToken = '') {
    return `
<script>
function showTable(which) { 
    const reg = document.getElementById('regularTable');
    if (reg) reg.style.display = which === 'regular' ? 'block' : 'none'; 
    const p = document.getElementById('playoffTablePreview');
    if (p) p.style.display = which === 'playoff' ? 'block' : 'none'; 
}

function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/\\-/g, '+').replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
        outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
}

async function toggleNotifications() {
    const btn = document.getElementById('notify-toggle-btn');
    if (!btn) return;
    
    btn.disabled = true;

    try {
        let registration = await navigator.serviceWorker.getRegistration();
        
        if (!registration) {
            registration = await navigator.serviceWorker.register('./sw.js');
        }

        let retry = 0;
        while (!registration.active && retry < 10) {
            await new Promise(res => setTimeout(res, 500));
            registration = await navigator.serviceWorker.getRegistration();
            retry++;
        }

        if (!registration.active) {
            alert("Service Worker se nepodařilo aktivovat.");
            btn.disabled = false;
            await checkSubscriptionStatus();
            return;
        }

        const subscription = await registration.pushManager.getSubscription();

        if (subscription) {
            // ODHLÁŠENÍ
            const res = await fetch('/api/unsubscribe', {
                method: 'POST',
                headers: { 
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': '${csrfToken}'
                },
                body: JSON.stringify({ endpoint: subscription.endpoint })
            });
            if (res.ok) {
                await subscription.unsubscribe();
                alert('Notifikace byly vypnuty.');
                await checkSubscriptionStatus();
            }
        } else {
            // PŘIHLÁŠENÍ
            const vapidRes = await fetch('/api/vapid-public-key');
            if (!vapidRes.ok) {
                alert('Server neodpovídá (chyba při získávání klíče).');
                btn.disabled = false;
                await checkSubscriptionStatus();
                return;
            }
            const vapidPublicKey = await vapidRes.text();

            const newSub = await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: urlBase64ToUint8Array(vapidPublicKey)
            });

            const saveRes = await fetch('/api/subscribe', {
                method: 'POST',
                headers: { 
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': '${csrfToken}'
                },
                body: JSON.stringify(newSub)
            });
            
            if (saveRes.ok) {
                alert('Notifikace byly zapnuty!');
                await checkSubscriptionStatus();
            } else {
                alert('Nepodařilo se uložit odběr na server.');
            }
        }
    } catch (e) {
        console.error("Kritická chyba notifikací:", e);
        alert('Došlo k nečekané chybě: ' + e.message);
    }
    
    await checkSubscriptionStatus();
    btn.disabled = false;
}

async function checkSubscriptionStatus() {
    const btn = document.getElementById('notify-toggle-btn');
    if (!btn) return;

    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        btn.title = "Notifikace nejsou podporovány";
        btn.disabled = true;
        return;
    }

    try {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = registration ? await registration.pushManager.getSubscription() : null;

        if (subscription) {
            btn.classList.add('active');
            btn.title = "Notifikace jsou zapnuté (kliknutím vypnete)";
        } else {
            btn.classList.remove('active');
            btn.title = "Notifikace jsou vypnuté (kliknutím zapnete)";
        }
    } catch (e) {
        btn.title = "Klikněte pro zjištění stavu notifikací";
    }
}

async function syncAppBadge() {
    if (!('setAppBadge' in navigator)) return;
    try {
        const res = await fetch('/api/unpredicted-count');
        if (!res.ok) return;
        const { count } = await res.json();
        if (count > 0) {
            await navigator.setAppBadge(count);
        } else {
            await navigator.clearAppBadge();
        }
    } catch (e) {
        // Badge sync je best-effort, chyby ignorujeme
    }
}

document.addEventListener('DOMContentLoaded', checkSubscriptionStatus);
document.addEventListener('DOMContentLoaded', syncAppBadge);
</script>
`;
}

router.get("/table-tip", requireLogin, async (req, res) => {
    // Kontrola jest je liga veřejná
    const chosenSeason = await ChosenSeason.findAll();
    const userSelectedSeason = req.query.season || chosenSeason;
    const allowedLeagues = await getAllowedLeagues(userSelectedSeason);
    const requestedLiga = req.query.liga;
    if (requestedLiga && !allowedLeagues.includes(requestedLiga)) {
        // Přesměruj na první veřejnou ligu
        const firstPublic = allowedLeagues[0] || 'Neurčeno';
        return res.redirect(`/table-tip?liga=${encodeURIComponent(firstPublic)}`);
    }
    
    // 1. ZAVOLÁME MOZEK, KTERÝ VŠE VYPOČÍTÁ BĚHEM MILISEKUNDY
    const data = await prepareDashboardData(req);
    if (data.selectedLiga === FRIENDLY_LEAGUE_NAME) {
        return res.redirect(`/?liga=${encodeURIComponent(data.selectedLiga)}&season=${encodeURIComponent(data.selectedSeason)}`);
    }
    await checkAndApplyTableTipsLockers(data.selectedSeason, data.selectedLiga);
    const latestLeagueStatus = await getLeagueStatusData();
    data.isTipsLocked = latestLeagueStatus?.[data.selectedSeason]?.[data.selectedLiga]?.tableTipsLocked;

    const {
        username, selectedSeason, selectedLiga, uniqueLeagues, isTipsLocked, userTipData,
        sortedGroups, teamsByGroup, globalRealRankMap, sortedGroupKeys, groupedTeams,
    } = data;

// --- HTML START ---
    let html = `
<!DOCTYPE html>
<html lang="cs">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="preconnect" href="https://fonts.googleapis.com">
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
            <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
            <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
<title>Tipování tabulky – Tipovačka</title>
<link rel="stylesheet" href="/css/modern-design.css?v=new-year-theme-20261231" />
<script src="/js/version-notification.js"></script>
<link rel="icon" href="/images/logo.png">
</head>
${renderNotificationScript(req.session.csrfToken || '')}
<body class="usersite">
${await renderUserHeader({
    username,
    selectedLiga,
    uniqueLeagues,
    activeTab: 'table-tip',
    csrfToken: req.session.csrfToken || '',
    timeWidgetHtml: await generateTimeWidget()
})}
<main class="main_page">`;

html += await generateLeftPanel(data);

    // =========================================================
    // 1. ZÍSKÁNÍ SKUTEČNÉHO POŘADÍ Z LEVÉ TABULKY
    // =========================================================
    for (const group of sortedGroups) {
        teamsByGroup[group].forEach((t, i) => {
            globalRealRankMap[t.id] = i + 1;
        });
    }

    // --- PRAVÝ PANEL: TIPOVÁNÍ TABULKY ---
    html += `
        <section class="matches-container">
            <div class="section-header">
                <div class="section-title">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 20V10"/><path d="M18 20V4"/><path d="M6 20v-4"/></svg>
                    Tipování pořadí základní části
                </div>
            </div>
            <p style="color: var(--text-muted); font-size: 13px; margin-bottom: 16px;">Chyťte tým a přetáhněte jej na požadovanou pozici. Pořadí nezapomeňte dole uložit.</p>
            
            <form id="sortForm">
                <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
    `;

    for (const gKey of sortedGroupKeys) {
        let teamsInGroup = groupedTeams[gKey];
        const groupLabel = getGroupDisplayLabel(gKey);
        const isGroupLocked = (isTipsLocked === true) || (Array.isArray(isTipsLocked) && isTipsLocked.includes(gKey));

        // Načtení tipu uživatele
        let currentGroupTipIds = [];
        if (userTipData) {
            if (Array.isArray(userTipData)) {
                currentGroupTipIds = userTipData;
            } else {
                currentGroupTipIds = userTipData[gKey] || [];
            }
        }
        const hasTipForGroup = currentGroupTipIds.length > 0;

        // Vytvoříme bezpečnou KOPII pole, aby řazení vpravo nerozbilo nic dalšího!
        const teamsForTip = [...teamsInGroup];

        // Seřadíme týmy pro zobrazení v pravém panelu:
        if (hasTipForGroup) {
            teamsForTip.sort((a, b) => {
                const indexA = currentGroupTipIds.indexOf(a.id);
                const indexB = currentGroupTipIds.indexOf(b.id);
                if (indexA === -1) return 1;
                if (indexB === -1) return -1;
                return indexA - indexB;
            });
        } else {
            teamsForTip.sort((a, b) => {
                const rankA = globalRealRankMap[a.id] || 99;
                const rankB = globalRealRankMap[b.id] || 99;
                return rankA - rankB;
            });
        }

        html += `
            <div style="margin-top: 20px;">
                ${groupLabel ? `<h3 style="padding-bottom: 8px; border-bottom: 1px solid var(--border-subtle); margin-bottom: 12px; font-size: 15px;">${groupLabel}</h3>` : ''}
                
                ${isGroupLocked ? `<div style="background: var(--accent-red-bg); color: var(--accent-red); padding: 8px 14px; border: 1px solid rgba(239,68,68,0.3); border-radius: var(--radius-md); font-size: 12px; font-weight: 700; margin-bottom: 10px; display: flex; align-items: center; gap: 6px;">🔒 Skupina je uzamčena pro tipování</div>` : ''}
                
                <ul class="sortable-list" id="list-${gKey}" data-group="${gKey}">
                    ${teamsForTip.map((team, index) => {
            const userRank = index + 1;
            const realRank = globalRealRankMap[team.id] || '?';
            const diff = userRank - realRank;
            const isCorrect = (diff === 0);
            const logoUrl = team.logo ? `/logoteamu/${team.logo}` : '/images/logo.png';

            let diffText;
            let diffColor = "var(--text-dim)";

            if (hasTipForGroup) {
                if (isGroupLocked) {
                    if (isCorrect) {
                        diffText = "✔ Trefa (+1)";
                        diffColor = "var(--accent-green)";
                    } else {
                        diffText = `Skutečnost: ${realRank}. (${Math.abs(diff)})`;
                        diffColor = "var(--accent-amber)";
                    }
                } else {
                    diffText = `Uloženo`;
                    diffColor = "var(--text-muted)";
                }
            } else {
                diffText = `Netipováno`;
            }

            return `
                        <li class="sortable-item ${isCorrect && isGroupLocked ? 'is-correct' : ''}" 
                            draggable="${!isGroupLocked}" 
                            data-id="${team.id}"
                            data-group="${gKey}"
                            style="${isGroupLocked ? 'cursor: default; opacity: 0.85;' : 'cursor: grab;'}"> 
                            
                            <span class="sortable-rank">${userRank}</span>
                            <div class="team-cell">
                                <img src="${logoUrl}" alt="" class="team-logo-small">
                                <span class="sortable-team-name">${team.name}</span>
                            </div>

                            <div style="display:flex; align-items:center; gap: 12px; margin-left: auto;">
                                <span style="color: ${diffColor}; font-weight: 700; font-size: 12px;">${diffText}</span>
                                <span class="drag-handle">${isGroupLocked ? '🔒' : '☰'}</span>
                            </div>
                        </li>
                        `;
        }).join('')}
                </ul>
            </div>
        `;
    }

    if (isTipsLocked !== true) {
        html += `<button type="button" id="saveBtn" class="login_button" style="margin-top:24px; width: 100%;">💾 Uložit všechny tipy</button>`;
    }
    // language=HTML
    html += `
        </form>
        </section>
        </main>
        <script>
            const currentUserUsername = "${username}";
            const sortableLists = document.querySelectorAll('.sortable-list');
            let draggedItem = null;
            let sourceListId = null;

            sortableLists.forEach(list => {
                list.addEventListener('dragstart', (e) => {
                    const item = e.target.closest('.sortable-item');
                    const isDraggable = item && item.getAttribute('draggable') !== 'false';

                    if (isDraggable) {
                        draggedItem = item;
                        sourceListId = list.id;
                        item.classList.add('dragging');
                    } else {
                        e.preventDefault();
                    }
                });

                list.addEventListener('dragend', (e) => {
                    const item = e.target.closest('.sortable-item');
                    if (item) {
                        item.classList.remove('dragging');
                    }
                    draggedItem = null;
                    sourceListId = null;
                    updateRanks(list);
                });

                list.addEventListener('dragover', (e) => {
                    e.preventDefault();

                    if (list.id === sourceListId) {
                        const afterElement = getDragAfterElement(list, e.clientY);
                        if (afterElement == null) {
                            list.appendChild(draggedItem);
                        } else {
                            list.insertBefore(draggedItem, afterElement);
                        }
                    }
                });
            });

            function getDragAfterElement(container, y) {
                const draggableElements = [...container.querySelectorAll('.sortable-item:not(.dragging)')];
                return draggableElements.reduce((closest, child) => {
                    const box = child.getBoundingClientRect();
                    const offset = y - box.top - box.height / 2;
                    if (offset < 0 && offset > closest.offset) return {offset: offset, element: child};
                    else return closest;
                }, {offset: Number.NEGATIVE_INFINITY}).element;
            }

            function updateRanks(listContainer) {
                const items = listContainer.querySelectorAll('.sortable-item');
                items.forEach((item, index) => {
                    const rs = item.querySelector('.rank-number');
                    if (rs) rs.innerText = (index + 1) + '.';
                });
            }

            const saveBtn = document.getElementById('saveBtn');
            if (saveBtn) {
                saveBtn.addEventListener('click', () => {
                    if (currentUserUsername === 'Admin') return alert('Admin netipuje.');

                    const payloadData = {};
                    document.querySelectorAll('.sortable-list').forEach(list => {
                        const gKey = list.getAttribute('data-group');
                        
                        // Kontrola zda je skupina zamčená - stejné logika jako v HTML generování
                        const isGroupLocked = list.querySelector('.sortable-item[draggable="false"]') !== null;
                        
                        // Ukládáme jen odemčené skupiny
                        if (!isGroupLocked) {
                            payloadData[gKey] = Array.from(list.querySelectorAll('.sortable-item'))
                                    .map(i => parseInt(i.getAttribute('data-id')));
                        }
                    });

                    fetch('/table-tip', {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'X-CSRF-Token': '${req.session.csrfToken || ''}'
                        },
                        body: JSON.stringify({
                            liga: '${selectedLiga}',
                            season: '${selectedSeason}',
                            teamOrder: payloadData,
                            _csrf: '${req.session.csrfToken || ''}'
                        })
                    }).then(res => {
                        if (res.ok) {
                            alert('Uloženo!');
                            // location.reload(); // Zakomentováno - nechceme reload aby se nevyhodnocovalo
                        } else if (res.status === 403) alert('Některá ze skupin je zamčena!');
                        else alert('Chyba.');
                    });
                });
            }
            document.addEventListener('DOMContentLoaded', () => {
                fetch('/api/version')
                    .then(res => res.json())
                    .then(data => {
                        const versionBadge = document.getElementById('current-version');
                        if (versionBadge) {
                            versionBadge.textContent = data.version;
                        }
                    })
                    .catch(err => console.error('Nepodařilo se načíst verzi', err));
            });
        </script>
        <script src="/js/version-notification.js"></script>
        </body>
        </html>
    `;
    res.send(html);
});

router.post("/table-tip", requireLogin, express.json(), async (req, res) => {
    const username = req.session.user;
    if (username === "Admin") return res.status(403).send("Admin netipuje.");

    const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
    if (!csrfToken || csrfToken !== req.session.csrfToken) {
        return res.status(403).json({ error: 'Neplatný CSRF token' });
    }

    const {liga, season, teamOrder} = req.body; // teamOrder je objekt, např. {"1": [1,2,3]}
    if (!liga || !season || !teamOrder) return res.status(400).send("Chybí data.");
    if (liga === FRIENDLY_LEAGUE_NAME) {
        return res.status(403).send("Tipování tabulky není pro přátelská utkání dostupné.");
    }

    // 0. Nejprve zkontrolujeme časovače (stejně jako u zápasů se kontroluje datetime při každém requestu)
    const { checkAndApplyTableTipsLockers } = require('../utils/fileUtils');
    await checkAndApplyTableTipsLockers(season, liga);

    // 1. KONTROLA ZÁMKŮ PŘED ULOŽENÍM
    let lockedStatus = false;
    try {
        const statusData = await getLeagueStatusData();
        lockedStatus = statusData?.[season]?.[liga]?.tableTipsLocked;
    } catch (e) {
        console.error("Chyba při kontrole zámku:", e);
    }

    // Globální zámek
    if (lockedStatus === true) return res.status(403).send("Tipování je uzamčeno.");

    // Částečný zámek (Multigroup) - zkontrolujeme, jestli se uživatel nesnaží poslat data do zamčené skupiny
    if (Array.isArray(lockedStatus)) {
        for (const groupKey of Object.keys(teamOrder)) {
            if (lockedStatus.includes(groupKey)) {
                return res.status(403).send(`Skupina ${escapeHtml(groupKey)} je uzamčena, nelze do ní tipovat.`);
            }
        }
    }

    let tableTips = {};
    try {
        tableTips = await getTableTipsData();
    } catch (e) {
        console.error("Chyba při čtení tableTips z MongoDB:", e);
    }

    if (!tableTips[season]) {
        tableTips[season] = {};
    }
    if (!tableTips[season][liga]) {
        tableTips[season][liga] = {};
    }

    // 2. SLOUČENÍ DAT (Abychom nesmazali zamčené skupiny, když uživatel ukládá ty odemčené)
    const existingUserTip = tableTips[season][liga][username] || {};
    let mergedOrder = teamOrder;

    // Pokud je teamOrder objekt (multigroup) a ne pole, sloučíme stará data s novými
    if (typeof teamOrder === 'object' && !Array.isArray(teamOrder)) {
        mergedOrder = { ...existingUserTip, ...teamOrder };
    }

    tableTips[season][liga][username] = mergedOrder;

    // 3. Uložení do MongoDB
    try {
        const existingData = await TableTips.findAll();
        const updateObj = {};
        updateObj[`${season}.${liga}.${username}`] = mergedOrder;

        if (Object.keys(existingData).length === 0) {
            const newDoc = {};
            newDoc[season] = {};
            newDoc[season][liga] = {};
            newDoc[season][liga][username] = mergedOrder;
            await TableTips.updateOne({}, newDoc, { upsert: true });
        } else {
            const { getDatabase } = require('../config/database');
            const db = await getDatabase();
            const collection = db.collection('tableTips');
            await collection.updateOne(
                {},
                { $set: updateObj }
            );
        }
    } catch (err) {
        console.error("Chyba při ukládání tableTips do MongoDB:", err);
        await logUserAction(username, "TABLE_TIP", `Neúspěšné tipování tabulky pro ${liga} (${season}) - ${err.message}`, 'table_tip', null, req, 'error', false);
        return res.status(500).send("Uložení tipu tabulky skončilo na tyčce. Zkus to znovu, než začne třetina.");
    }

    await logUserAction(username, "TABLE_TIP", `Tipování tabulky pro ${liga} (${season})`, 'table_tip', null, req, 'info', true);
    res.sendStatus(200);
});

router.post("/tip", requireLogin, async (req, res) => {
    const username = req.session.user;
    if (username === "Admin") {
        return res.status(403).send("Administrátor se nemůže účastnit tipování.");
    }

    const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
    if (!csrfToken || csrfToken !== req.session.csrfToken) {
        return res.status(403).json({ error: 'Neplatný CSRF token' });
    }

    const matchId = Number.parseInt(req.body.matchId, 10);
    if (!Number.isSafeInteger(matchId)) {
        return res.status(400).send("Neplatný zápas.");
    }

    const allowedWinners = ['home', 'away'];
    if (!allowedWinners.includes(req.body.winner)) {
        return res.status(400).send("Neplatná volba vítěze.");
    }
    const winner = req.body.winner;

    const parseOptionalInt = (val) => {
        if (val === undefined || val === null || String(val).trim() === '') return null;
        const parsed = Number.parseInt(val, 10);
        return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
    };

    const loserWins = parseOptionalInt(req.body.loserWins);
    const scoreHome = parseOptionalInt(req.body.scoreHome);
    const scoreAway = parseOptionalInt(req.body.scoreAway);

    if (
        (loserWins !== null && (Number.isNaN(loserWins) || loserWins < 0 || loserWins > 3)) ||
        (scoreHome !== null && (Number.isNaN(scoreHome) || scoreHome < 0 || scoreHome > 50)) ||
        (scoreAway !== null && (Number.isNaN(scoreAway) || scoreAway < 0 || scoreAway > 50))
    ) {
        return res.status(400).send("Neplatná hodnota skóre nebo počtu výher poraženého.");
    }

    let matches;
    try {
        matches = await Matches.findAll();
    } catch (err) {
        console.error("Chyba při čtení matches.json:", err);
        return res.status(500).send("Nepodařilo se načíst rozpis zápasů – ledaři ztratili papíry.");
    }

    const match = matches.find(m => Number(m.id) === matchId);
    if (!match) return res.status(400).send("Neplatný zápas.");

    const matchStartPrague = toPragueDateTime(match.datetime || match.date);
    const currentPragueTimeISO = toPragueDateTime(new Date());

    // 1. Ochrana proti manuálnímu zamčení
    if (match.locked || match.postponed) {
        return res.status(403).send("Na uzamčený nebo odložený zápas nelze tipovat.");
    }

    // 2. Porovnáváme dva textové řetězce (např. "2024-03-10T18:00" <= "2024-03-10T18:05")
    if (matchStartPrague && matchStartPrague <= currentPragueTimeISO) {
        return res.status(403).send("Tipování na tento zápas již není možné, zápas už začal.");
    }

    const sourceLeague = match.liga;
    const league = isFriendlyMatch(match) ? FRIENDLY_LEAGUE_NAME : sourceLeague;
    const season = match.season;

    if (!season || !league) {
        return res.status(400).send("Zápas nemá vyplněnou sezónu nebo ligu.");
    }

    let users;
    try {
        users = await Users.findAll();
    } catch (err) {
        console.error("Chyba při čtení users z MongoDB:", err);
        return res.status(500).send("Nepodařilo se načíst soupisku tipérů.");
    }

    const user = users.find(u => u.username === username);
    if (!user) return res.status(400).send("Uživatel nenalezen");

    if (!user.tips) user.tips = {};
    if (!user.tips[season]) user.tips[season] = {};
    if (!user.tips[season][league]) user.tips[season][league] = [];

    const leagueTips = user.tips[season][league];
    let existing = leagueTips.find(t => Number(t.matchId) === matchId);
    if (!existing && sourceLeague !== league) {
        const sourceTips = user.tips[season][sourceLeague];
        const legacyIndex = Array.isArray(sourceTips)
            ? sourceTips.findIndex(t => Number(t.matchId) === matchId)
            : -1;
        if (legacyIndex !== -1) {
            existing = sourceTips.splice(legacyIndex, 1)[0];
            leagueTips.push(existing);
        }
    }

    if (existing) {
        existing.winner = winner;

        if (match.bo === 1) {
            if (scoreHome !== null && scoreAway !== null) {
                existing.scoreHome = scoreHome;
                existing.scoreAway = scoreAway;
            }
            delete existing.loserWins;
        } else {
            if (loserWins !== null) existing.loserWins = loserWins;
            delete existing.scoreHome;
            delete existing.scoreAway;
        }
    } else {
        const newTip = { matchId, winner };

        if (match.bo === 1) {
            newTip.scoreHome = scoreHome;
            newTip.scoreAway = scoreAway;
        } else {
            newTip.loserWins = loserWins ?? 0;
        }

        leagueTips.push(newTip);
    }

    if (sourceLeague !== league && Array.isArray(user.tips[season][sourceLeague])) {
        user.tips[season][sourceLeague] = user.tips[season][sourceLeague]
            .filter(tip => Number(tip.matchId) !== matchId);
    }

    // Uložení do MongoDB
    try {
        await Users.updateOne(
            { username: username },
            user
        );
    } catch (err) {
        console.error("Chyba při ukládání do MongoDB:", err);
        await logUserAction(username, "MATCH_TIP", `Neúspěšné tipování zápasu ID ${matchId} - ${err.message}`, 'match_tip', matchId, req, 'error', false);
        return res.status(500).send("Tvůj tip se neuložil, puk přeskočil hokejku. Zkus to poslat ještě jednou!");
    }

    await logUserAction(username, "MATCH_TIP", `Tipování zápasu ID ${matchId} (${match.homeTeam} vs ${match.awayTeam})`, 'match_tip', matchId, req, 'info', true);

    req.session.save(err => {
        if (err) {
            console.error("Chyba při ukládání session:", err);
            return res.status(500).send("Vypršela ti session – rozhodčí tě poslal znovu na buly (přihlas se znovu).");
        }

        if (req.headers['x-requested-with'] === 'fetch') {
            return res.status(200).send("Tip uložen");
        }
        res.redirect(`/?liga=${encodeURIComponent(league)}&season=${encodeURIComponent(season)}`);
    });
});


function escapeHtmlGlobal(value = '') {
    return String(value).replace(/[&<>"']/g, (char) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    })[char]);
}

function getMatchTipsBreakdown(match, allUsers, season, liga, currentUsername, isHistory = false) {
    const homeTippers = [];
    const awayTippers = [];

    if (Array.isArray(allUsers)) {
        allUsers.forEach(u => {
            if (!u || !u.username) return;
            const tipsList = u.tips?.[season]?.[liga];
            if (!Array.isArray(tipsList)) return;
            const tip = tipsList.find(t => String(t.matchId) === String(match.id));
            if (!tip || (tip.winner !== 'home' && tip.winner !== 'away')) return;

            let extraDetail = '';
            if (match.isPlayoff) {
                const bo = match.bo || 1;
                if (bo > 1) {
                    const winsNeeded = Math.ceil(bo / 2);
                    const lWins = tip.loserWins != null ? parseInt(tip.loserWins, 10) : 0;
                    extraDetail = tip.winner === 'home' ? `${winsNeeded}:${lWins}` : `${lWins}:${winsNeeded}`;
                } else if (bo === 1 && tip.scoreHome != null && tip.scoreAway != null) {
                    extraDetail = `${tip.scoreHome}:${tip.scoreAway}`;
                }
            }

            let earnedPoints = 0;
            const isCorrect = match.result?.winner ? tip.winner === match.result.winner : null;
            if (isHistory && match.result?.winner && isCorrect) {
                const bo = match.bo || 1;
                if (!match.isPlayoff) {
                    earnedPoints = 1;
                } else if (match.isPlayoff && bo === 1) {
                    const tH = tip.scoreHome ?? 0;
                    const tA = tip.scoreAway ?? 0;
                    const totalDiff = Math.abs(tH - (match.result.scoreHome || 0)) + Math.abs(tA - (match.result.scoreAway || 0));
                    if (totalDiff === 0) earnedPoints = 5;
                    else if (totalDiff === 1) earnedPoints = 4;
                    else if (totalDiff === 2) earnedPoints = 3;
                    else earnedPoints = 1;
                } else if (match.isPlayoff && bo > 1) {
                    const realLoserWins = match.result.winner === 'home' ? (match.result.scoreAway || 0) : (match.result.scoreHome || 0);
                    if (parseInt(tip.loserWins, 10) === realLoserWins) {
                        earnedPoints = 3;
                    } else {
                        earnedPoints = 1;
                    }
                }
            }

            const tipper = {
                username: u.username,
                isCurrentUser: u.username === currentUsername,
                extraDetail,
                isCorrect,
                points: earnedPoints
            };

            if (tip.winner === 'home') homeTippers.push(tipper);
            else awayTippers.push(tipper);
        });
    }

    const sortFn = (a, b) => {
        if (a.isCurrentUser) return -1;
        if (b.isCurrentUser) return 1;
        return a.username.localeCompare(b.username, 'cs', { sensitivity: 'base' });
    };
    homeTippers.sort(sortFn);
    awayTippers.sort(sortFn);

    const totalTips = homeTippers.length + awayTippers.length;
    let homePct = 0;
    let awayPct = 0;
    if (totalTips > 0) {
        homePct = Math.round((homeTippers.length / totalTips) * 100);
        awayPct = 100 - homePct;
    }

    return {
        totalTips,
        home: { tippers: homeTippers, pct: homePct },
        away: { tippers: awayTippers, pct: awayPct }
    };
}

function renderMatchTipsSide(sideData, matchId, side, teamName, isHistory = false) {
    const { tippers, pct } = sideData;
    const isHome = side === 'home';
    const alignClass = isHome ? 'tips-align-left' : 'tips-align-right';

    if (!tippers || tippers.length === 0) {
        return `
        <div class="match-tips-panel ${isHome ? 'home-tips' : 'away-tips'} ${alignClass}">
            <div class="match-tips-track">
                <div class="match-tips-fill ${isHome ? 'home-fill' : 'away-fill'}" style="width: 0;"></div>
            </div>
            <div class="match-tips-row">
                <span class="match-tips-empty">0 tipů (0%)</span>
            </div>
        </div>`;
    }

    const directCount = tippers.length <= 3 ? tippers.length : 2;
    const visibleTippers = tippers.slice(0, directCount);
    const hasMore = tippers.length > directCount;
    const moreCount = tippers.length - directCount;

    const renderChip = (t) => {
        const initial = (t.username || '?')[0].toUpperCase();
        let statusClass = '';
        let pointsTag = '';
        if (isHistory && t.isCorrect !== null) {
            statusClass = t.isCorrect ? 'chip-correct' : 'chip-wrong';
            if (t.points > 0) {
                pointsTag = `<span class="chip-pts">+${t.points}b</span>`;
            }
        }
        return `
        <span class="tip-chip ${t.isCurrentUser ? 'is-me' : ''} ${statusClass}" onclick="openUserProfileModal('${escapeHtmlGlobal(t.username)}'); event.stopPropagation();" style="cursor: pointer;" title="${escapeHtmlGlobal(t.username)}${t.extraDetail ? ` (${t.extraDetail})` : ''}">
            <span class="chip-avatar">${initial}</span>
            <span class="chip-name">${escapeHtmlGlobal(t.username)}</span>
            ${t.extraDetail ? `<span class="chip-detail">${t.extraDetail}</span>` : ''}
            ${pointsTag}
        </span>`;
    };

    const chipsHtml = visibleTippers.map(renderChip).join('');

    const moreBtnHtml = hasMore ? `
        <button type="button" class="tip-chip tip-more-btn" onclick="toggleTipsPopover(event, '${matchId}', '${side}')" aria-label="Zobrazit všechny tipy (${tippers.length})">
            +${moreCount} ${moreCount === 1 ? 'další' : (moreCount < 5 ? 'další' : 'dalších')} ▾
        </button>
    ` : '';

    const popoverItemsHtml = tippers.map(t => {
        const initial = (t.username || '?')[0].toUpperCase();
        let statusClass = '';
        let ptsHtml = '';
        if (isHistory && t.isCorrect !== null) {
            statusClass = t.isCorrect ? 'popover-correct' : 'popover-wrong';
            ptsHtml = `<span class="popover-pts ${t.points > 0 ? 'pts-win' : 'pts-zero'}">${t.points > 0 ? `+${t.points} b.` : '0 b.'}</span>`;
        }
        return `
        <div class="popover-item ${t.isCurrentUser ? 'is-me' : ''} ${statusClass}" onclick="openUserProfileModal('${escapeHtmlGlobal(t.username)}'); event.stopPropagation();" style="cursor: pointer;">
            <span class="popover-avatar">${initial}</span>
            <span class="popover-user">
                <span class="popover-username">${escapeHtmlGlobal(t.username)}</span>
                ${t.isCurrentUser ? '<span class="popover-me-badge">Ty</span>' : ''}
                ${t.extraDetail ? `<span class="popover-detail">(${t.extraDetail})</span>` : ''}
            </span>
            ${ptsHtml}
        </div>`;
    }).join('');

    const popoverHtml = `
    <div id="tips-popover-${matchId}-${side}" class="tips-popover ${alignClass}" hidden onclick="event.stopPropagation()">
        <div class="tips-popover-header">
            <span class="tips-popover-title">Tipy pro <strong>${escapeHtmlGlobal(teamName)}</strong> (${tippers.length})</span>
            <button type="button" class="tips-popover-close" onclick="closeTipsPopover('${matchId}', '${side}')" aria-label="Zavřít">&times;</button>
        </div>
        <div class="tips-popover-list">
            ${popoverItemsHtml}
        </div>
    </div>`;

    const countBadge = `
        <span class="match-tips-count" title="${tippers.length} tipů (${pct}%)" onclick="toggleTipsPopover(event, '${matchId}', '${side}')" style="cursor: pointer;">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/></svg>
            <strong>${tippers.length}</strong>
            <span class="tips-pct">(${pct}%)</span>
        </span>
    `;

    return `
    <div class="match-tips-panel ${isHome ? 'home-tips' : 'away-tips'} ${alignClass}" data-match-id="${matchId}" data-side="${side}">
        <div class="match-tips-track">
            <div class="match-tips-fill ${isHome ? 'home-fill' : 'away-fill'}" style="width: ${pct}%;"></div>
        </div>
        <div class="match-tips-row">
            ${isHome ? countBadge : ''}
            <div class="match-tips-chips">
                ${isHome ? chipsHtml + moreBtnHtml : moreBtnHtml + chipsHtml}
            </div>
            ${!isHome ? countBadge : ''}
        </div>
        ${popoverHtml}
    </div>`;
}

router.get('/', requireLogin, async (req, res) => {
    // Kontrola jest je liga veřejná
    const chosenSeason = await ChosenSeason.findAll();
    const userSelectedSeason = req.query.season || chosenSeason;
    const allowedLeagues = await getAllowedLeagues(userSelectedSeason);
    const requestedLiga = req.query.liga;
    if (requestedLiga && !allowedLeagues.includes(requestedLiga) && requestedLiga !== FRIENDLY_LEAGUE_NAME) {
        // Přesměruj na první veřejnou ligu
        const firstPublic = allowedLeagues[0] || 'Neurčeno';
        return res.redirect(`/?liga=${encodeURIComponent(firstPublic)}`);
    }
    
    // 1. ZAVOLÁME MOZEK, KTERÝ VŠE VYPOČÍTÁ BĚHEM MILISEKUNDY
    const data = await prepareDashboardData(req);

    // 2. VYBALÍME SI PROMĚNNÉ, KTERÉ POTŘEBUJE HTML (Destructuring)
    const {
        username, selectedSeason, selectedLiga, uniqueLeagues, teams, matches, currentUserMatchTips, allUsers
    } = data;
    const publicFriendlyTeamIds = new Set(teams
        .filter(team => allowedLeagues.includes(team.liga))
        .map(team => String(team.id)));
    const matchesData = matches
        .filter(match => (String(match.liga) === String(selectedLiga) || (selectedLiga === FRIENDLY_LEAGUE_NAME && isFriendlyMatch(match))) && !match.result)
        .filter(match => String(match.season) === String(selectedSeason))
        .filter(match => selectedLiga !== FRIENDLY_LEAGUE_NAME || (
            isFriendlyMatch(match) &&
            publicFriendlyTeamIds.has(String(match.homeTeamId)) &&
            publicFriendlyTeamIds.has(String(match.awayTeamId))
        ))
        .sort((a, b) => new Date(a.datetime || a.date) - new Date(b.datetime || b.date));
    const currentPragueTimeISO = toPragueDateTime(new Date());
    const pendingTipSummary = summarizePendingMatches(matchesData, currentUserMatchTips, {
        nowPrague: currentPragueTimeISO,
        toPragueDateTime
    });
    const headerCenterHtml = String(username || '').toLowerCase() === 'admin'
        ? ''
        : renderPendingTipsSummary(pendingTipSummary, currentPragueTimeISO);
    // DEBUG PRO MAXA LIGU

// --- HTML START ---
    let html = `
<!DOCTYPE html>
<html lang="cs">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="preconnect" href="https://fonts.googleapis.com">
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
            <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
            <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
<title>Tipovačka</title>
<link rel="stylesheet" href="/css/modern-design.css?v=new-year-theme-20261231" />
<script src="/js/version-notification.js"></script>
<script src="/js/match-tips.js?v=h2h-winner-20261129"></script>
<link rel="icon" href="/images/logo.png">
</head>
${renderNotificationScript(req.session.csrfToken || '')}
<body class="usersite">
${await renderUserHeader({
    username,
    selectedLiga,
    uniqueLeagues,
    activeTab: 'matches',
    csrfToken: req.session.csrfToken || '',
    timeWidgetHtml: await generateTimeWidget(),
    headerCenterHtml
})}
<main class="main_page">`;

    if (selectedLiga === FRIENDLY_LEAGUE_NAME) {
        html += renderFriendlyTipsLeftPanel(matches, allUsers, selectedSeason, publicFriendlyTeamIds);
    } else {
        html += await generateLeftPanel(data);
    }
    // ZAČÁTEK PRAVÉHO PANELU SE ZÁPASY
    html += `
    <section class="matches-container">
        <div class="section-header">
            <div class="section-title">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><path d="m4.93 4.93 4.24 4.24"/><path d="m14.83 9.17 4.24-4.24"/><path d="m14.83 14.83 4.24 4.24"/><path d="m9.17 14.83-4.24 4.24"/></svg>
                Aktuální zápasy k tipování
            </div>
        </div>
    `;

    const postponedMatches = matchesData.filter(m => m.postponed);
    const normalMatches = matchesData.filter(m => !m.postponed);
    const LABEL_POSTPONED = "Odložené zápasy";
    const groupedByDate = {};

    postponedMatches.forEach(match => {
        const friendly = isFriendlyMatch(match);
        const groupKey = `${friendly ? 'friendly:' : ''}${LABEL_POSTPONED}`;
        if (!groupedByDate[groupKey]) groupedByDate[groupKey] = { postponed: true, friendly, matches: [] };
        groupedByDate[groupKey].matches.push(match);
    });

    normalMatches.forEach(match => {
        const dateTime = match.datetime || match.date || "Neznámý čas";
        const datePart = dateTime.includes('T') ? dateTime.split('T')[0] : dateTime.split(' ')[0];
        const friendly = isFriendlyMatch(match);
        const groupKey = `${friendly ? 'friendly:' : ''}${datePart}`;
        if (!groupedByDate[groupKey]) groupedByDate[groupKey] = { postponed: false, friendly, matches: [] };
        groupedByDate[groupKey].matches.push(match);
    });

        for (const [dateKey, dateGroup] of Object.entries(groupedByDate)) {
            if (dateGroup.postponed) {
                // Show postponed matches with divider
                html += `
                <div class="date-divider ${dateGroup.friendly ? 'friendly-match-divider' : ''}">
                    <span class="date-badge">${dateGroup.friendly ? '🤝 Přátelská utkání · ' : '📅 '}${LABEL_POSTPONED}</span>
                    <div class="date-line"></div>
                </div>
                <table class="matches-table ${dateGroup.friendly ? 'friendly-matches-table' : ''}">
                    <colgroup>
                        <col style="width: calc(45%);">
                        <col style="width: 5%;">
                        <col style="width: calc(45%);">
                    </colgroup>
                    <thead class="matches-table-header">
                        <tr><th colspan="3">${dateGroup.friendly ? 'Přátelská utkání · mimo ligovou tabulku' : 'Zápasy'}</th></tr>
                    </thead>
                    <tbody>`;
                
                for (const match of dateGroup.matches) {
                    const homeTeamName = teams.find(t => t.id === match.homeTeamId)?.name || '???';
                    const awayTeamName = teams.find(t => t.id === match.awayTeamId)?.name || '???';
                    html += `<tr class="match-row postponed ${dateGroup.friendly ? 'friendly-match-row' : ''}"><td colspan="3" style="text-align:center; padding:12px; color:var(--accent-amber);"><strong>${homeTeamName} vs ${awayTeamName} (Odloženo)</strong></td></tr>`;
                }
                html += `</tbody></table>`;
                continue;
            }

            const displayDateKey = dateKey.replace(/^friendly:/, '');
            const dateValue = new Date(`${displayDateKey}T12:00:00`);
            const formattedDate = Number.isNaN(dateValue.getTime())
                ? displayDateKey
                : new Intl.DateTimeFormat('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'Europe/Prague' }).format(dateValue);
            
            html += `
            <div class="date-divider date-divider-subtle ${dateGroup.friendly ? 'friendly-match-divider' : ''}">
                <span class="date-badge">${dateGroup.friendly ? '🤝 Přátelský zápas · ' : '📅 '}${formattedDate}${dateGroup.friendly ? ' · mimo soutěžní tabulku' : ''}</span>
                <div class="date-line"></div>
            </div>`;

            html += `<table class="matches-table ${dateGroup.friendly ? 'friendly-matches-table' : ''}">
                    <colgroup>
                        <col style="width: calc(45%);">
                        <col style="width: 5%;">
                        <col style="width: calc(45%);">
                    </colgroup>
                    <thead class="matches-table-header">
                        <tr><th colspan="3">${dateGroup.friendly ? 'Přátelská utkání' : 'Zápasy'}</th></tr>
                    </thead>
                    <tbody>`;

            for (const match of dateGroup.matches) {
                // Najdeme objekty týmů, abychom měli přístup k logům
                const homeTeamObj = teams.find(t => String(t.id) === String(match.homeTeamId));
                const awayTeamObj = teams.find(t => String(t.id) === String(match.awayTeamId));

                const homeTeamName = homeTeamObj?.name || '???';
                const awayTeamName = awayTeamObj?.name || '???';
                const friendly = isFriendlyMatch(match);

                const homeLogoUrl = homeTeamObj?.logo ? `/logoteamu/${homeTeamObj.logo}` : '/images/logo.png';
                const awayLogoUrl = awayTeamObj?.logo ? `/logoteamu/${awayTeamObj.logo}` : '/images/logo.png';

                const existingTip = currentUserMatchTips.find(t => String(t.matchId) === String(match.id));
                const selectedWinner = existingTip?.winner;

                // Zjištění, zda je zápas zamčen (buď manuálně, odložením, nebo časem)
                const isLockedManually = match.locked === true;
                const matchStartPrague = toPragueDateTime(match.datetime || match.date);
                const matchStarted = isLockedManually || match.postponed || Boolean(matchStartPrague && matchStartPrague <= currentPragueTimeISO);
                const vsText = isLockedManually ? '🔒' : 'vs';
const matchTime = matchStartPrague?.slice(11, 16) || '';
const deadlineEpoch = (!matchStarted && matchStartPrague) ? pragueWallTimeToEpoch(matchStartPrague) : null;
const isPlayoff = match.isPlayoff;
const tipsBreakdown = matchStarted && !isFriendlyMatch(match)
    ? getMatchTipsBreakdown(match, allUsers, selectedSeason, selectedLiga, username, false)
    : null;
const homeTipsHtml = tipsBreakdown ? renderMatchTipsSide(tipsBreakdown.home, match.id, 'home', homeTeamName, false) : '';
const awayTipsHtml = tipsBreakdown ? renderMatchTipsSide(tipsBreakdown.away, match.id, 'away', awayTeamName, false) : '';

                if (match.postponed) {
                    html += `<tr class="match-row postponed"><td colspan="3" style="text-align:center; padding:12px; color:var(--accent-amber);"><strong>${homeTeamName} vs ${awayTeamName} (Odloženo)</strong></td></tr>`;
                } else if (!isPlayoff) {
                    // --- ZÁKLADNÍ ČÁST (Simple Match) ---
                    html += `
<tr id="match-${escapeHtmlGlobal(String(match.id))}" class="match-row simple-match-row ${matchStarted ? 'is-locked' : ''} ${friendly ? 'friendly-match-row' : ''}" data-match-id="${match.id}">
    <td style="width: calc(45%);">
        <button type="button" class="team-link home-btn ${selectedWinner === "home" ? "selected" : ""}" data-winner="home" ${matchStarted ? 'disabled' : ''}>
            <div class="team-info-row">
                <div class="team-logo-small-wrap"><img src="${homeLogoUrl}" alt=""></div>
                <span>${homeTeamName}</span>
            </div>
        </button>
        ${homeTipsHtml}
    </td>
    <td class="vs"><div class="vs-inner match-vs-clickable" onclick="openMatchDetailModal('${escapeHtmlGlobal(String(match.id))}', { liga: '${escapeHtmlGlobal(selectedLiga)}', season: '${escapeHtmlGlobal(selectedSeason)}' })" title="Detail zápasu" role="button" tabindex="0"><span class="match-vs">${vsText}</span>${matchTime ? `<span class="match-time">${matchTime}</span>` : ''}${friendly ? '<span class="friendly-match-badge">Přátelský</span>' : ''}${deadlineEpoch ? `<span class="match-deadline" data-deadline-epoch="${deadlineEpoch}" title="Uzávěrka tipování"></span>` : ''}</div></td>
    <td style="width: calc(45%);">
        <button type="button" class="team-link away-btn ${selectedWinner === "away" ? "selected" : ""}" data-winner="away" ${matchStarted ? 'disabled' : ''}>
            <div class="team-info-row" style="justify-content: flex-end; width:100%;">
                <span>${awayTeamName}</span>
                <div class="team-logo-small-wrap"><img src="${awayLogoUrl}" alt=""></div>
            </div>
        </button>
        ${awayTipsHtml}
    </td>
</tr>`;
                } else {
                    // --- PLAYOFF ZÁPAS ---
                    const existingLoserWins = existingTip?.loserWins || 0;
                    const bo = match.bo || 7;
                    const maxLoserWins = Math.floor(bo / 2);

                    let playedMatchesHtml = '';
                    if (match.isPlayoff && match.bo > 1 && match.playedMatches && match.playedMatches.length > 0) {
                        let currentH = 0; let currentA = 0;

                        // Generování řádků pro jednotlivé zápasy série
                        const detailedRows = match.playedMatches.map((pm, idx) => {
                            // Pokud je v adminu nastaven sideSwap, vizuálně prohodíme jména v řádku
                            const displayHome = pm.sideSwap ? awayTeamName : homeTeamName;
                            const displayAway = pm.sideSwap ? homeTeamName : awayTeamName;
                            const displayScoreH = pm.sideSwap ? pm.scoreAway : pm.scoreHome;
                            const displayScoreA = pm.sideSwap ? pm.scoreHome : pm.scoreAway;
                            const resultHomeWon = pm.scoreHome > pm.scoreAway ||
                                (pm.scoreHome === pm.scoreAway && pm.shootoutScoreHome > pm.shootoutScoreAway);
                            const resultAwayWon = pm.scoreAway > pm.scoreHome ||
                                (pm.scoreHome === pm.scoreAway && pm.shootoutScoreAway > pm.shootoutScoreHome);
                            const hWinnerClass = (resultHomeWon && !pm.sideSwap) || (resultAwayWon && pm.sideSwap);
                            const aWinnerClass = (resultAwayWon && !pm.sideSwap) || (resultHomeWon && pm.sideSwap);

                            if (hWinnerClass) currentH++; else if (aWinnerClass) currentA++;

                            return `
                                <div class="playoff-series-game">
                                    <span class="playoff-series-game-number">${idx + 1}.</span>
                                    <span class="playoff-series-game-team home ${hWinnerClass ? 'winner' : ''}">${displayHome}</span>
                                    <span class="playoff-series-game-score">
                                        ${displayScoreH}:${displayScoreA}${getMatchDecisionLabel(pm, pm.sideSwap) ? `<small>${getMatchDecisionLabel(pm, pm.sideSwap)}</small>` : ''}
                                    </span>
                                    <span class="playoff-series-game-team away ${aWinnerClass ? 'winner' : ''}">${displayAway}</span>
                                </div>
                            `;
                        }).join('');

                        playedMatchesHtml = `
                            <tr class="played-matches-row" style="background: transparent; border-top: none;">
                                <td colspan="3" style="padding: 0; border-top: none;">
                                    <div class="playoff-series-progress">
                                        <div class="playoff-series-header">
                                            <span>Průběh série</span>
                                            <span class="playoff-series-score">${currentH}:${currentA}</span>
                                        </div>
                                        <div class="playoff-series-matches">
                                            ${detailedRows}
                                        </div>
                                    </div>
                                </td>
                            </tr>
                        `;
                    }

                    html += `
        <tr id="match-${escapeHtmlGlobal(String(match.id))}" class="match-row playoff-parent-row" data-match-id="${match.id}">
    <td style="width: calc(45%);">
        <button type="button" class="team-link home-btn ${selectedWinner === "home" ? "selected" : ""}" data-winner="home" ${matchStarted ? 'disabled' : ''}>
            <div class="team-info-row">
                <div class="team-logo-small-wrap"><img src="${homeLogoUrl}" alt=""></div>
                <span>${homeTeamName}</span>
            </div>
        </button>
        ${homeTipsHtml}
    </td>
    <td class="vs"><div class="vs-inner match-vs-clickable" onclick="openMatchDetailModal('${escapeHtmlGlobal(String(match.id))}', { liga: '${escapeHtmlGlobal(selectedLiga)}', season: '${escapeHtmlGlobal(selectedSeason)}' })" title="Detail zápasu" role="button" tabindex="0"><span class="match-vs">${vsText}</span>${matchTime ? `<span class="match-time">${matchTime}</span>` : ''}${deadlineEpoch ? `<span class="match-deadline" data-deadline-epoch="${deadlineEpoch}" title="Uzávěrka tipování"></span>` : ''}</div></td>
    <td style="width: calc(45%);">
        <button type="button" class="team-link away-btn ${selectedWinner === "away" ? "selected" : ""}" data-winner="away" ${matchStarted ? 'disabled' : ''}>
            <div class="team-info-row" style="justify-content: flex-end; width:100%;">
                <span>${awayTeamName}</span>
                <div class="team-logo-small-wrap"><img src="${awayLogoUrl}" alt=""></div>
            </div>
        </button>
        ${awayTipsHtml}
    </td>
</tr>
        ${playedMatchesHtml}
        <tr class="match-row loser-row" style="display:${existingTip ? 'table-row' : 'none'}">
            <td style="border-top: none" colspan="3">
                <form class="loserwins-form" onsubmit="return false;" data-bo="${match.bo}">
                    <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                    <input type="hidden" name="matchId" value="${match.id}">
                    <input type="hidden" name="winner" value="${existingTip?.winner ?? ''}">
                    ${match.bo === 1 ?
                        `Skóre: <input type="number" name="scoreHome" value="${existingTip?.scoreHome ?? ''}" min="0" style="width:50px" ${matchStarted ? 'disabled' : ''}> : <input type="number" name="scoreAway" value="${existingTip?.scoreAway ?? ''}" min="0" style="width:50px" ${matchStarted ? 'disabled' : ''}>` :
                        `Kolik zápasů vyhrál poražený: <select name="loserWins" ${matchStarted ? 'disabled' : ''}>${Array.from({length: maxLoserWins + 1}, (_, i) => `<option value="${i}" ${i === existingLoserWins ? 'selected' : ''}>${i}</option>`).join('')}</select>`
                    }
                </form>
            </td>
        </tr>`;
                }
            }
            html += `</tbody></table>`;
        }

        html += `</section></main><script>
document.addEventListener('DOMContentLoaded', () => {
function updatePendingTipsSummary() {
    const summary = document.getElementById('pending-tips-summary');
    if (!summary || summary.classList.contains('is-complete')) return;

    const pendingRows = [...document.querySelectorAll('tr[data-match-id]')]
        .filter(row => {
            const buttons = [...row.querySelectorAll('.team-link')];
            return buttons.length > 0 && !buttons.some(button => button.disabled) && !buttons.some(button => button.classList.contains('selected'));
        });
    if (pendingRows.length === 0) {
        summary.classList.add('is-complete');
        summary.innerHTML = '<span class="pending-tips-complete">Máš všechno natipováno</span>';
        return;
    }

    const countLabel = pendingRows.length === 1 ? 'zápas' : ([2, 3, 4].includes(pendingRows.length) ? 'zápasy' : 'zápasů');
    const nextRow = pendingRows
        .map(row => ({ row, epoch: Number(row.querySelector('[data-deadline-epoch]')?.dataset.deadlineEpoch) }))
        .filter(item => Number.isFinite(item.epoch) && item.epoch > 0)
        .sort((a, b) => a.epoch - b.epoch)[0]?.row || pendingRows[0];
    const link = summary.querySelector('.pending-tips-summary-link');
    const count = summary.querySelector('.pending-tips-count');
    const deadline = summary.querySelector('.pending-tips-deadline');
    if (count) count.textContent = 'Zbývá natipovat ' + pendingRows.length + ' ' + countLabel;
    if (link && nextRow) {
        link.href = '#match-' + encodeURIComponent(nextRow.dataset.matchId);
        const epoch = Number(nextRow.querySelector('[data-deadline-epoch]')?.dataset.deadlineEpoch);
        if (deadline && Number.isFinite(epoch) && epoch > 0) {
            const date = new Intl.DateTimeFormat('cs-CZ', { day: 'numeric', month: 'numeric', timeZone: 'Europe/Prague' }).format(new Date(epoch));
            const time = new Intl.DateTimeFormat('cs-CZ', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Prague' }).format(new Date(epoch));
            deadline.textContent = '· Uzávěrka ' + date + ' ' + time;
        }
        link.setAttribute('aria-label', 'Zbývá natipovat ' + pendingRows.length + ' ' + countLabel + '. Přejít na nejbližší zápas bez tipu.');
    }
}

function sendTip(formData, homeBtn, awayBtn, loserRow) {
const winner = formData.get('winner');
const csrfToken = document.getElementById('globalCsrfToken')?.value || document.querySelector('input[name="_csrf"]')?.value || '';
formData.append('_csrf', csrfToken);
fetch('/tip', { 
    method: 'POST', 
    headers: { 
        'x-requested-with': 'fetch', 
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-CSRF-Token': csrfToken
    }, 
    body: formData.toString()
})
.then(async res => {
    if (!res.ok) {
        const message = await res.text();
        throw new Error(message || 'Chyba při ukládání tipu.');
    }
    if(homeBtn) { homeBtn.classList.toggle('selected', winner === 'home'); if(winner === 'home' && awayBtn) awayBtn.classList.remove('selected'); }
    if(awayBtn) { awayBtn.classList.toggle('selected', winner === 'away'); if(winner === 'away' && homeBtn) homeBtn.classList.remove('selected'); }
    if(loserRow) loserRow.style.display = 'table-row';
    updatePendingTipsSummary();
    // Aktualizace odznaku na ikoně PWA po uložení tipu (AJAX, bez reloadu)
    if (typeof syncAppBadge === 'function') syncAppBadge();
})
.catch(err => { console.error('Tip se nepodařilo uložit:', err); alert(err.message || 'Chyba připojení.'); });
}
document.querySelectorAll('button[data-winner]').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    const row = btn.closest('tr');
                    const matchId = row.dataset.matchId;
                    const winner = btn.dataset.winner;
                    const homeBtn = row.querySelector('.home-btn');
                    const awayBtn = row.querySelector('.away-btn');
                    
                    // Preskočíme informačný riadok o stave série (ak existuje)
                    let nextRow = row.nextElementSibling;
                    if (nextRow && nextRow.classList.contains('played-matches-row')) {
                        nextRow = nextRow.nextElementSibling;
                    }
                    
                    let targetRow = null;
                    let targetForm = null;

                    // Chytíme riadok s tipom nezávisle na tom, či je to "loser-row" (playoff) alebo "score-row" (základná časť)
                    if (nextRow && (nextRow.classList.contains('loser-row') || nextRow.classList.contains('score-row'))) {
                        targetRow = nextRow;
                        targetForm = targetRow.querySelector('form');
                    }

                    if (targetForm) {
                        const wInput = targetForm.querySelector('input[name="winner"]');
                        if (wInput) wInput.value = winner;
                    }

                    const formData = new URLSearchParams();
                    formData.append('matchId', matchId);
                    formData.append('winner', winner);

                    // Odošleme dáta (targetRow pošleme do funkcie, aby vedela, čo má zobraziť/skryť)
                    sendTip(formData, homeBtn, awayBtn, targetRow);
                });
            });
document.querySelectorAll('.loserwins-form').forEach(form => {
const matchId = form.querySelector('input[name="matchId"]').value; const winnerInput = form.querySelector('input[name="winner"]');
form.querySelectorAll('input[type="number"]').forEach(input => {
input.addEventListener('change', () => { if (!winnerInput.value) { alert('Vyber nejdřív vítěze!'); return; }
const scoreHome = form.querySelector('input[name="scoreHome"]').value; const scoreAway = form.querySelector('input[name="scoreAway"]').value;
if (scoreHome === '' || scoreAway === '') return;
const formData = new URLSearchParams(); formData.append('matchId', matchId); formData.append('winner', winnerInput.value);
formData.append('scoreHome', scoreHome); formData.append('scoreAway', scoreAway);
sendTip(formData, null, null, null); });
input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
});
const select = form.querySelector('select');
if (select) { select.addEventListener('change', () => { if (!winnerInput.value) { alert('Vyber nejdřív vítěze!'); return; }
const formData = new URLSearchParams(); formData.append('matchId', matchId); formData.append('winner', winnerInput.value); formData.append('loserWins', select.value);
sendTip(formData, null, null, null); }); }
});
});
document.addEventListener('DOMContentLoaded', () => {
    const sidebar = document.querySelector('.left-panel');
    if (!sidebar) return;

    // Načíst verzi a zobrazit v badge
    fetch('/api/version')
        .then(res => res.json())
        .then(data => {
            const versionBadge = document.getElementById('current-version');
            if (versionBadge) {
                versionBadge.textContent = data.version;
            }
        })
        .catch(err => console.error('Nepodařilo se načíst verzi', err));
});
</script></body></html>`;
        res.send(html);
});

// =========================================================
// 1. VÝBĚR HISTORIE (VŠECHNY LIGY & SEZÓNY)
// =========================================================
router.get('/history', requireLogin, async (req, res) => {
    try {
        const { TransferLeagues, Leagues, Matches, Teams } = require('../utils/mongoDataAccess');

        const [allSeasonData, matches, transferLeaguesData, brandings, allTeams] = await Promise.all([
            Leagues.findAll().catch(err => { console.error('Chyba načtení Leagues:', err); return {}; }),
            Matches.findAll().catch(err => { console.error('Chyba načtení Matches:', err); return []; }),
            TransferLeagues.findAll().catch(err => { console.error('Chyba načtení TransferLeagues:', err); return {}; }),
            LeagueBrandings.findAll().catch(err => { console.error('Chyba načtení LeagueBrandings:', err); return []; }),
            Teams.findAll().catch(err => { console.error('Chyba načtení Teams:', err); return []; })
        ]);

        const isTransferEnabled = (season, leagueName) => {
            return isTransferEnabledForSeason(transferLeaguesData, season, leagueName);
        };

        const historyMap = new Map();

        if (allSeasonData && typeof allSeasonData === 'object') {
            Object.keys(allSeasonData).forEach(season => {
                if (Array.isArray(allSeasonData[season]?.leagues)) {
                    allSeasonData[season].leagues.forEach(l => {
                        const leagueName = l.name || l;
                        const key = `${season}_${leagueName}`;
                        const hasTransfers = isTransferEnabled(season, leagueName);
                        const matchCount = Array.isArray(matches)
                            ? matches.filter(m => String(m.season) === String(season) && String(m.liga) === String(leagueName)).length
                            : 0;

                        historyMap.set(key, { season, liga: leagueName, hasTransfers, matchCount });
                    });
                }
            });
        }

        if (Array.isArray(matches)) {
            matches.forEach(m => {
                if (m.liga && m.season) {
                    const key = `${m.season}_${m.liga}`;
                    if (!historyMap.has(key)) {
                        const hasTransfers = isTransferEnabled(m.season, m.liga);
                        const matchCount = matches.filter(match => String(match.season) === String(m.season) && String(match.liga) === String(m.liga)).length;
                        historyMap.set(key, { season: m.season, liga: m.liga, hasTransfers, matchCount });
                    }
                }
            });
        }

        const friendlyMatchCounts = new Map();
        const friendlySeasons = [...new Set((Array.isArray(matches) ? matches : [])
            .filter(match => isFriendlyMatch(match) && match.season)
            .map(match => String(match.season)))];
        await Promise.all(friendlySeasons.map(async season => {
            const allowedLeagues = await getAllowedLeagues(season);
            const publicTeamIds = new Set((Array.isArray(allTeams) ? allTeams : [])
                .filter(team => String(team.season) === season && allowedLeagues.includes(team.liga))
                .map(team => String(team.id)));
            const matchCount = matches.filter(match =>
                String(match.season) === season &&
                isFriendlyMatch(match) &&
                isVisibleFriendlyMatch(match, publicTeamIds)
            ).length;
            friendlyMatchCounts.set(season, matchCount);
        }));

        for (const [season, matchCount] of friendlyMatchCounts) {
            if (!matchCount) continue;
            const key = `${season}_${FRIENDLY_LEAGUE_NAME}`;
            historyMap.set(key, {
                season,
                liga: FRIENDLY_LEAGUE_NAME,
                hasTransfers: false,
                matchCount
            });
        }

        for (const [key, entry] of historyMap) {
            if (entry.liga !== FRIENDLY_LEAGUE_NAME) continue;
            entry.matchCount = friendlyMatchCounts.get(String(entry.season)) || 0;
            entry.hasTransfers = false;
            if (!entry.matchCount) historyMap.delete(key);
        }

        const history = Array.from(historyMap.values());
        const groupedBySeason = history.reduce((acc, entry) => {
            if (!acc[entry.season]) acc[entry.season] = [];
            acc[entry.season].push(entry);
            return acc;
        }, {});

        const sortedSeasons = Object.keys(groupedBySeason).sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));

        let html = `
        <!DOCTYPE html>
        <html lang="cs">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <link rel="preconnect" href="https://fonts.googleapis.com">
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
            <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
            <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
            <title>Historie lig a sezón – Tipovačka</title>
            <link rel="stylesheet" href="/css/modern-design.css">
            <script src="/js/version-notification.js"></script>
            <link rel="icon" href="/images/logo.png">
        </head>
        ${typeof renderNotificationScript === 'function' ? renderNotificationScript(req.session?.csrfToken || '') : ''}
        <body class="usersite">
            ${await renderUserHeader({
            username: req.session?.user,
            selectedLiga: '',
            uniqueLeagues: [],
            activeTab: 'history',
            csrfToken: req.session?.csrfToken || '',
            timeWidgetHtml: typeof generateTimeWidget === 'function' ? await generateTimeWidget() : ''
        })}
            <main class="layout-single-column">
                <div class="section-header">
                    <h1 class="section-title">
                        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 0 0118 0z"/></svg>
                        Historie lig a sezón
                    </h1>
                </div>

                <div class="history-container" style="background: transparent; border: none; padding: 0; box-shadow: none;">
        `;

        if (sortedSeasons.length === 0) {
            html += `
                <div class="dashboard-section" style="text-align: center; padding: 40px 20px;">
                    <p style="color: var(--text-muted);">Zatím nebyla nalezena žádná historie lig ani sezón.</p>
                </div>
            `;
        }

        for (const season of sortedSeasons) {
            const leagues = groupedBySeason[season].sort((a, b) => a.liga.localeCompare(b.liga));

            html += `
                <div class="season-section" style="margin-bottom: 32px;">
                    <div class="date-divider" style="margin-top: 0; margin-bottom: 16px;">
                        <span class="date-badge">📅 Sezóna ${season}</span>
                        <div class="date-line"></div>
                    </div>
                    <div class="league-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 16px;">
            `;

            for (const entry of leagues) {
                const isFriendlyLeague = entry.liga === FRIENDLY_LEAGUE_NAME;
                const branding = findLeagueBranding(brandings, entry.liga, entry.season);
                const logo = getLeagueBrandingImageFilename(branding?.logo);
                const brandingAttributes = branding
                    ? 'data-league-branding="true"'
                    : '';
                const safeLeague = escapeHtml(entry.liga);
                const safeSeason = escapeHtml(entry.season);
                html += `
                    <div class="league-card" ${brandingAttributes} style="background: var(--bg-surface); border: 1px solid var(--border-subtle); border-radius: var(--radius-lg); padding: 18px; display: flex; flex-direction: column; justify-content: space-between; gap: 14px; box-shadow: var(--shadow-card); ${branding ? getLeagueBrandingStyle(branding) : ''}">
                        <div class="league-card-header" style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border-subtle); padding-bottom: 10px;">
                            <span class="league-name" style="font-size: 16px; font-weight: 800; color: #fff;">${logo ? `<img class="league-card-brand-logo" src="/images/${encodeURIComponent(logo)}" alt="">` : ''}${safeLeague}</span>
                            <span class="league-badge" style="font-size: 11px; font-weight: 700; color: var(--primary); background: var(--primary-subtle); padding: 2px 8px; border-radius: var(--radius-full);">${safeSeason}</span>
                        </div>
                        
                        <div class="league-stats" style="display: flex; align-items: center; gap: 12px; font-size: 12px; color: var(--text-muted);">
                            <span>🏆 <strong>${entry.matchCount}</strong> zápasů</span>
                            ${!isFriendlyLeague && (entry.hasTransfers
                    ? '<span style="color: var(--accent-green);">📜 Přestupy dostupné</span>'
                    : '<span style="color: var(--text-dim);">📜 Přestupy nedostupné</span>') || ''}
                        </div>

                        <div class="league-actions" style="display: grid; grid-template-columns: ${isFriendlyLeague ? '1fr' : '1fr 1fr'}; gap: 8px;">
                            <a href="/history/a/?liga=${encodeURIComponent(entry.liga)}&season=${encodeURIComponent(entry.season)}" class="btn-secondary" style="font-size: 12px; padding: 8px 10px; text-align: center;">
                                ${isFriendlyLeague ? '🤝 Přátelská utkání' : '⚽ Zápasy'}
                            </a>
                            ${!isFriendlyLeague ? `<a href="/history/table/?liga=${encodeURIComponent(entry.liga)}&season=${encodeURIComponent(entry.season)}" class="btn-secondary" style="font-size: 12px; padding: 8px 10px; text-align: center;">
                                📊 Tabulka
                            </a>
                            ${entry.hasTransfers
                    ? `<a href="/history/prestupy?liga=${encodeURIComponent(entry.liga)}&season=${encodeURIComponent(entry.season)}" class="btn-secondary" style="font-size: 12px; padding: 8px 10px; text-align: center;">
                                    📜 Přestupy
                                   </a>`
                    : `<button disabled class="btn-secondary" style="font-size: 12px; padding: 8px 10px; opacity: 0.4; cursor: not-allowed;" title="Přestupy pro tuto ligu/sezónu nejsou k dispozici">
                                    📜 Přestupy
                                   </button>`
                }
                            <a href="/history/roster?liga=${encodeURIComponent(entry.liga)}&season=${encodeURIComponent(entry.season)}" class="btn-secondary" style="font-size: 12px; padding: 8px 10px; text-align: center;">
                                👥 Soupisky
                            </a>
                            ` : ''}
                        </div>
                    </div>
                `;
            }

            html += `
                    </div>
                </div>
            `;
        }

        html += `
                </div>
            </main>
            <script>
                document.addEventListener('DOMContentLoaded', () => {
                    fetch('/api/version')
                        .then(res => res.json())
                        .then(data => {
                            const versionBadge = document.getElementById('current-version');
                            if (versionBadge) {
                                versionBadge.textContent = data.version;
                            }
                        })
                        .catch(err => console.error('Nepodařilo se načíst verzi', err));
                });
            </script>
        </body>
        </html>
        `;

        res.send(html);

    } catch (globalErr) {
        console.error('Kritická chyba při generování stránky historie:', globalErr);
        res.status(500).send('Archiv svazu je momentálně zamčený – historie se nenačetla.');
    }
});

// =========================================================
// 2. HISTORIE PŘESTUPŮ (/history/prestupy)
// =========================================================
router.get('/history/prestupy', requireLogin, async (req, res) => {
    try {
        if (req.query.liga === FRIENDLY_LEAGUE_NAME && req.query.season) {
            return res.redirect(`/history/a?liga=${encodeURIComponent(req.query.liga)}&season=${encodeURIComponent(req.query.season)}`);
        }
        const { Transfers, TransferLeagues, Teams, Leagues } = require('../utils/mongoDataAccess');
        const transfersData = await Transfers.findAll();
        const transferLeaguesData = await TransferLeagues.findAll();
        const allTeams = await Teams.findAll();
        const leaguesData = await Leagues.findAll();

        const selectedLiga = escapeHtml(req.query.liga);
        const selectedSeason = escapeHtml(req.query.season);
        const selectedGroup = req.query.group ? parseInt(req.query.group) : null;

        if (!selectedLiga || !selectedSeason) {
            return res.redirect('/history');
        }
        if (!isTransferEnabledForSeason(transferLeaguesData, selectedSeason, selectedLiga)) {
            return res.redirect('/history');
        }

        // Check if league is multigroup
        const leaguesForSeasonData = leaguesData[selectedSeason]?.leagues || [];
        const leagueObj = leaguesForSeasonData.find(l => l.name === selectedLiga);
        const isMultigroup = leagueObj?.isMultigroup || false;
        const groupCount = leagueObj?.groupCount || 1;

        const teamsInSelectedLiga = allTeams.filter(t =>
            t.liga === selectedLiga && t.season === selectedSeason && t.active && (!selectedGroup || t.group === selectedGroup)
        );

        const currentTransfers = transfersData?.[selectedSeason]?.[selectedLiga] || {};

        let html = `
<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
    <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
    <title>Přestupy – ${selectedLiga} ${selectedSeason}</title>
<link rel="stylesheet" href="/css/modern-design.css" />
<script src="/js/version-notification.js"></script>
<link rel="icon" href="/images/logo.png">
</head>
${typeof renderNotificationScript === 'function' ? renderNotificationScript(req.session?.csrfToken || '') : ''}
<body class="usersite">
${await renderUserHeader({
            username: req.session?.user,
            selectedLiga: selectedLiga,
            uniqueLeagues: [],
            activeTab: 'history',
            csrfToken: req.session?.csrfToken || '',
            timeWidgetHtml: typeof generateTimeWidget === 'function' ? await generateTimeWidget() : ''
        })}
<main class="layout-single-column">
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom: 20px;">
        <div class="segmented-tabs">
            <a class="segmented-btn" href="/">Aktuální sezóna</a>
            <a class="segmented-btn" href="/history">← Zpět na výběr</a>
            <a class="segmented-btn" href="/history/a/?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">Tipy zápasů</a>
            <a class="segmented-btn" href="/history/table/?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">Tipy tabulky</a>
            <a class="segmented-btn active" href="/history/prestupy?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">📜 Přestupy</a>
            <a class="segmented-btn" href="/history/roster?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">👥 Soupisky</a>
        </div>
    </div>

    <div class="section-header">
        <div class="section-title">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M16 3h5v5"/><path d="M4 20L21 3"/><path d="M21 16v5h-5"/><path d="M15 15l6 6"/><path d="M4 4l5 5"/></svg>
            Přestupy a Spekulace – ${selectedLiga} (${selectedSeason})
        </div>
        ${isMultigroup ? `
        <div style="display: flex; gap: 10px; align-items: center;">
            <label style="color: #888; font-size: 14px;">Skupina:</label>
            <select onchange="window.location.href = '/history/prestupy?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}&group=' + this.value" style="padding: 6px 12px; border-radius: 8px; border: 1px solid #444; background-color: #1e293b !important; color: #fff !important; font-size: 14px;">
                <option value="">Všechny skupiny</option>
                ${[...Array(groupCount).keys()].map(i => `<option value="${i+1}" ${selectedGroup === i+1 ? 'selected' : ''}>Skupina ${String.fromCharCode(65+i)}</option>`).join('')}
            </select>
        </div>` : ''}
    </div>
    <div style="display: grid; gap: 15px; width: 100%;">
`;

        const formatPlayerName = (rawName) => {
            let style = 'color: white;';
            let icon = '';
            let name = rawName;

            if (name.includes('(X)')) {
                style = 'color: #ff6666; text-decoration: line-through; opacity: 0.7;';
                icon = '❌ ';
                name = name.replace('(X)', '');
            } else if (name.includes('(-)')) {
                style = 'color: #888; text-decoration: line-through; opacity: 0.5; font-style: italic;';
                icon = '🚫 ';
                name = name.replace('(-)', '');
            } else if (name.includes('(!)')) {
                style = 'color: #ffd700; font-weight: bold; text-shadow: 0 0 8px rgba(255, 215, 0, 0.4);';
                icon = '🔥 ';
                name = name.replace('(!)', '');
            } else if (name.includes('(?)')) {
                style = 'color: #00d4ff; font-style: italic;';
                icon = '❓ ';
                name = name.replace('(?)', '');
            } else if (name.includes('(K)')) {
                style = 'color: #ffaa00; font-weight: bold;';
                icon = '📄 ';
                name = name.replace('(K)', '');
            } else if (name.includes('(loan)')) {
                style = 'color: #9b59b6; font-weight: bold; text-shadow: 0 0 8px rgba(155, 89, 182, 0.4);';
                icon = '🔄 ';
                name = name.replace('(loan)', '');
            }

            const colorMatch = name.match(/#([0-9a-fA-F]{3,6})/);
            if (colorMatch) {
                style = `color: ${colorMatch[0]}; font-weight: bold;`;
                name = name.replace(colorMatch[0], '');
            }

            return `<span style="${style}">${icon}${name.trim()}</span>`;
        };

        const renderList = (arr) => {
            if (!arr || arr.length === 0) return '<div style="color: gray; font-size: 0.8em; font-style: italic;">-</div>';

            return arr.map(player => `
                <div style="font-size: 0.95em; padding: 3px 0; border-bottom: 1px solid rgba(255,255,255,0.05);">
                    ${formatPlayerName(player)}
                </div>
            `).join('');
        };

        if (teamsInSelectedLiga.length === 0) {
            html += `<div class="dashboard-section" style="text-align: center; padding: 40px; color: var(--text-dim);">Žádné týmy v lize ${selectedLiga} pro sezónu ${selectedSeason}</div>`;
        } else {
            teamsInSelectedLiga.sort((a, b) => (a.group - b.group) || a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).forEach(team => {
                const tId = String(team.id);
                const tData = currentTransfers[tId] || { specIn: [], specOut: [], confIn: [], confOut: [] };
                const logoUrl = team.logo ? `/logoteamu/${team.logo}` : '/images/logo.png';

                html += `
                <div class="transfer-team-card">
                    <div class="transfer-team-header">
                        <div class="transfer-team-info">
                            <img src="${logoUrl}" alt="${team.name}" class="transfer-team-logo">
                            <div class="transfer-team-title">${team.name}</div>
                        </div>
                    </div>

                    <div class="transfer-cols-grid">
                        <div class="transfer-watermark" style="background-image: url('${logoUrl}');"></div>
                        
                        <div class="transfer-col col-spec-in">
                            <div class="transfer-col-header">⚡ Spekulace IN</div>
                            ${renderList(tData.specIn)}
                        </div>

                        <div class="transfer-col col-spec-out">
                            <div class="transfer-col-header">⚡ Spekulace OUT</div>
                            ${renderList(tData.specOut)}
                        </div>

                        <div class="transfer-col col-conf-in">
                            <div class="transfer-col-header">✓ Příchody</div>
                            ${renderList(tData.confIn)}
                        </div>

                        <div class="transfer-col col-conf-out">
                            <div class="transfer-col-header">✕ Odchody</div>
                            ${renderList(tData.confOut)}
                        </div>
                    </div>
                </div>
                `;
            });
        }

        html += `
    </div>
</main>
<script>
    document.addEventListener('DOMContentLoaded', () => {
        fetch('/api/version')
            .then(res => res.json())
            .then(data => {
                const versionBadge = document.getElementById('current-version');
                if (versionBadge) {
                    versionBadge.textContent = data.version;
                }
            })
            .catch(err => console.error('Nepodařilo se načíst verzi', err));
    });
</script>
</body>
</html>
`;

        res.send(html);
    } catch (err) {
        console.error('Chyba v /history/prestupy:', err);
        res.status(500).send('Archiv svazu je momentálně zamčený – historie přestupů se nenačetla.');
    }
});

// =========================================================
// 3. HISTORIE TIPŮ ZÁPASŮ (/history/a)
// =========================================================
router.get('/history/a', requireLogin, async (req, res) => {
    try {
        if (!req.query.liga || !req.query.season) return res.redirect('/history');

        const data = await prepareDashboardData(req, true);
        const { username, selectedSeason, selectedLiga, teams, matches, allUsers, userStats } = data;

        const { TransferLeagues } = require('../utils/mongoDataAccess');
        const transferLeaguesData = await TransferLeagues.findAll().catch(() => ({}));
        const hasTransferLeagues = isTransferEnabledForSeason(transferLeaguesData, selectedSeason, selectedLiga);
        const isFriendlyLeague = selectedLiga === FRIENDLY_LEAGUE_NAME;
        const allowedLeagues = isFriendlyLeague ? await getAllowedLeagues(selectedSeason) : [];
        const publicFriendlyTeamIds = new Set(teams
            .filter(team => allowedLeagues.includes(team.liga))
            .map(team => String(team.id)));

        const historyMatches = matches.filter(match =>
            String(match.season) === String(selectedSeason) &&
            (isFriendlyLeague
                ? isFriendlyMatch(match)
                : String(match.liga) === String(selectedLiga)) &&
            (!isFriendlyLeague || isVisibleFriendlyMatch(match, publicFriendlyTeamIds))
        );
        const usersWithTips = allUsers.filter(user => historyMatches.some(match => {
            if (isFriendlyMatch(match)) {
                return isFriendlyLeague && getFriendlyMatchTip(user, match, selectedSeason);
            }
            const tips = user.tips?.[selectedSeason]?.[selectedLiga];
            return Array.isArray(tips) && tips.some(tip => String(tip.matchId) === String(match.id));
        })).sort((a, b) => a.username.localeCompare(b.username));
        const initialUser = usersWithTips.find(u => u.username === username) ? username : (usersWithTips[0]?.username || "");

        let html = `
<!DOCTYPE html>
<html lang="cs">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="preconnect" href="https://fonts.googleapis.com">
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
            <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
            <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
            <title>Tipovačka – Historie ${selectedLiga} ${selectedSeason}</title>
<link rel="stylesheet" href="/css/modern-design.css" />
<script src="/js/version-notification.js"></script>
<script src="/js/match-tips.js?v=h2h-winner-20261129"></script>
<link rel="icon" href="/images/logo.png">
</head>
${typeof renderNotificationScript === 'function' ? renderNotificationScript(req.session?.csrfToken || '') : ''}
<body class="usersite">
${await renderUserHeader({
            username: username,
            selectedLiga: selectedLiga,
            uniqueLeagues: [],
            activeTab: 'history',
            csrfToken: req.session?.csrfToken || '',
            timeWidgetHtml: typeof generateTimeWidget === 'function' ? await generateTimeWidget() : ''
        })}
<main class="main_page">
<div style="grid-column: 1 / -1; margin-bottom: 12px;">
    <div class="segmented-tabs">
        <a class="segmented-btn" href="/">Aktuální sezóna</a>
        <a class="segmented-btn" href="/history">← Zpět na výběr</a>
        <a class="segmented-btn active" href="/history/a/?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">Tipy zápasů</a>
        ${!isFriendlyLeague ? `<a class="segmented-btn" href="/history/table/?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">Tipy tabulky</a>` : ''}
        ${!isFriendlyLeague && hasTransferLeagues
            ? `<a class="segmented-btn" href="/history/prestupy?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">📜 Přestupy</a>`
            : ''
        }
        ${!isFriendlyLeague ? `<a class="segmented-btn" href="/history/roster?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">👥 Soupisky</a>` : ''}
    </div>
</div>
`;
        html += isFriendlyLeague
            ? renderFriendlyTipsLeftPanel(matches, allUsers, selectedSeason, publicFriendlyTeamIds)
            : await generateLeftPanel(data, true);
        html += `<script>
        const globalStatsData = ${JSON.stringify(userStats)};

        fetch('/api/version')
            .then(res => res.json())
            .then(data => {
                const versionBadge = document.getElementById('current-version');
                if (versionBadge) versionBadge.textContent = data.version;
            })
            .catch(err => console.error('Nepodařilo se načíst verzi', err));

        function showUserHistory(username) {
    const safeName = username.replace(/[^a-zA-Z0-9]/g, '_');

    document.querySelectorAll('.history-team-wrapper').forEach(wrapper => {
        // 1. Najdeme skrytý span s informací o třídě (right-selected / wrong-selected)
        const activeItem = wrapper.querySelector('span.history-item.user-' + safeName + ':not(.badge)');
        const parentBtn = wrapper.querySelector('.team-link');
        if (!parentBtn) return;

        // Resetujeme předchozí výběry
        parentBtn.classList.remove('selected', 'right-selected', 'wrong-selected');

        // Pokud daný uživatel tipoval tento tým
        if (activeItem) {
            const statusClass = activeItem.dataset.tdClass;
            if (statusClass) {
                parentBtn.classList.add('selected', statusClass);
            }
        }

        // 2. Schováme VŠECHNY bodové odznaky v tomto týmu
        wrapper.querySelectorAll('span.badge.history-item').forEach(badge => {
            badge.style.display = 'none';
        });

        // 3. Zobrazíme POUZE bodový odznak nově vybraného uživatele
        const activeBadge = wrapper.querySelector('span.badge.history-item.user-' + safeName);
        if (activeBadge) {
            activeBadge.style.display = 'inline-flex';
        }
    });

    // 4. Přepnutí skóre pro Playoff
    document.querySelectorAll('.history-score-wrapper').forEach(wrapper => {
        wrapper.querySelectorAll('.history-score-item').forEach(el => el.style.display = 'none');
        const activeScore = wrapper.querySelector('.user-' + safeName);
        if (activeScore) {
            activeScore.style.display = 'flex';
        }
    });
}

        
function toggleSeriesDetails(btn) {
            const details = btn.nextElementSibling;
            const expanded = btn.getAttribute('aria-expanded') === 'true';
            details.hidden = expanded;
            btn.setAttribute('aria-expanded', String(!expanded));
            btn.querySelector('.series-toggle-icon').textContent = expanded ? '▾' : '▴';
        }
        </script>
        <section class="matches-container">
            <div class="section-header" style="justify-content: space-between; flex-wrap: wrap; gap: 10px;">
                <div class="section-title">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 0 0118 0z"/></svg>
                    Historie tipů zápasů
                </div>
                <div style="display: flex; align-items: center; gap: 10px;">
                    <label for="historyUserSelect" style="color: var(--text-muted); font-size: 13px; font-weight: 600;">Zobrazit tipéra:</label>
                    <select id="historyUserSelect" class="modern-select" onchange="showUserHistory(this.value)" style="width: auto; padding: 6px 12px; font-weight: 700;">`;

        if (usersWithTips.length === 0) {
            html += `<option disabled selected>Žádná data</option>`;
        } else {
            usersWithTips.forEach(u => {
                const isSelected = u.username === initialUser ? 'selected' : '';
                html += `<option value="${u.username}" ${isSelected}>${u.username}</option>`;
            });
        }

        html += `   </select></div></div>`;

        const groupedMatches = historyMatches
            .filter(match => match.result)
            .sort((a, b) => new Date(b.datetime) - new Date(a.datetime))
            .reduce((groups, match) => {
                const dateTime = match.datetime || match.date || "Neznámý čas";
                const datePart = dateTime.includes('T') ? dateTime.split('T')[0] : dateTime.split(' ')[0];
                if (!groups[datePart]) groups[datePart] = [];
                groups[datePart].push(match);
                return groups;
            }, {});

        const renderUserTip = (u, match, type) => {
            const userTip = isFriendlyMatch(match)
                ? (isFriendlyLeague ? getFriendlyMatchTip(u, match, selectedSeason) : null)
                : u.tips?.[selectedSeason]?.[selectedLiga]?.find(t => Number(t.matchId) === Number(match.id));
            const selectedWinner = userTip?.winner;
            const bo = match.bo || 1;
            const isPlayoffBo1 = match.isPlayoff && bo === 1;

            const safeUser = u.username.replace(/[^a-zA-Z0-9]/g, '_');
            const isInitial = u.username === initialUser;

            const friendlyPoints = isFriendlyMatch(match) ? getFriendlyMatchTipPoints(match, userTip) : null;
            let earnedPoints = friendlyPoints ?? 0;
            let isCorrectTip = isFriendlyMatch(match)
                ? friendlyPoints === 1
                : selectedWinner === match.result?.winner;

            if (!isFriendlyMatch(match) && isCorrectTip) {
                if (!match.isPlayoff) {
                    earnedPoints = 1;
                } else if (isPlayoffBo1) {
                    const tH = userTip?.scoreHome ?? 0;
                    const tA = userTip?.scoreAway ?? 0;
                    const totalDiff = Math.abs(tH - match.result.scoreHome) + Math.abs(tA - match.result.scoreAway);
                    if (totalDiff === 0) earnedPoints = 5;
                    else if (totalDiff === 1) earnedPoints = 4;
                    else if (totalDiff === 2) earnedPoints = 3;
                    else earnedPoints = 1;
                } else if (match.isPlayoff && bo > 1) {
                    let realLoserWins = match.result.winner === 'home' ? (match.result.scoreAway || 0) : (match.result.scoreHome || 0);
                    if (parseInt(userTip?.loserWins) === realLoserWins) {
                        earnedPoints = 3;
                    } else {
                        earnedPoints = 1;
                    }
                }
            }

            if (type === 'home' || type === 'away') {
                const isSelected = selectedWinner === type;
                const tdStatusClass = isSelected ? (isCorrectTip ? 'right-selected' : 'wrong-selected') : '';

                let badgeStyle = "background: rgba(239, 68, 68, 0.2); color: #ef4444; border: 1px solid #ef4444;";
                if (isCorrectTip) {
                    badgeStyle = "background: rgba(34, 197, 94, 0.2); color: #22c55e; border: 1px solid #22c55e;";
                }

                // Badge s body pro ZČ (s mezerou od fajfky/textu)
                // Místo staré podmínky (isSelected && !match.isPlayoff)
                const pointsBadgeHtml = (!match.isPlayoff && isSelected) ? `
                    <span class="badge history-item user-${safeUser}" style="display:${isInitial ? 'inline-flex' : 'none'}; ${badgeStyle} font-weight: 800; padding: 2px 7px; border-radius: var(--radius-md); font-size: 11px; flex-shrink: 0; margin-left: 5px; margin-right: 5px;">
                    ${earnedPoints > 0 ? `+${earnedPoints} b.` : '0 b.'}
                    </span>
                ` : '';

                return {
                    html: isSelected ? `<span class="history-item user-${safeUser}" data-td-class="${tdStatusClass}" style="display:none;"></span>` : '',
                    pointsBadgeHtml,
                    isSelected,
                    tdStatusClass
                };
            }

            if (type === 'score' && match.isPlayoff) {
                let content = 'Netipováno';
                if (selectedWinner) {
                    content = bo === 1 ? `${userTip?.scoreHome ?? 0} : ${userTip?.scoreAway ?? 0}` : `Série: ${userTip?.loserWins ?? 0} výher poraženého`;
                }

                let badgeStyle = "background: rgba(239, 68, 68, 0.15); color: #ef4444; border: 1px solid #ef4444;";
                if (isCorrectTip) {
                    badgeStyle = "background: rgba(34, 197, 94, 0.15); color: #22c55e; border: 1px solid #22c55e;";
                }

                return {
                    html: `
            <div class="history-score-item user-${safeUser}" style="display:${isInitial ? 'flex' : 'none'}; align-items:center; justify-content:center; gap:12px; width:100%;">
                <span style="color: var(--text-muted); font-size: 13px;">Tip skóre: <strong style="color: #fff; font-size: 14px;">${content}</strong></span>
                <span class="badge" style="${badgeStyle} font-weight: 800; padding: 3px 10px; border-radius: var(--radius-md); font-size: 12px;">
                    ${earnedPoints > 0 ? `+${earnedPoints} b.` : '0 b.'}
                </span>
            </div>`
                };
            }

            return { html: '' };
        };

        for (const [dateKey, matchesOnDate] of Object.entries(groupedMatches)) {
            const dateValue = new Date(`${dateKey}T12:00:00`);
            const formattedDate = Number.isNaN(dateValue.getTime())
                ? dateKey
                : new Intl.DateTimeFormat('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric', timeZone: 'Europe/Prague' }).format(dateValue);

            html += `
            <div class="date-divider date-divider-subtle">
                <span class="date-badge">📅 ${formattedDate}</span>
                <div class="date-line"></div>
            </div>
            <table class="matches-table">
                <colgroup>
                    <col style="width: calc(45%);">
                    <col style="width: 5%;">
                    <col style="width: calc(45%);">
                </colgroup>
                <thead class="matches-table-header">
                    <tr><th colspan="3">${isFriendlyLeague ? 'Výsledky a body tipérů' : 'Výsledky & Tipy'}</th></tr>
                </thead>
                <tbody>`;

            for (const match of matchesOnDate) {
                const homeTeamObj = teams.find(t => String(t.id) === String(match.homeTeamId));
                const awayTeamObj = teams.find(t => String(t.id) === String(match.awayTeamId));

                const homeTeamName = homeTeamObj?.name || '???';
                const awayTeamName = awayTeamObj?.name || '???';

                const homeLogoUrl = homeTeamObj?.logo ? `/logoteamu/${homeTeamObj.logo}` : '/images/logo.png';
                const awayLogoUrl = awayTeamObj?.logo ? `/logoteamu/${awayTeamObj.logo}` : '/images/logo.png';

                const matchTime = match.datetime ? match.datetime.slice(11, 16) : '';
                const decisionLabel = getMatchDecisionLabel(match.result);

                let homeCellItems = "", awayCellItems = "", scoreCellHTML = "";
                let initHomeClass = "", initAwayClass = "";

                const tipsBreakdown = isFriendlyMatch(match)
                    ? null
                    : getMatchTipsBreakdown(match, allUsers, selectedSeason, selectedLiga, username, true);
                const homeTipsHtml = tipsBreakdown
                    ? renderMatchTipsSide(tipsBreakdown.home, match.id, 'home', homeTeamName, true)
                    : '';
                const awayTipsHtml = tipsBreakdown
                    ? renderMatchTipsSide(tipsBreakdown.away, match.id, 'away', awayTeamName, true)
                    : '';

                usersWithTips.forEach(u => {
                    const homeRes = renderUserTip(u, match, 'home');
                    const awayRes = renderUserTip(u, match, 'away');

                    // Přidáváme JAK skrytý element se stavem, TAK bodový badge pro VŠECHNY uživatele
                    homeCellItems += homeRes.html + homeRes.pointsBadgeHtml;
                    awayCellItems += awayRes.html + awayRes.pointsBadgeHtml;

                    if (match.isPlayoff) {
                        const scoreRes = renderUserTip(u, match, 'score');
                        scoreCellHTML += scoreRes.html;
                    }

                    if (u.username === initialUser) {
                        if (homeRes.isSelected) {
                            initHomeClass = homeRes.tdStatusClass;
                        }
                        if (awayRes.isSelected) {
                            initAwayClass = awayRes.tdStatusClass;
                        }
                    }
                });

                html += `
<tr class="match-row simple-match-row">
    <td style="width: calc(45%);">
        <div class="history-team-wrapper">
            <div class="team-link home-btn ${initHomeClass ? 'selected ' + initHomeClass : ''}" style="cursor: default;">
                <div class="team-info-row" style="display: flex; align-items: center; justify-content: space-between; width: 100%; min-width: 0;">
                    <!-- Levá strana: Logo a Název týmu -->
                    <div style="display: flex; align-items: center; gap: 8px; min-width: 0; overflow: hidden;">
                        <div class="team-logo-small-wrap" style="flex-shrink: 0;"><img src="${homeLogoUrl}" alt=""></div>
                        <span style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${homeTeamName}</span>
                    </div>
                    <!-- Pravá strana: Všechny připravené odznaky (drží v jedné řadě) -->
                    <div style="display: flex; align-items: center; gap: 5px; margin-left: auto; flex-shrink: 0; white-space: nowrap;">
                        ${homeCellItems}
                    </div>
                </div>
            </div>
            ${homeTipsHtml}
        </div>
    </td>
        <td class="vs">
                <div class="vs-inner vs-history" onclick="openMatchDetailModal('${escapeHtmlGlobal(String(match.id))}', { liga: '${escapeHtmlGlobal(selectedLiga)}', season: '${escapeHtmlGlobal(selectedSeason)}' })" title="Detail zápasu" role="button" tabindex="0" style="cursor: pointer;">
            <span class="match-vs">${match.result?.scoreHome ?? 0}:${match.result?.scoreAway ?? 0}</span>
            ${decisionLabel ? `<span class="vs-ot">${decisionLabel}</span>` : ''}
            ${isFriendlyMatch(match) ? '<span class="match-friendly-label" title="Body se započítávají pouze do přátelské soutěže">🤝 přátelský</span>' : ''}
            ${matchTime ? `<span class="match-time">${matchTime}</span>` : ''}
        </div>
    </td>
    <td style="width: calc(45%);">
        <div class="history-team-wrapper">
            <div class="team-link away-btn ${initAwayClass ? 'selected ' + initAwayClass : ''}" style="cursor: default;">
                <div class="team-info-row" style="display: flex; align-items: center; justify-content: space-between; width: 100%; min-width: 0;">
                    <!-- Levá strana u hostů: Všechny připravené odznaky -->
                    <div style="display: flex; align-items: center; gap: 5px; margin-right: auto; flex-shrink: 0; white-space: nowrap;">
                        ${awayCellItems}
                    </div>
                    <!-- Pravá strana u hostů: Název týmu a Logo -->
                    <div style="display: flex; align-items: center; gap: 8px; min-width: 0; overflow: hidden;">
                        <span style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${awayTeamName}</span>
                        <div class="team-logo-small-wrap" style="flex-shrink: 0;"><img src="${awayLogoUrl}" alt=""></div>
                    </div>
                </div>
            </div>
            ${awayTipsHtml}
        </div>
    </td>
</tr>`;

                if (match.isPlayoff && match.bo > 1 && match.playedMatches && match.playedMatches.length > 0) {
                    let seriesHomeWins = 0;
                    let seriesAwayWins = 0;

                    const detailedRows = match.playedMatches.map((pm, idx) => {
                        const displayHome = pm.sideSwap ? awayTeamName : homeTeamName;
                        const displayAway = pm.sideSwap ? homeTeamName : awayTeamName;
                        const displayScoreH = pm.sideSwap ? pm.scoreAway : pm.scoreHome;
                        const displayScoreA = pm.sideSwap ? pm.scoreHome : pm.scoreAway;

                        const resultHomeWon = pm.scoreHome > pm.scoreAway ||
                            (pm.scoreHome === pm.scoreAway && pm.shootoutScoreHome > pm.shootoutScoreAway);
                        const hWinner = pm.sideSwap ? !resultHomeWon : resultHomeWon;
                        if (resultHomeWon) seriesHomeWins++; else seriesAwayWins++;

                        return `
                        <div class="playoff-series-game">
                            <span class="playoff-series-game-number">${idx + 1}.</span>
                            <span class="playoff-series-game-team home ${hWinner ? 'winner' : ''}">${displayHome}</span>
                            <span class="playoff-series-game-score">
                                ${displayScoreH}:${displayScoreA}${getMatchDecisionLabel(pm, pm.sideSwap) ? `<small>${getMatchDecisionLabel(pm, pm.sideSwap)}</small>` : ''}
                            </span>
                            <span class="playoff-series-game-team away ${!hWinner ? 'winner' : ''}">${displayAway}</span>
                        </div>`;
                    }).join('');

                    html += `
                    <tr class="played-matches-row" style="background: transparent; border-top: none;">
                        <td colspan="3" style="padding: 0; border-top: none;">
                            <div class="playoff-series-progress">
                            <button type="button" class="playoff-series-header" onclick="toggleSeriesDetails(this)" aria-expanded="false" aria-controls="series-details-${match.id}" style="justify-content: center; gap: 15px;">
                                <span>Průběh série</span>
                                <span class="playoff-series-score" style="margin: 0;">${seriesHomeWins}:${seriesAwayWins}</span>
                                <span class="series-toggle-icon" aria-hidden="true">▾</span>
                            </button>
                            <div id="series-details-${match.id}" class="series-details playoff-series-matches" hidden>
                                ${detailedRows}
                            </div>
                            </div>
                        </td>
                    </tr>`;
                }

                // Tento řádek se teď vykresluje pro VŠECHNY ZÁPASY (ZČ i Playoff)
                html += `
                <tr class="match-row score-row">
                    <td colspan="3" style="padding: 8px 12px; background: var(--bg-card); border-top: none; text-align: center;">
                        <div class="history-score-wrapper">${scoreCellHTML}</div>
                    </td>
                </tr>`;
            }
            html += `</tbody></table>`;
        }

        html += `</section></main></body></html>`;
        res.send(html);
    } catch (err) {
        console.error('Chyba v /history/a:', err);
        res.status(500).send('Archiv svazu je momentálně zamčený – historie zápasů se nenačetla.');
    }
});

// =========================================================
// 4. HISTORIE TIPŮ TABULKY (/history/table)
// =========================================================
router.get('/history/table', requireLogin, async (req, res) => {
    try {
        if (!req.query.liga || !req.query.season) return res.redirect('/history');
        if (req.query.liga === FRIENDLY_LEAGUE_NAME) {
            return res.redirect(`/history/a?liga=${encodeURIComponent(req.query.liga)}&season=${encodeURIComponent(req.query.season)}`);
        }

        const data = await prepareDashboardData(req, true);
        const { username, selectedSeason, selectedLiga, sortedGroupKeys, groupedTeams, globalRealRankMap, allUsers, tableTips, isTipsLocked } = data;

        const { TransferLeagues } = require('../utils/mongoDataAccess');
        const transferLeaguesData = await TransferLeagues.findAll().catch(() => ({}));
        const hasTransferLeagues = isTransferEnabledForSeason(transferLeaguesData, selectedSeason, selectedLiga);

        const usersWithTableTips = allUsers.filter(u => tableTips?.[selectedSeason]?.[selectedLiga]?.[u.username]).sort((a, b) => a.username.localeCompare(b.username));
        const initialUser = usersWithTableTips.find(u => u.username === username) ? username : (usersWithTableTips[0]?.username || "");

        let html = `
<!DOCTYPE html>
<html lang="cs">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="preconnect" href="https://fonts.googleapis.com">
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
            <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
            <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
            <title>Tipovačka – Historie tabulky ${selectedLiga} ${selectedSeason}</title>
<link rel="stylesheet" href="/css/modern-design.css" />
<script src="/js/version-notification.js"></script>
<link rel="icon" href="/images/logo.png">
</head>
${typeof renderNotificationScript === 'function' ? renderNotificationScript(req.session?.csrfToken || '') : ''}
<body class="usersite">
${await renderUserHeader({
            username: username,
            selectedLiga: selectedLiga,
            uniqueLeagues: [],
            activeTab: 'history',
            csrfToken: req.session?.csrfToken || '',
            timeWidgetHtml: typeof generateTimeWidget === 'function' ? await generateTimeWidget() : ''
        })}
<main class="main_page">
<div style="grid-column: 1 / -1; margin-bottom: 12px;">
    <div class="segmented-tabs">
        <a class="segmented-btn" href="/">Aktuální sezóna</a>
        <a class="segmented-btn" href="/history">← Zpět na výběr</a>
        <a class="segmented-btn" href="/history/a/?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">Tipy zápasů</a>
        <a class="segmented-btn active" href="/history/table/?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">Tipy tabulky</a>
        ${hasTransferLeagues
            ? `<a class="segmented-btn" href="/history/prestupy?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">📜 Přestupy</a>`
            : ''
        }
        <a class="segmented-btn" href="/history/roster?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">👥 Soupisky</a>
    </div>
</div>
`;
        html += await generateLeftPanel(data, true);
        html += `
        <script>
        function showUserTableHistory(username) {
            document.querySelectorAll('.user-history-table-container').forEach(el => el.style.display = 'none');
            const safeName = username.replace(/[^a-zA-Z0-9]/g, '_');
            document.querySelectorAll('.user-table-' + safeName).forEach(el => el.style.display = 'block');
        }

        fetch('/api/version')
            .then(res => res.json())
            .then(data => {
                const versionBadge = document.getElementById('current-version');
                if (versionBadge) versionBadge.textContent = data.version;
            })
            .catch(err => console.error('Nepodařilo se načíst verzi', err));
        </script>
        <section class="matches-container">
            <div class="section-header" style="justify-content: space-between; flex-wrap: wrap; gap: 10px;">
                <div class="section-title">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 20V10"/><path d="M18 20V4"/><path d="M6 20v-4"/></svg>
                    Historie tipů tabulky
                </div>
                <div style="display: flex; align-items: center; gap: 10px;">
                    <label for="historyUserSelect" style="color: var(--text-muted); font-size: 13px; font-weight: 600;">Zobrazit tipéra:</label>
                    <select id="historyUserSelect" class="modern-select" onchange="showUserTableHistory(this.value)" style="width: auto; padding: 6px 12px; font-weight: 700;">`;

        if (usersWithTableTips.length === 0) {
            html += `<option disabled selected>Žádná data</option>`;
        } else {
            usersWithTableTips.forEach(u => {
                const isSelected = u.username === initialUser ? 'selected' : '';
                html += `<option value="${u.username}" ${isSelected}>${u.username}</option>`;
            });
        }
        html += `</select></div></div>`;

        if (usersWithTableTips.length === 0) {
            html += `<div class="dashboard-section" style="text-align: center; color: var(--text-muted);">V této sezóně nikdo netipoval tabulku.</div>`;
        } else {
            usersWithTableTips.forEach(u => {
                const safeName = u.username.replace(/[^a-zA-Z0-9]/g, '_');
                const isVisible = u.username === initialUser ? 'block' : 'none';
                const userTipData = tableTips?.[selectedSeason]?.[selectedLiga]?.[u.username] || {};

                html += `<div class="user-history-table-container user-table-${safeName}" style="display:${isVisible};">`;
                for (const gKey of sortedGroupKeys) {
                    const groupLabel = typeof getGroupDisplayLabel === 'function' ? getGroupDisplayLabel(gKey) : gKey;
                    const isGroupLocked = (isTipsLocked === true) || (Array.isArray(isTipsLocked) && isTipsLocked.includes(gKey));

                    const teamsForTip = [...groupedTeams[gKey]];

                    let userGroupTipIds = [];
                    if (Array.isArray(userTipData)) userGroupTipIds = userTipData; else userGroupTipIds = userTipData[gKey] || [];
                    const hasTip = userGroupTipIds.length > 0;

                    if (hasTip) {
                        teamsForTip.sort((a, b) => {
                            const idxA = userGroupTipIds.indexOf(a.id);
                            const idxB = userGroupTipIds.indexOf(b.id);
                            if (idxA === -1) return 1;
                            if (idxB === -1) return -1;
                            return idxA - idxB;
                        });
                    } else {
                        teamsForTip.sort((a, b) => (globalRealRankMap[a.id] || 99) - (globalRealRankMap[b.id] || 99));
                    }

                    html += `<div style="margin-top: 15px;">
                        ${groupLabel ? `<h3 style="border-bottom:1px solid var(--border-subtle); padding-bottom: 8px; font-size: 15px; margin-bottom: 12px;">${groupLabel}</h3>` : ''}
                        <ul class="sortable-list" style="margin-top: 0;">`;

                    teamsForTip.forEach((team, index) => {
                        const userRank = index + 1;
                        const realRank = globalRealRankMap[team.id] || '?';
                        const diff = userRank - realRank;
                        const isCorrect = (diff === 0);
                        const logoUrl = team.logo ? `/logoteamu/${team.logo}` : '/images/logo.png';

                        let diffText;
                        let diffColor = "var(--text-dim)";

                        if (hasTip) {
                            if (isGroupLocked) {
                                if (isCorrect) {
                                    diffText = "✔ Trefa (+1)";
                                    diffColor = "var(--accent-green)";
                                } else {
                                    diffText = `Skutečnost: ${realRank}. (${Math.abs(diff)})`;
                                    diffColor = "var(--accent-amber)";
                                }
                            } else {
                                diffText = `Uloženo`;
                                diffColor = "var(--text-muted)";
                            }
                        } else {
                            diffText = "Netipováno";
                        }

                        html += `
                        <li class="sortable-item ${isCorrect && isGroupLocked ? 'is-correct' : ''}" style="cursor: default; opacity: 0.95;">
                            <span class="sortable-rank">${userRank}</span>
                            <div class="team-cell">
                                <img src="${logoUrl}" alt="" class="team-logo-small">
                                <span class="sortable-team-name">${team.name}</span>
                            </div>

                            <div style="display:flex; align-items:center; gap: 12px; margin-left: auto;">
                                <span style="color: ${diffColor}; font-weight: 700; font-size: 12px;">${diffText}</span>
                            </div>
                        </li>`;
                    });
                    html += `</ul></div>`;
                }
                html += `</div>`;
            });
        }

        html += `</section></main></body></html>`;
        res.send(html);
    } catch (err) {
        console.error('Chyba v /history/table:', err);
        res.status(500).send('Archiv svazu je momentálně zamčený – historie tabulky se nenačetla.');
    }
});

// =========================================================
// 5. HISTORIE SOUPISEK (/history/roster)
// =========================================================
router.get('/history/roster', requireLogin, async (req, res) => {
    try {
        if (!req.query.liga || !req.query.season) return res.redirect('/history');
        if (req.query.liga === FRIENDLY_LEAGUE_NAME) {
            return res.redirect(`/history/a?liga=${encodeURIComponent(req.query.liga)}&season=${encodeURIComponent(req.query.season)}`);
        }

        const selectedGroup = req.query.group ? parseInt(req.query.group) : null;

        const data = await prepareDashboardData(req, true);
        const { username, selectedSeason, selectedLiga, teamsInSelectedLiga } = data;

        // Check if league is multigroup
        const { Leagues, TransferLeagues } = require('../utils/mongoDataAccess');
        const [leaguesData, transferLeaguesData] = await Promise.all([
            Leagues.findAll(),
            TransferLeagues.findAll()
        ]);
        const leaguesForSeasonData = leaguesData[selectedSeason]?.leagues || [];
        const leagueObj = leaguesForSeasonData.find(l => l.name === selectedLiga);
        const isMultigroup = leagueObj?.isMultigroup || false;
        const groupCount = leagueObj?.groupCount || 1;
        const hasTransferLeagues = isTransferEnabledForSeason(
            transferLeaguesData,
            selectedSeason,
            selectedLiga
        );

        // Filter teams by group if selected
        const filteredTeams = selectedGroup ? teamsInSelectedLiga.filter(t => t.group === selectedGroup) : teamsInSelectedLiga;
        filteredTeams.sort((a, b) => (a.group - b.group) || a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' }));

        let html = `
<!DOCTYPE html>
<html lang="cs">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="preconnect" href="https://fonts.googleapis.com">
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
            <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
            <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
            <title>Soupisky – ${selectedLiga} ${selectedSeason}</title>
<link rel="stylesheet" href="/css/modern-design.css" />
<script src="/js/version-notification.js"></script>
<link rel="icon" href="/images/logo.png">
</head>
${typeof renderNotificationScript === 'function' ? renderNotificationScript(req.session?.csrfToken || '') : ''}
<body class="usersite">
${await renderUserHeader({
            username: username,
            selectedLiga: selectedLiga,
            uniqueLeagues: [],
            activeTab: 'history',
            csrfToken: req.session?.csrfToken || '',
            timeWidgetHtml: typeof generateTimeWidget === 'function' ? await generateTimeWidget() : ''
        })}
<main class="layout-single-column">
    <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom: 20px;">
        <div class="segmented-tabs">
            <a class="segmented-btn" href="/">Aktuální sezóna</a>
            <a class="segmented-btn" href="/history">← Zpět na výběr</a>
            <a class="segmented-btn" href="/history/a/?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">Tipy zápasů</a>
            <a class="segmented-btn" href="/history/table/?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">Tipy tabulky</a>
            ${hasTransferLeagues
                ? `<a class="segmented-btn" href="/history/prestupy?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">📜 Přestupy</a>`
                : ''
            }
            <a class="segmented-btn active" href="/history/roster?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}">👥 Soupisky</a>
        </div>
    </div>

    <div class="section-header">
        <div class="section-title">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
            Soupisky – ${selectedLiga} (${selectedSeason})
        </div>
        ${isMultigroup ? `
        <div style="display: flex; gap: 10px; align-items: center;">
            <label style="color: #888; font-size: 14px;">Skupina:</label>
            <select onchange="window.location.href = '/history/roster?liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}&group=' + this.value" style="padding: 6px 12px; border-radius: 8px; border: 1px solid #444; background-color: #1e293b !important; color: #fff !important; font-size: 14px;">
                <option value="">Všechny skupiny</option>
                ${[...Array(groupCount).keys()].map(i => `<option value="${i+1}" ${selectedGroup === i+1 ? 'selected' : ''}>Skupina ${String.fromCharCode(65+i)}</option>`).join('')}
            </select>
        </div>` : ''}
    </div>

    <div id="allRostersView" class="all-rosters-grid" data-team-ids='${JSON.stringify(filteredTeams.sort((a, b) => (a.group - b.group) || a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => t.id))}' data-teams='${JSON.stringify(filteredTeams.sort((a, b) => (a.group - b.group) || a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })))}' data-season='${selectedSeason}'></div>

<script>
function escapeRosterHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    })[char]);
}

const rosterLogoColorCache = new Map();

function getRosterLogoColor(logoUrl) {
    if (rosterLogoColorCache.has(logoUrl)) return rosterLogoColorCache.get(logoUrl);

    const colorPromise = new Promise(resolve => {
        const image = new Image();
        image.onload = () => {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = 40;
                canvas.height = 40;
                const context = canvas.getContext('2d', { willReadFrequently: true });
                context.drawImage(image, 0, 0, canvas.width, canvas.height);
                const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
                const colors = new Map();

                for (let index = 0; index < pixels.length; index += 4) {
                    if (pixels[index + 3] < 80) continue;
                    const red = pixels[index];
                    const green = pixels[index + 1];
                    const blue = pixels[index + 2];
                    const key = [red >> 3, green >> 3, blue >> 3].join(',');
                    const color = colors.get(key) || { red: 0, green: 0, blue: 0, count: 0 };
                    color.red += red;
                    color.green += green;
                    color.blue += blue;
                    color.count += 1;
                    colors.set(key, color);
                }

                const toHex = value => Math.round(value).toString(16).padStart(2, '0');
                const rankedColors = [...colors.values()].sort((first, second) => second.count - first.count);
                if (!rankedColors.length) return resolve(['#53617a']);
                const isTeamColor = color => {
                    const red = color.red / color.count;
                    const green = color.green / color.count;
                    const blue = color.blue / color.count;
                    return Math.max(red, green, blue) - Math.min(red, green, blue) >= 40;
                };
                const teamColors = rankedColors.filter(isTeamColor);
                const candidates = teamColors.length ? teamColors : rankedColors;
                const primary = candidates[0];
                const secondary = candidates.slice(1).find(color => {
                    const red = primary.red / primary.count - color.red / color.count;
                    const green = primary.green / primary.count - color.green / color.count;
                    const blue = primary.blue / primary.count - color.blue / color.count;
                    return red * red + green * green + blue * blue >= 32 * 32;
                });
                const dominant = secondary ? [primary, secondary] : [primary];
                resolve(dominant.map(color =>
                    '#' + toHex(color.red / color.count) + toHex(color.green / color.count) + toHex(color.blue / color.count)
                ));
            } catch (error) {
                console.warn('Barvu dresu se nepodařilo určit z loga.', error);
                resolve(['#53617a']);
            }
        };
        image.onerror = () => resolve(['#53617a']);
        image.src = logoUrl;
    });

    rosterLogoColorCache.set(logoUrl, colorPromise);
    return colorPromise;
}

function isLightRosterColor(hexColor) {
    const match = /^#([0-9a-f]{6})$/i.exec(hexColor || '');
    if (!match) return false;
    const value = parseInt(match[1], 16);
    const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map(channel => {
        const normalized = channel / 255;
        return normalized <= 0.04045 ? normalized / 12.92 : Math.pow((normalized + 0.055) / 1.055, 2.4);
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722 > 0.55;
}

async function renderRosterContent(data) {
    const positionList = ['Brankář', 'Obránce', 'Útočník', 'Centr', 'Křídlo', 'Jiné'];
    const positions = Object.fromEntries(positionList.map(position => [position, []]));
    const defaultPosition = 'Jiné';
    const jerseyColors = await getRosterLogoColor(data.logoUrl);
    const jerseyPrimary = jerseyColors[0];
    const jerseySecondary = jerseyColors[1] || jerseyPrimary;

    (data.players || data.roster || []).forEach(player => {
        const position = positions[player.position] ? player.position : defaultPosition;
        positions[position].push(player);
    });

    const sections = positionList.map(position => {
        const players = positions[position].sort((a, b) => (a.number || 999) - (b.number || 999));
        if (!players.length) return '';

        const cards = players.map(player => {
            const statusColor = /^#[0-9a-f]{6}$/i.test(player.statusColor || '') ? player.statusColor : '#64748b';
            const number = escapeRosterHtml(player.number || '-');
            return '<article class="roster-player-card" style="--roster-status-color:' + statusColor + '">' +
                '<img class="roster-player-watermark" src="' + escapeRosterHtml(data.logoUrl) + '" alt="" aria-hidden="true">' +
                '<div class="roster-player-topline"><span class="roster-jersey-number" style="--roster-jersey-color:' + jerseyPrimary + ';--roster-jersey-secondary:' + jerseySecondary + ';--roster-jersey-text:' + (isLightRosterColor(jerseyPrimary) ? '#172033' : '#fff') + '">' +
                '<svg viewBox="0 0 80 80" aria-hidden="true" focusable="false"><path class="roster-jersey-shape" d="M27 8 36 14h8l9-6 11 5 14 18-11 10-8-8v39H21V33l-8 8L2 31l14-18z"/><path class="roster-jersey-sleeves" d="m16 13 11-5 8 5-9 22-11 5L2 31z M64 13 53 8l-8 5 9 22 11 5 13-9z"/><path class="roster-jersey-collar" d="M34 13q6 8 12 0"/></svg>' +
                '<span class="roster-jersey-number-label">' + number + '</span></span>' +
                '<span class="roster-player-status" style="--roster-status-color:' + statusColor + '">' +
                '<span aria-hidden="true">' + escapeRosterHtml(player.statusIcon || '') + '</span>' +
                escapeRosterHtml(player.statusLabel || player.status || 'Aktivní') + '</span></div>' +
                '<div class="roster-player-name">' + escapeRosterHtml(player.name) + '</div>' +
                (player.statusDetails ? '<div class="roster-player-details">' + escapeRosterHtml(player.statusDetails) + '</div>' : '') +
                '</article>';
        }).join('');

        return '<section class="roster-position-section">' +
            '<h3 class="roster-position-title"><span>' + players.length + '</span>' + escapeRosterHtml(position) + '</h3>' +
            '<div class="roster-player-grid">' + cards + '</div></section>';
    }).join('');

    return sections || '<div class="roster-empty-state">Žádní hráči v soupisce</div>';
}

async function showAllRostersModern() {
    const allRostersView = document.getElementById('allRostersView');
    if (!allRostersView) return;

    allRostersView.innerHTML = '<div class="roster-loading">Načítám všechny soupisky...</div>';
    try {
        const teamIds = JSON.parse(allRostersView.dataset.teamIds || '[]');
        const teams = JSON.parse(allRostersView.dataset.teams || '[]');
        const season = allRostersView.dataset.season;

        const cards = await Promise.all(teamIds.map(async teamId => {
            const response = await fetch('/api/players/' + encodeURIComponent(teamId) + '?season=' + encodeURIComponent(season));
            if (!response.ok) throw new Error('Nepodařilo se načíst soupisku týmu ' + teamId + '.');
            const data = await response.json();
            const team = teams.find(item => String(item.id) === String(teamId));
            const logoUrl = data.logoUrl || (team?.logo ? '/logoteamu/' + encodeURIComponent(team.logo) : '/images/logo.png');
            
            return '<section class="roster-team-card"><header class="roster-team-header">' +
                '<div class="roster-team-info"><img src="' + escapeRosterHtml(logoUrl) + '" alt="" class="roster-team-logo">' +
                '<h2 class="roster-team-title">' + escapeRosterHtml(team?.name || 'Tým') + '</h2></div></header>' +
                '<div class="roster-team-content">' + await renderRosterContent(data) + '</div></section>';
        }));
        allRostersView.innerHTML = '<div class="all-rosters-grid" style="display: grid; gap: 20px; width: 100%;">' + cards.join('') + '</div>';
    } catch (error) {
        console.error('Chyba při načítání soupisek:', error);
        allRostersView.innerHTML = '<div class="roster-empty-state is-error">Chyba při načítání soupisek.</div>';
    }
}

document.addEventListener('DOMContentLoaded', () => {
    fetch('/api/version')
        .then(res => res.json())
        .then(data => {
            const versionBadge = document.getElementById('current-version');
            if (versionBadge) versionBadge.textContent = data.version;
        })
        .catch(err => console.error('Nepodařilo se načíst verzi', err));

    showAllRostersModern();
});
</script>
</main>
</body>
</html>`;

        res.send(html);
    } catch (error) {
        console.error('Chyba v /history/roster route:', error);
        res.status(500).send('Historické soupisky se nepodařilo vytáhnout ze sklepa.');
    }
});

module.exports = router;

router.get("/prestupy", requireLogin, async (req, res) => {
    try {
        // Odstraněna podmínka kontroly veřejné ligy - přestupy jsou viditelné vždy

        // 1. ZAVOLÁME MOZEK, KTERÝ VŠE VYPOČÍTÁ BĚHEM MILISEKUNDY
        const data = await prepareDashboardData(req);
        if (data.selectedLiga === FRIENDLY_LEAGUE_NAME) {
            return res.redirect(`/?liga=${encodeURIComponent(data.selectedLiga)}&season=${encodeURIComponent(data.selectedSeason)}`);
        }

        // 2. VYBALÍME SI PROMĚNNÉ, KTERÉ POTŘEBUJE HTML (Destructuring)
        const {
            username, selectedLiga, selectedSeason, uniqueLeagues, teamsInSelectedLiga,
            activeTransferLeagues, currentTransfers,
        } = data;

        // Check if league is multigroup
        const { Leagues } = require('../utils/mongoDataAccess');
        const leaguesData = await Leagues.findAll();
        const leaguesForSeasonData = leaguesData[selectedSeason]?.leagues || [];
        const leagueObj = leaguesForSeasonData.find(l => l.name === selectedLiga);
        const isMultigroup = leagueObj?.isMultigroup || false;
        const groupCount = leagueObj?.groupCount || 1;

        // Get selected group from query
        const selectedGroup = req.query.group ? parseInt(req.query.group) : null;

        // Filter teams by group if selected
        const filteredTeams = selectedGroup ? teamsInSelectedLiga.filter(t => t.group === selectedGroup) : teamsInSelectedLiga;
        
        // Načtení nastavení
        const settingsData = await Settings.findAll();
// --- HTML START ---
    let html = `
<!DOCTYPE html>
<html lang="cs">
<head>
<link rel="preconnect" href="https://fonts.googleapis.com">
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
            <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
            <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Přestupy – Tipovačka</title>
<link rel="stylesheet" href="/css/modern-design.css" />
<script src="/js/version-notification.js"></script>
<link rel="icon" href="/images/logo.png">
</head>
${renderNotificationScript(req.session.csrfToken || '')}
<body class="usersite">
${await renderUserHeader({
    username: username,
    selectedLiga: selectedLiga,
    uniqueLeagues: uniqueLeagues,
    activeTab: 'prestupy',
    csrfToken: req.session.csrfToken || '',
    timeWidgetHtml: await generateTimeWidget()
})}
<main class="main_page">
`
html += await generateLeftPanel(data);

    html += `<section class="matches-container" style="flex: 1; padding: 10px;">`;
        // KONTROLA: Má tato liga zapnuté přestupy? (podpora obou formátů)
        const hasTransferLeagues = isTransferEnabledForSeason(activeTransferLeagues, selectedSeason, selectedLiga);
        
        if (!hasTransferLeagues) {
            // Pokud nejsou přestupy, zobrazit všechny soupisky
            html += `<div class="transfer-page-actions transfer-page-actions-rosters">
                <a href="/history/prestupy" class="transfer-history-link">📜 Historie přestupů</a>
                ${isMultigroup ? `
                <div style="display: flex; gap: 10px; align-items: center;">
                    <label style="color: #888; font-size: 14px;">Skupina:</label>
                    <select onchange="window.location.href = '/prestupy?liga=${encodeURIComponent(selectedLiga)}&group=' + this.value" style="padding: 6px 12px; border-radius: 8px; border: 1px solid #444; background-color: #1e293b !important; color: #fff !important; font-size: 14px;">
                        <option value="">Všechny skupiny</option>
                        ${[...Array(groupCount).keys()].map(i => `<option value="${i+1}" ${selectedGroup === i+1 ? 'selected' : ''}>Skupina ${String.fromCharCode(65+i)}</option>`).join('')}
                    </select>
                </div>` : ''}
            </div>
            <h2 style="margin-top: 0; text-align: center; border-bottom: 2px solid orangered; padding-bottom: 10px;">Soupisky - ${selectedLiga}</h2>
            <div id="allRostersView" style="margin-top: 15px;" data-team-ids='${JSON.stringify(filteredTeams.sort((a, b) => (a.group - b.group) || a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => t.id))}' data-teams='${JSON.stringify(filteredTeams.sort((a, b) => (a.group - b.group) || a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })))}'></div>`;
        } else {
            // --- SEKCE PŘESTUPŮ ---
            html += `<div class="transfer-page-actions">
                <a href="/history/prestupy" class="transfer-history-link">📜 Historie přestupů</a>
                ${isMultigroup ? `
                <div style="display: flex; gap: 10px; align-items: center;">
                    <label style="color: #888; font-size: 14px;">Skupina:</label>
                    <select onchange="window.location.href = '/prestupy?liga=${encodeURIComponent(selectedLiga)}&group=' + this.value" style="padding: 6px 12px; border-radius: 8px; border: 1px solid #444; background-color: #1e293b !important; color: #fff !important; font-size: 14px;">
                        <option value="">Všechny skupiny</option>
                        ${[...Array(groupCount).keys()].map(i => `<option value="${i+1}" ${selectedGroup === i+1 ? 'selected' : ''}>Skupina ${String.fromCharCode(65+i)}</option>`).join('')}
                    </select>
                </div>` : ''}
                <button onclick="toggleView()" id="toggleViewBtn" class="transfer-view-toggle" type="button">👥 Zobrazit soupisky</button>
            </div>
            <h2 id="viewTitle" style="margin-top: 0; text-align: center; border-bottom: 2px solid orangered; padding-bottom: 10px;">Přestupy a Spekulace - ${selectedLiga}</h2>

            <div id="transfersContainer">
            <div id="individualTeamsView" style="display: grid; gap: 15px; margin-top: 15px;">`;

            // --- Uvnitř router.get("/prestupy", ...) v sekci else (kde jsou povolené přestupy) ---

// 1. FUNKCE PRO OBARVOVÁNÍ (Vlož ji před cyklus forEach)
            const formatPlayerName = (rawName) => {
                let style = 'color: white;'; // Výchozí barva
                let icon = '';
                let name = rawName;

                // A. Detekce značek
                if (name.includes('(X)')) { // Potvrzený odchod
                    style = 'color: #ff6666; text-decoration: line-through; opacity: 0.7;';
                    icon = '❌ ';
                    name = name.replace('(X)', '');
                }
                else if (name.includes('(-)')) { // Ukončená spekulace
                    style = 'color: #888; text-decoration: line-through; opacity: 0.5; font-style: italic;';
                    icon = '🚫 ';
                    name = name.replace('(-)', '');
                }
                else if (name.includes('(!)')) { // Bomba přechod
                    style = 'color: #ffd700; font-weight: bold; text-shadow: 0 0 8px rgba(255, 215, 0, 0.4);';
                    icon = '🔥 ';
                    name = name.replace('(!)', '');
                }
                else if (name.includes('(?)')) { //spekulace
                    style = 'color: #00d4ff; font-style: italic;';
                    icon = '❓ ';
                    name = name.replace('(?)', '');
                }
                else if (name.includes('(K)')) { // Konec smlouvy
                    style = 'color: #ffaa00; font-weight: bold;';
                    icon = '📄 ';
                    name = name.replace('(K)', '');
                }
                else if (name.includes('(loan)')) { // Hostování
                    style = 'color: #9b59b6; font-weight: bold; text-shadow: 0 0 8px rgba(155, 89, 182, 0.4);';
                    icon = '🔄 ';
                    name = name.replace('(loan)', '');
                }

                // B. Detekce vlastní barvy přes hashtag (např. #00ff00)
                const colorMatch = name.match(/#([0-9a-fA-F]{3,6})/);
                if (colorMatch) {
                    style = `color: ${colorMatch[0]}; font-weight: bold;`;
                    name = name.replace(colorMatch[0], ''); // Odstraníme ten kód z textu
                }

                return `<span style="${style}">${icon}${name.trim()}</span>`;
            };

// 2. VYLEPŠENÝ RENDER LIST
            const renderList = (arr) => {
                if (!arr || arr.length === 0) return '<div style="color: gray; font-size: 0.8em; font-style: italic;">-</div>';

                return arr.map(player => `
        <div style="font-size: 0.95em; padding: 3px 0; border-bottom: 1px solid rgba(255,255,255,0.05);">
            ${formatPlayerName(player)}
        </div>
    `).join('');
            };
// 3. VYKRESLENÍ KARET (Zůstává podobné, jen volá vylepšený renderList)
            filteredTeams.sort((a, b) => (a.group - b.group) || a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).forEach(team => {
                const tId = String(team.id);
                const tData = currentTransfers[tId] || { specIn: [], specOut: [], confIn: [], confOut: [] };
                const logoUrl = team.logo ? `/logoteamu/${team.logo}` : '/images/logo.png';

                html += `
    <div class="transfer-team-card">
        <div class="transfer-team-header">
            <div class="transfer-team-info">
                <img src="${logoUrl}" alt="${team.name}" class="transfer-team-logo">
                <div class="transfer-team-title">${team.name}</div>
            </div>
            <button onclick="toggleRosterModern(${team.id})" class="nav-pill active" style="padding: 6px 14px; font-size: 12px; cursor: pointer;">👥 Soupiska</button>
        </div>

        <div id="roster-${team.id}" style="display: none; background: var(--bg-card); padding: 20px; border-bottom: 1px solid var(--border-subtle);">
            <div style="text-align: center; color: var(--text-dim); font-size: 0.9em;">Načítám soupisku...</div>
        </div>

        <div id="transfers-${team.id}" class="transfer-cols-grid">
            <div class="transfer-watermark" style="background-image: url('${logoUrl}');"></div>
            
            <div class="transfer-col col-spec-in">
                <div class="transfer-col-header">⚡ Spekulace IN</div>
                ${renderList(tData.specIn)}
            </div>

            <div class="transfer-col col-spec-out">
                <div class="transfer-col-header">⚡ Spekulace OUT</div>
                ${renderList(tData.specOut)}
            </div>

            <div class="transfer-col col-conf-in">
                <div class="transfer-col-header">✓ Příchody</div>
                ${renderList(tData.confIn)}
            </div>

            <div class="transfer-col col-conf-out">
                <div class="transfer-col-header">✕ Odchody</div>
                ${renderList(tData.confOut)}
            </div>
        </div>
    </div>`;
            });

            html += `</div>`;
            html += `<div id="allRostersView" style="display: none; margin-top: 15px;" data-team-ids='${JSON.stringify(teamsInSelectedLiga.map(t => t.id))}' data-teams='${JSON.stringify(teamsInSelectedLiga)}'></div>`;
            html += `</div>`;
        }

        // JavaScript pro načítání soupisek
        html += `
<script>
let currentView = 'transfers'; // 'roster' nebo 'transfers'
let selectedLiga = '${selectedLiga}'; // Vybraná liga pro čtení defaultView

async function toggleView() {
    const allRostersView = document.getElementById('allRostersView');
    const individualTeamsView = document.getElementById('individualTeamsView');
    const toggleViewBtn = document.getElementById('toggleViewBtn');
    const viewTitle = document.getElementById('viewTitle');
    
    if (currentView === 'transfers') {
        // Přepnout na soupisky
        currentView = 'roster';
        individualTeamsView.style.display = 'none';
        allRostersView.style.display = 'block';
        toggleViewBtn.textContent = '🔄 Zobrazit přestupy';
        viewTitle.textContent = 'Soupisky - ${selectedLiga}';
        await showAllRostersModern();
    } else {
        // Přepnout na přestupy
        currentView = 'transfers';
        allRostersView.style.display = 'none';
        individualTeamsView.style.display = 'grid';
        toggleViewBtn.textContent = '👥 Zobrazit soupisky';
        viewTitle.textContent = 'Přestupy a Spekulace - ${selectedLiga}';
    }
}

function escapeRosterHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    })[char]);
}

const rosterLogoColorCache = new Map();

function getRosterLogoColor(logoUrl) {
    if (rosterLogoColorCache.has(logoUrl)) return rosterLogoColorCache.get(logoUrl);

    const colorPromise = new Promise(resolve => {
        const image = new Image();
        image.onload = () => {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = 40;
                canvas.height = 40;
                const context = canvas.getContext('2d', { willReadFrequently: true });
                context.drawImage(image, 0, 0, canvas.width, canvas.height);
                const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
                const colors = new Map();

                for (let index = 0; index < pixels.length; index += 4) {
                    if (pixels[index + 3] < 80) continue;
                    const red = pixels[index];
                    const green = pixels[index + 1];
                    const blue = pixels[index + 2];
                    const key = [red >> 3, green >> 3, blue >> 3].join(',');
                    const color = colors.get(key) || { red: 0, green: 0, blue: 0, count: 0 };
                    color.red += red;
                    color.green += green;
                    color.blue += blue;
                    color.count += 1;
                    colors.set(key, color);
                }

                const toHex = value => Math.round(value).toString(16).padStart(2, '0');
                const rankedColors = [...colors.values()].sort((first, second) => second.count - first.count);
                if (!rankedColors.length) return resolve(['#53617a']);
                const isTeamColor = color => {
                    const red = color.red / color.count;
                    const green = color.green / color.count;
                    const blue = color.blue / color.count;
                    return Math.max(red, green, blue) - Math.min(red, green, blue) >= 40;
                };
                const teamColors = rankedColors.filter(isTeamColor);
                const candidates = teamColors.length ? teamColors : rankedColors;
                const primary = candidates[0];
                const secondary = candidates.slice(1).find(color => {
                    const red = primary.red / primary.count - color.red / color.count;
                    const green = primary.green / primary.count - color.green / color.count;
                    const blue = primary.blue / primary.count - color.blue / color.count;
                    return red * red + green * green + blue * blue >= 32 * 32;
                });
                const dominant = secondary ? [primary, secondary] : [primary];
                resolve(dominant.map(color =>
                    '#' + toHex(color.red / color.count) + toHex(color.green / color.count) + toHex(color.blue / color.count)
                ));
            } catch (error) {
                console.warn('Barvu dresu se nepodařilo určit z loga.', error);
                resolve(['#53617a']);
            }
        };
        image.onerror = () => resolve(['#53617a']);
        image.src = logoUrl;
    });

    rosterLogoColorCache.set(logoUrl, colorPromise);
    return colorPromise;
}

async function renderRosterContent(data) {
    const positionList = ['Brankář', 'Obránce', 'Útočník', 'Centr', 'Křídlo', 'Jiné'];
    const positions = Object.fromEntries(positionList.map(position => [position, []]));
    const defaultPosition = 'Jiné';
    const jerseyColors = await getRosterLogoColor(data.logoUrl);
    const jerseyPrimary = jerseyColors[0];
    const jerseySecondary = jerseyColors[1] || jerseyPrimary;

    (data.players || []).forEach(player => {
        const position = positions[player.position] ? player.position : defaultPosition;
        positions[position].push(player);
    });

    const sections = positionList.map(position => {
        const players = positions[position].sort((a, b) => (a.number || 999) - (b.number || 999));
        if (!players.length) return '';

        const cards = players.map(player => {
            const statusColor = /^#[0-9a-f]{6}$/i.test(player.statusColor || '') ? player.statusColor : '#64748b';
            const number = escapeRosterHtml(player.number || '-');
            return '<article class="roster-player-card" style="--roster-status-color:' + statusColor + '">' +
                '<img class="roster-player-watermark" src="' + escapeRosterHtml(data.logoUrl) + '" alt="" aria-hidden="true">' +
                '<div class="roster-player-topline"><span class="roster-jersey-number" style="--roster-jersey-color:' + jerseyPrimary + ';--roster-jersey-secondary:' + jerseySecondary + ';--roster-jersey-text:' + (isLightRosterColor(jerseyPrimary) ? '#172033' : '#fff') + '">' +
                '<svg viewBox="0 0 80 80" aria-hidden="true" focusable="false"><path class="roster-jersey-shape" d="M27 8 36 14h8l9-6 11 5 14 18-11 10-8-8v39H21V33l-8 8L2 31l14-18z"/><path class="roster-jersey-sleeves" d="m16 13 11-5 8 5-9 22-11 5L2 31z M64 13 53 8l-8 5 9 22 11 5 13-9z"/><path class="roster-jersey-collar" d="M34 13q6 8 12 0"/></svg>' +
                '<span class="roster-jersey-number-label">' + number + '</span></span>' +
                '<span class="roster-player-status" style="--roster-status-color:' + statusColor + '">' +
                '<span aria-hidden="true">' + escapeRosterHtml(player.statusIcon || '') + '</span>' +
                escapeRosterHtml(player.statusLabel || player.status || 'Aktivní') + '</span></div>' +
                '<div class="roster-player-name">' + escapeRosterHtml(player.name) + '</div>' +
                (player.statusDetails ? '<div class="roster-player-details">' + escapeRosterHtml(player.statusDetails) + '</div>' : '') +
                '</article>';
        }).join('');

        return '<section class="roster-position-section">' +
            '<h3 class="roster-position-title"><span>' + players.length + '</span>' + escapeRosterHtml(position) + '</h3>' +
            '<div class="roster-player-grid">' + cards + '</div></section>';
    }).join('');

    return sections || '<div class="roster-empty-state">Žádní hráči v soupisce</div>';
}

function isLightRosterColor(hexColor) {
    const match = /^#([0-9a-f]{6})$/i.exec(hexColor || '');
    if (!match) return false;
    const value = parseInt(match[1], 16);
    const channels = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map(channel => {
        const normalized = channel / 255;
        return normalized <= 0.04045 ? normalized / 12.92 : Math.pow((normalized + 0.055) / 1.055, 2.4);
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722 > 0.55;
}

async function toggleRosterModern(teamId) {
    const rosterDiv = document.getElementById('roster-' + teamId);
    const transfersDiv = document.getElementById('transfers-' + teamId);

    if (rosterDiv.style.display === 'none' || rosterDiv.style.display === '') {
        rosterDiv.style.display = 'block';
        transfersDiv.style.display = 'none';
        rosterDiv.innerHTML = '<div class="roster-loading">Načítám soupisku...</div>';

        try {
            const response = await fetch('/api/players/' + encodeURIComponent(teamId));
            if (!response.ok) throw new Error('Soupisku se nepodařilo načíst.');
            rosterDiv.innerHTML = await renderRosterContent(await response.json());
        } catch (error) {
            console.error('Chyba při načítání soupisky:', error);
            rosterDiv.innerHTML = '<div class="roster-empty-state is-error">Chyba při načítání soupisky</div>';
        }
    } else {
        rosterDiv.style.display = 'none';
        transfersDiv.style.display = 'grid';
    }
}

async function showAllRostersModern() {
    const allRostersView = document.getElementById('allRostersView');
    if (!allRostersView) return;

    allRostersView.innerHTML = '<div class="roster-loading">Načítám všechny soupisky...</div>';
    try {
        const teamIds = JSON.parse(allRostersView.dataset.teamIds || '[]');
        const teams = JSON.parse(allRostersView.dataset.teams || '[]');
        const cards = await Promise.all(teamIds.map(async teamId => {
            const response = await fetch('/api/players/' + encodeURIComponent(teamId));
            if (!response.ok) throw new Error('Nepodařilo se načíst soupisku týmu ' + teamId + '.');
            const data = await response.json();
            const team = teams.find(item => String(item.id) === String(teamId));
            const logoUrl = team?.logo ? '/logoteamu/' + encodeURIComponent(team.logo) : '/images/logo.png';
            return '<section class="roster-team-card"><header class="roster-team-header">' +
                '<div class="roster-team-info"><img src="' + escapeRosterHtml(logoUrl) + '" alt="" class="roster-team-logo">' +
                '<h2 class="roster-team-title">' + escapeRosterHtml(team?.name || 'Tým') + '</h2></div></header>' +
                '<div class="roster-team-content">' + await renderRosterContent(data) + '</div></section>';
        }));
        allRostersView.innerHTML = '<div class="all-rosters-grid">' + cards.join('') + '</div>';
    } catch (error) {
        console.error('Chyba při načítání soupisek:', error);
        allRostersView.innerHTML = '<div class="roster-empty-state is-error">Chyba při načítání soupisek.</div>';
    }
}

async function toggleRoster(teamId) {
    const rosterDiv = document.getElementById('roster-' + teamId);
    const transfersDiv = document.getElementById('transfers-' + teamId);
    
    if (rosterDiv.style.display === 'none' || rosterDiv.style.display === '') {
        // Zobrazit soupisku, skrýt přestupy
        rosterDiv.style.display = 'block';
        transfersDiv.style.display = 'none';
        rosterDiv.innerHTML = '<div style="text-align: center; color: #888; font-size: 0.9em;">Načítám soupisku...</div>';

        try {
            const res = await fetch('/api/players/' + teamId);
            const data = await res.json();

            if (data.players && data.players.length > 0) {
                // Rozdělení hráčů podle pozice
                const positionList = ['Brankář', 'Obránce', 'Útočník', 'Centr', 'Křídlo', 'Jiné'];
                const defaultPos = 'Jiné';
                const positions = {};
                positionList.forEach(pos => { positions[pos] = []; });
                
                data.players.forEach(p => {
                    const pos = p.position || defaultPos;
                    if (positions[pos]) {
                        positions[pos].push(p);
                    } else {
                        positions[defaultPos].push(p);
                    }
                });

                // Seřadit hráče v každé kategorii podle čísla dresu
                positionList.forEach(pos => {
                    positions[pos].sort((a, b) => (a.number || 999) - (b.number || 999));
                });

                let playersHtml = '';
                positionList.forEach(pos => {
                    const players = positions[pos];
                    if (players.length > 0) {
                        playersHtml += '<div style="margin-bottom: 25px;">';
                        playersHtml += '<h3 style="color: #00d4ff; font-size: 1.2em; margin: 0 0 12px 0; border-bottom: 2px solid #00d4ff; padding-bottom: 8px; display: flex; align-items: center; gap: 10px;">';
                        playersHtml += '<span style="background: linear-gradient(135deg, #00d4ff, #0099cc); color: #000; padding: 4px 12px; font-size: 0.9em; font-weight: bold;">' + players.length + '</span>';
                        playersHtml += pos + '</h3>';
                        playersHtml += '<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px;">';
                        players.forEach(p => {
                            playersHtml += '<div style="background: linear-gradient(135deg, ' + p.statusColor + '22 0%, #1a1a1a 100%); padding: 15px; border-left: 4px solid ' + p.statusColor + '; box-shadow: 0 2px 8px rgba(0,0,0,0.3); transition: all 0.3s ease; cursor: default; position: relative; overflow: hidden;">';
                            playersHtml += '<div style="position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%) rotate(-10deg); width: 80%; height: 400%; background-image: url(' + JSON.stringify(data.logoUrl) + '); background-size: contain; background-repeat: no-repeat; background-position: center; opacity: 0.30; filter: grayscale(50%); pointer-events: none; z-index: 1;"></div>';
                            playersHtml += '<div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; position: relative; z-index: 2;">';
                            playersHtml += '<div style="position: relative; width: 64px; height: 64px; display: inline-flex; justify-content: center; align-items: center;">';
                            playersHtml += '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" style="position: absolute; top: 0; left: 0; width: 100%; height: 100%;">';
                            playersHtml += '<path d="M 32 12 C 40 8, 60 8, 68 12 L 86 16 A 8 8 0 0 1 92 24 L 92 65 L 78 65 L 78 78 L 78 92 L 22 92 L 22 78 L 22 65 L 8 65 L 8 24 A 8 8 0 0 1 14 16 Z" fill="url(#jerseyGradient-' + (p.number || '0') + ')" stroke="' + p.statusColor + '" stroke-width="3" stroke-linejoin="round"/>';
                            playersHtml += '<path d="M 32 12 C 35 24, 65 24, 68 12" fill="transparent" stroke="' + p.statusColor + '" stroke-width="3"/>';
                            playersHtml += '<path d="M 42 21 L 50 28 L 58 21" fill="transparent" stroke="' + p.statusColor + '" stroke-width="3"/>';
                            playersHtml += '<defs><linearGradient id="jerseyGradient-' + (p.number || '0') + '" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" style="stop-color:#333;stop-opacity:1"/><stop offset="100%" style="stop-color:#222;stop-opacity:1"/></linearGradient></defs>';
                            playersHtml += '</svg>';
                            playersHtml += '<span style="position: relative; z-index: 2; margin-top: 5px; font-size: 1.3rem; font-weight: bold; font-family: sans-serif; color: #fff; letter-spacing: 0; user-select: none;">' + (p.number || '-') + '</span>';
                            playersHtml += '</div>';
                            playersHtml += '<span style="background: ' + p.statusColor + '; color: #000; padding: 4px 10px; font-size: 0.8em; font-weight: bold; display: flex; align-items: center; gap: 4px;">';
                            playersHtml += '<span style="font-size: 1.1em;">' + p.statusIcon + '</span>';
                            playersHtml += '<span>' + p.statusLabel + '</span>';
                            playersHtml += '</span>';
                            playersHtml += '</div>';
                            playersHtml += '<div style="color: #fff; font-weight: bold; font-size: 1.1em; margin-bottom: 5px; position: relative; z-index: 2;">' + p.name + '</div>';
                            if (p.statusDetails) {
                                playersHtml += '<div style="color: #888; font-size: 0.8em; margin-top: 8px; padding-top: 8px; border-top: 1px solid #333; position: relative; z-index: 2;">' + p.statusDetails + '</div>';
                            }
                            playersHtml += '</div>';
                        });
                        playersHtml += '</div></div>';
                    }
                });
                rosterDiv.innerHTML = playersHtml;
            } else {
                rosterDiv.innerHTML = '<div style="text-align: center; color: #888; font-size: 0.9em;">Žádní hráči v soupisce</div>';
            }
        } catch (error) {
            console.error('Chyba při načítání soupisky:', error);
            rosterDiv.innerHTML = '<div style="text-align: center; color: #ff4444; font-size: 0.9em;">Chyba při načítání soupisky</div>';
        }
    } else {
        // Skrýt soupisku, zobrazit přestupy
        rosterDiv.style.display = 'none';
        transfersDiv.style.display = 'grid';
    }
}

async function showAllRosters() {
    const allRostersView = document.getElementById('allRostersView');
    
    if (allRostersView) {
        allRostersView.innerHTML = '<div style="text-align: center; color: #888; font-size: 0.9em;">Načítám všechny soupisky...</div>';
    }
    
    try {
        // Čtení dat z HTML atributů
        const teamIds = JSON.parse(allRostersView?.dataset.teamIds || '[]');
        const teams = JSON.parse(allRostersView?.dataset.teams || '[]');
        
        let allPlayersHtml = '<div style="display: grid; gap: 15px; margin-top: 15px;">';
        
        for (const teamId of teamIds) {
            const res = await fetch('/api/players/' + teamId);
            const data = await res.json();
            const teamData = teams.find(t => t.id === teamId);
            
            // Generovat stejnou strukturu jako v přestupech
            allPlayersHtml += '<div style="position: relative; background-color: #000; border: 2px solid #ff4500; overflow: hidden; display: flex; flex-direction: column; min-height: 250px; box-shadow: 0 4px 15px rgba(0,0,0,0.8);">';
            allPlayersHtml += '<div style="position: relative; z-index: 1; background: linear-gradient(to bottom, #222, #111); border-bottom: 3px solid #ff4500; display: flex; align-items: center; justify-content: space-between; padding: 10px;">';
            allPlayersHtml += '<div style="display: flex; align-items: center;">';
            allPlayersHtml += '<img src="/logoteamu/' + teamData?.logo + '" alt="' + teamData?.name + '" style="height: 45px; width: 45px; object-fit: contain; margin-right: 12px; filter: drop-shadow(0 0 5px rgba(255,255,255,0.2));">';
            allPlayersHtml += '<strong style="color: white; font-size: 1.3em; text-transform: uppercase; letter-spacing: 1px;">' + teamData?.name + '</strong>';
            allPlayersHtml += '</div></div>';
            allPlayersHtml += '<div id="roster-' + teamId + '" style="background: #1a1a1a; padding: 15px;">';
            
            if (data.players && data.players.length > 0) {
                // Rozdělení hráčů podle pozice
                const positionList = ['Brankář', 'Obránce', 'Útočník', 'Centr', 'Křídlo', 'Jiné'];
                const defaultPos = 'Jiné';
                const positions = {};
                positionList.forEach(pos => { positions[pos] = []; });
                
                data.players.forEach(p => {
                    const pos = p.position || defaultPos;
                    if (positions[pos]) {
                        positions[pos].push(p);
                    } else {
                        positions[defaultPos].push(p);
                    }
                });

                // Seřadit hráče v každé kategorii podle čísla dresu
                positionList.forEach(pos => {
                    positions[pos].sort((a, b) => (a.number || 999) - (b.number || 999));
                });

                positionList.forEach(pos => {
                    const players = positions[pos];
                    if (players.length > 0) {
                        allPlayersHtml += '<div style="margin-bottom: 25px;">';
                        allPlayersHtml += '<h3 style="color: #00d4ff; font-size: 1.2em; margin: 0 0 12px 0; border-bottom: 2px solid #00d4ff; padding-bottom: 8px; display: flex; align-items: center; gap: 10px;">';
                        allPlayersHtml += '<span style="background: linear-gradient(135deg, #00d4ff, #0099cc); color: #000; padding: 4px 12px; font-size: 0.9em; font-weight: bold;">' + players.length + '</span>';
                        allPlayersHtml += pos + '</h3>';
                        allPlayersHtml += '<div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px;">';
                        players.forEach(p => {
                            allPlayersHtml += '<div style="background: linear-gradient(135deg, ' + p.statusColor + '22 0%, #1a1a1a 100%); padding: 15px; border-left: 4px solid ' + p.statusColor + '; box-shadow: 0 2px 8px rgba(0,0,0,0.3); transition: all 0.3s ease; cursor: default; position: relative; overflow: hidden;">';
                            allPlayersHtml += '<div style="position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%) rotate(-10deg); width: 80%; height: 400%; background-image: url(' + JSON.stringify(data.logoUrl) + '); background-size: contain; background-repeat: no-repeat; background-position: center; opacity: 0.30; filter: grayscale(50%); pointer-events: none; z-index: 1;"></div>';
                            allPlayersHtml += '<div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; position: relative; z-index: 2;">';
                            allPlayersHtml += '<div style="position: relative; width: 64px; height: 64px; display: inline-flex; justify-content: center; align-items: center;">';
                            allPlayersHtml += '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" style="position: absolute; top: 0; left: 0; width: 100%; height: 100%;">';
                            allPlayersHtml += '<path d="M 32 12 C 40 8, 60 8, 68 12 L 86 16 A 8 8 0 0 1 92 24 L 92 65 L 78 65 L 78 78 L 78 92 L 22 92 L 22 78 L 22 65 L 8 65 L 8 24 A 8 8 0 0 1 14 16 Z" fill="url(#jerseyGradient-' + (p.number || '0') + ')" stroke="' + p.statusColor + '" stroke-width="3" stroke-linejoin="round"/>';
                            allPlayersHtml += '<path d="M 32 12 C 35 24, 65 24, 68 12" fill="transparent" stroke="' + p.statusColor + '" stroke-width="3"/>';
                            allPlayersHtml += '<path d="M 42 21 L 50 28 L 58 21" fill="transparent" stroke="' + p.statusColor + '" stroke-width="3"/>';
                            allPlayersHtml += '<defs><linearGradient id="jerseyGradient-' + (p.number || '0') + '" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" style="stop-color:#333;stop-opacity:1"/><stop offset="100%" style="stop-color:#222;stop-opacity:1"/></linearGradient></defs>';
                            allPlayersHtml += '</svg>';
                            allPlayersHtml += '<span style="position: relative; z-index: 2; margin-top: 5px; font-size: 1.3rem; font-weight: bold; font-family: sans-serif; color: #fff; letter-spacing: 0; user-select: none;">' + (p.number || '-') + '</span>';
                            allPlayersHtml += '</div>';
                            allPlayersHtml += '<span style="background: ' + p.statusColor + '; color: #000; padding: 4px 10px; font-size: 0.8em; font-weight: bold; display: flex; align-items: center; gap: 4px;">';
                            allPlayersHtml += '<span style="font-size: 1.1em;">' + p.statusIcon + '</span>';
                            allPlayersHtml += '<span>' + p.statusLabel + '</span>';
                            allPlayersHtml += '</span>';
                            allPlayersHtml += '</div>';
                            allPlayersHtml += '<div style="color: #fff; font-weight: bold; font-size: 1.1em; margin-bottom: 5px; position: relative; z-index: 2;">' + p.name + '</div>';
                            if (p.statusDetails) {
                                allPlayersHtml += '<div style="color: #888; font-size: 0.8em; margin-top: 8px; padding-top: 8px; border-top: 1px solid #333; position: relative; z-index: 2;">' + p.statusDetails + '</div>';
                            }
                            allPlayersHtml += '</div>';
                        });
                        allPlayersHtml += '</div></div>';
                    }
                });
            } else {
                allPlayersHtml += '<div style="text-align: center; color: #888; font-size: 0.9em;">Žádní hráči v soupisce</div>';
            }
            
            allPlayersHtml += '</div></div>';
        }
        
        allPlayersHtml += '</div>';
        
        if (allRostersView) {
            allRostersView.innerHTML = allPlayersHtml;
        }
    } catch (error) {
        console.error('Chyba při načítání soupisek:', error);
        if (allRostersView) {
            allRostersView.innerHTML = '<div style="text-align: center; color: #ff4444; font-size: 0.9em;">Chyba při načítání soupisek: ' + error.message + '</div>';
        }
    }
}

// Automatické načítání podle nastavení a stavu přestupů
document.addEventListener('DOMContentLoaded', async () => {
    const allRostersView = document.getElementById('allRostersView');
    const individualTeamsView = document.getElementById('individualTeamsView');
    const toggleViewBtn = document.getElementById('toggleViewBtn');
    const viewTitle = document.getElementById('viewTitle');
    
    // Pokud nejsou přestupy zapnuté, zobrazit soupisky
    if (allRostersView && !individualTeamsView) {
        await showAllRostersModern();
    } 
    // Pokud jsou přestupy zapnuté, respektovat nastavení defaultView
    else if (allRostersView && individualTeamsView && toggleViewBtn) {
        const settingsData = ${JSON.stringify(settingsData)};
        const defaultView = settingsData.defaultView && settingsData.defaultView[selectedLiga] ? settingsData.defaultView[selectedLiga] : 'transfers';
        
        if (defaultView === 'roster') {
            // Nastavíme currentView na transfers, aby toggleView fungoval správně
            currentView = 'transfers';
            // Přepneme na soupisky
            await toggleView();
        } else {
            // Výchozí jsou přestupy, nic neměníme
            currentView = 'transfers';
        }
    }
});
</script>
</main></body>`;
    res.send(html)
    } catch (error) {
        console.error('Chyba v /prestupy route:', error);
        await logUserAction(req.session?.user, "PRESTUPY_ERROR", `Chyba při načítání přestupů: ${error.message}`, 'prestupy', null, req, 'error', false);
        
        let errorHtml = `
<!DOCTYPE html>
<html lang="cs">
<head>
<link rel="preconnect" href="https://fonts.googleapis.com">
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
            <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
            <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Chyba - Tipovačka</title>
<link rel="stylesheet" href="/css/modern-design.css" />
<link rel="icon" href="/images/logo.png">
</head>
<body class="usersite">
${await renderUserHeader({
    username: req.session?.user,
    selectedLiga: '',
    uniqueLeagues: [],
    activeTab: 'prestupy',
    csrfToken: req.session?.csrfToken || '',
    timeWidgetHtml: await generateTimeWidget()
})}
<main class="layout-single-column">
<div class="dashboard-section" style="text-align: center; padding: 40px; border-color: rgba(239, 68, 68, 0.4); max-width: 600px; margin: 40px auto;">
<h2 style="color: var(--accent-red); margin-bottom: 12px; display:flex; align-items:center; justify-content:center; gap:8px;">❌ Došlo k chybě</h2>
<p style="color: var(--text-muted); margin-bottom: 20px;">Omlouváme se, ale došlo k chybě při načítání stránky. Chyba byla logována a bude opravena.</p>
<a href="/" class="nav-pill active" style="padding: 10px 20px;">← Zpět na hlavní stránku</a>
</div>
</main>
</body>
</html>`;
        res.status(500).send(errorHtml);
    }
});



router.get('/image-exporter/branding', requireLogin, async (req, res) => {
    try {
        const collection = await Settings.getCollection();
        const settings = await collection.findOne({});
        res.json(settings?.imageBranding || {});
    } catch (error) {
        console.error('Chyba při načítání společného brandingu exportu:', error);
        res.status(500).json({ error: 'Společný branding se nepodařilo načíst.' });
    }
});

router.post('/image-exporter/branding', requireLogin, express.json({ limit: '20mb' }), async (req, res) => {
    if (req.session.role !== 'admin') {
        return res.status(403).json({ error: 'Společný branding může měnit pouze administrátor.' });
    }

    const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
    if (!csrfToken || csrfToken !== req.session.csrfToken) {
        return res.status(403).json({ error: 'Neplatný CSRF token' });
    }

    try {
        const {
            bgColor, textColor, accentColor, watermarkColor,
            watermarkText, bgImage, watermarkLogo
        } = req.body;
        const validColor = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
        const validImage = value => !value || (
            typeof value === 'string' &&
            value.length <= 7 * 1024 * 1024 &&
            /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i.test(value)
        );

        if (![bgColor, textColor, accentColor, watermarkColor].every(validColor)) {
            return res.status(400).json({ error: 'Některá barva brandingu není platná.' });
        }
        if (!validImage(bgImage) || !validImage(watermarkLogo)) {
            return res.status(400).json({ error: 'Obrázek brandingu není platný nebo je příliš velký.' });
        }
        if (typeof watermarkText !== 'string' || watermarkText.length > 80) {
            return res.status(400).json({ error: 'Text watermarku může mít nejvýše 80 znaků.' });
        }

        const imageBranding = {
            bgColor,
            textColor,
            accentColor,
            watermarkColor,
            watermarkText,
            bgImage: bgImage || '',
            watermarkLogo: watermarkLogo || ''
        };
        const collection = await Settings.getCollection();
        const currentSettings = await collection.findOne({});
        if (currentSettings) {
            await collection.updateOne({ _id: currentSettings._id }, { $set: { imageBranding } });
        } else {
            await collection.insertOne({ imageBranding });
        }

        res.json({ success: true });
    } catch (error) {
        console.error('Chyba při ukládání společného brandingu exportu:', error);
        res.status(500).json({ error: 'Společný branding se nepodařilo uložit.' });
    }
});

// POST routa pro generování obrázků
router.post("/image-exporter/generate", requireLogin, express.json({ limit: '50mb' }), async (req, res) => {
    const { createTransferImage, createWinnerImage, createStandingsImage, createStatisticsImage, createPlayoffBracketImage, createBilanceImage } = require("../utils/fileUtils");
    const { createVersusImageForExport } = require("../routes/notificationService.js");
    const { getChosenSeason } = require('../utils/fileUtils');

    const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
    if (!csrfToken || csrfToken !== req.session.csrfToken) {
        return res.status(403).json({ error: 'Neplatný CSRF token' });
    }

    try {
        const { type, homeTeamId, awayTeamId, fromTeamId, toTeamId, winnerTeamId, scoreHome, scoreAway, title, winnerTitle, playerName, playerPhoto, watermark, isPlayoff, seriesHomeWins, seriesAwayWins, customBgColor, customTextColor, customAccentColor, customWatermarkColor, customBgImage, customWatermarkText, customWatermarkLogo, customHomeLogo, customAwayLogo, customFromTeamName, customFromLeague, customToTeamName, customToLeague, customHomeTeamName, customHomeLeague, customAwayTeamName, customAwayLeague, customHomeLogoBase64, customAwayLogoBase64, customFromLogoBase64, customToLogoBase64 } = req.body;

        const validBrandingImage = image => !image || (
            typeof image === 'string' &&
            image.length <= 7 * 1024 * 1024 &&
            /^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+=*$/i.test(image)
        );
        if (!validBrandingImage(customBgImage) || !validBrandingImage(customWatermarkLogo)) {
            return res.status(400).json({ error: 'Obrázek brandingu není platný nebo je příliš velký.' });
        }

        const { Teams } = require('../utils/mongoDataAccess');
        await getChosenSeason();
        const allTeams = await Teams.findAll();
        // EXPORTER: Načítáme VŠECHNY aktivní týmy (nejen podle sezóny) - exportér je odemčený
        const seasonTeams = allTeams.filter(t => t.active);

        // Custom nastavení pro všechny obrázky
        const customSettings = {
            bgColor: customBgColor || '#1a1a1a',
            textColor: customTextColor || '#ffffff',
            accentColor: customAccentColor || '#ff4500',
            watermarkColor: customWatermarkColor || '#888888',
            bgImage: customBgImage || null,
            watermarkText: customWatermarkText || null,
            watermarkLogo: customWatermarkLogo || null,
            withWatermark: watermark !== 'false',
            customHomeLogo: customHomeLogo || null,
            customAwayLogo: customAwayLogo || null
        };

        const outDir = path.join(__dirname, '../public/images/exports');
        if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

        let buffer;
        let filename;
        const timestamp = Date.now();

        switch (type) {
            case 'match': {
                let homeTeam, awayTeam;

                // Použít vlastní týmy pokud jsou zadány
                if (homeTeamId === 'custom' && customHomeTeamName) {
                    homeTeam = { name: customHomeTeamName, liga: customHomeLeague || 'Custom', isCustom: true };
                } else {
                    homeTeam = seasonTeams.find(t => t.id === parseInt(homeTeamId));
                }

                if (awayTeamId === 'custom' && customAwayTeamName) {
                    awayTeam = { name: customAwayTeamName, liga: customAwayLeague || 'Custom', isCustom: true };
                } else {
                    awayTeam = seasonTeams.find(t => t.id === parseInt(awayTeamId));
                }

                if (!homeTeam || !awayTeam) return res.status(400).json({ error: 'Týmy nenalezeny' });

                // Nahrané logo přepíše výchozí logo týmu, pokud je k dispozici.
                if (customHomeLogoBase64) {
                    customSettings.customHomeLogo = customHomeLogoBase64;
                }
                if (customAwayLogoBase64) {
                    customSettings.customAwayLogo = customAwayLogoBase64;
                }

                buffer = await createVersusImageForExport(homeTeam, awayTeam, customSettings);
                const homeId = homeTeam.isCustom ? 'custom' : homeTeam.id;
                const awayId = awayTeam.isCustom ? 'custom' : awayTeam.id;
                filename = `match-${homeId}-vs-${awayId}-${timestamp}.png`;
                break;
            }
            case 'result': {
                const homeTeam = seasonTeams.find(t => t.id === parseInt(homeTeamId));
                const awayTeam = seasonTeams.find(t => t.id === parseInt(awayTeamId));
                if (!homeTeam || !awayTeam) return res.status(400).json({ error: 'Týmy nenalezeny' });

                const seriesData = (isPlayoff && seriesHomeWins !== undefined && seriesAwayWins !== undefined)
                    ? { homeWins: parseInt(seriesHomeWins), awayWins: parseInt(seriesAwayWins) }
                    : null;

                buffer = await createMatchImage(homeTeam, awayTeam, parseInt(scoreHome), parseInt(scoreAway), title || null, watermark !== 'false', seriesData, customSettings);
                filename = `result-${homeTeam.id}-${scoreHome}-${awayTeam.id}-${scoreAway}-${timestamp}.png`;
                break;
            }
            case 'transfer': {
                let fromTeam, toTeam;

                // Použít vlastní týmy pokud jsou zadány
                if (fromTeamId === 'custom' && customFromTeamName) {
                    fromTeam = { name: customFromTeamName, liga: customFromLeague || 'Custom', isCustom: true };
                } else {
                    fromTeam = seasonTeams.find(t => t.id === parseInt(fromTeamId));
                }

                if (toTeamId === 'custom' && customToTeamName) {
                    toTeam = { name: customToTeamName, liga: customToLeague || 'Custom', isCustom: true };
                } else {
                    toTeam = seasonTeams.find(t => t.id === parseInt(toTeamId));
                }

                if (!fromTeam || !toTeam) return res.status(400).json({ error: 'Týmy nenalezeny' });

                let playerPhotoPath = null;
                if (playerPhoto && playerPhoto.startsWith('data:image')) {
                    const base64Data = playerPhoto.replace(/^data:image\/\w+;base64,/, '');
                    const tempDir = path.join(__dirname, '../temp');
                    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
                    playerPhotoPath = path.join(tempDir, `player-${timestamp}.png`);
                    fs.writeFileSync(playerPhotoPath, Buffer.from(base64Data, 'base64'));
                }

                buffer = await createTransferImage(fromTeam, toTeam, playerName || null, watermark !== 'false', playerPhotoPath, customFromLogoBase64 || null, customToLogoBase64 || null, customSettings);

                if (playerPhotoPath && fs.existsSync(playerPhotoPath)) {
                    try { fs.unlinkSync(playerPhotoPath); } catch (e) {} // Ignorujeme chyby při mazání temp souboru
                }
                const playerSuffix = playerName ? `-${playerName.replace(/\s+/g, '-')}` : '';
                const fromId = fromTeam.isCustom ? 'custom' : fromTeam.id;
                const toId = toTeam.isCustom ? 'custom' : toTeam.id;
                filename = `transfer-${fromId}-to-${toId}${playerSuffix}-${timestamp}.png`;
                break;
            }
            case 'winner': {
                const { winnerColor, showTrophy } = req.body;
                const winnerTeam = seasonTeams.find(t => t.id === parseInt(winnerTeamId));
                if (!winnerTeam) return res.status(400).json({ error: 'Tým nenalezen' });

                const titleText = winnerTitle || `VÍTĚZ`;
                const winnerOptions = {
                    accentColor: winnerColor || customSettings.accentColor || '#ff4500',
                    showTrophy: showTrophy === 'true' || showTrophy === true
                };
                buffer = await createWinnerImage(winnerTeam, titleText, watermark !== 'false', winnerOptions, customSettings);
                filename = `winner-${winnerTeam.id}-${timestamp}.png`;
                break;
            }
            case 'standings': {
                const { selectedLiga, selectedSeason: reqSeason, standingsType, standingsTitle, clinchMode } = req.body;
                if (!selectedLiga) return res.status(400).json({ error: 'Chybí vybraná liga' });

                // Použijeme prepareDashboardData pro získání stejných dat jako left panel
                const dashboardData = await prepareDashboardData({
                    user: req.user,
                    query: { liga: selectedLiga, season: reqSeason },
                    session: req.session
                }, false, true);
                
                const {
                    selectedSeason, sortedGroups, leagueObj,
                    playoffData, matches, teams, scores, clinchMode: defaultClinchMode
                } = dashboardData;
                
                const mode = clinchMode || defaultClinchMode || 'cascade';
                const isPlayoff = standingsType === 'playoff';
                
                // Zóny z konfigurace ligy
                const qf = leagueObj?.quarterfinal || 0;
                const pi = leagueObj?.playin || 0;
                const rel = leagueObj?.relegation || 0;

                if (isPlayoff) {
                    // PLAYOFF - vygenerujeme pavouka
                    // Vytvoříme standings data pro playoff
                    const playoffStandings = [];
                    for (const group of sortedGroups) {
                        const teamsInGroup = dashboardData.teamsByGroup[group] || [];
                        if (!teamsInGroup.length) continue;
                        
                        // Seřadíme stejně jako pro základní část
                        teamsInGroup.splice(0, teamsInGroup.length, ...rankTeams(teamsInGroup, {
                            season: selectedSeason,
                            matches,
                            liga: selectedLiga,
                            scores,
                            criteria: getStandingsCriteria(leagueObj, 'group')
                        }));
                        
teamsInGroup.forEach((team, index) => {
                            playoffStandings.push({
                                teamId: team.id,
                                teamName: team.name,
                                position: index + 1,
                                points: team.stats?.[selectedSeason]?.points || 0
                            });
                        });
                    }
                    
                    buffer = await createPlayoffBracketImage({
                        playoffData,
                        matches,
                        teams,
                        leagueObj,
                        selectedSeason,
                        selectedLiga,
                        title: standingsTitle || `Playoff - ${selectedLiga}`,
                        standings: playoffStandings
                    }, watermark !== 'false', customSettings);
                    filename = `playoff-bracket-${selectedLiga}-${timestamp}.png`;
                } else {
                    // ZÁKLADNÍ ČÁST - použijeme stejné výpočty jako left panel
                    // Zavoláme evaluateRegularSeasonTable pro každou skupinu (stejně jako left panel)
                    const { evaluateRegularSeasonTable, calculateClinchStatusesForGroup } = require("../utils/fileUtils");
                    for (const group of sortedGroups) {
                        await evaluateRegularSeasonTable(selectedSeason, selectedLiga, group, true);
                    }
                    
                    const standingsData = [];
                    
                    for (const group of sortedGroups) {
                        // Použijeme teamsByGroup z dashboardData - zajišťuje konzistenci s left panelem
                        const teamsInGroup = dashboardData.teamsByGroup[group] || [];
                        if (!teamsInGroup.length) continue;
                        
                        // Seřadíme týmy podle bodů, tiebreakerů, skóre atd.
                        teamsInGroup.splice(0, teamsInGroup.length, ...rankTeams(teamsInGroup, {
                            season: selectedSeason,
                            matches,
                            liga: selectedLiga,
                            scores,
                            criteria: getStandingsCriteria(leagueObj, 'group')
                        }));
                        
                        const teamsWithClinch = calculateClinchStatusesForGroup(
                            teamsInGroup,
                            leagueObj,
                            selectedSeason,
                            mode,
                            scores,
                            matches,
                            selectedLiga
                        );
                        
                        // Pro každý tým vytvoříme záznam s daty - manuální body už jsou v stats.points
                        teamsWithClinch.forEach((team, index) => {
                            const stats = team.stats?.[selectedSeason] || {};
                            const clinchStatus = team._clinchStatus || {};
                            const zoneProb = dashboardData.zoneProbabilities?.[group]?.[Number(team.id)];
                            
                            standingsData.push({
                                id: team.id,
                                name: team.name + (sortedGroups.length > 1 ? ` (${group})` : ''),
                                points: stats.points || 0, // Body už obsahují manuální body z prepareDashboardData
                                wins: stats.wins || 0,
                                otWins: stats.otWins || 0,
                                otLosses: stats.otLosses || 0,
                                losses: stats.losses || 0,
                                gf: clinchStatus.gf || 0,
                                ga: clinchStatus.ga || 0,
                                group: group,
                                position: index + 1,
                                tiebreaker: stats.tiebreaker || 0, // Tiebreaker je také už v stats
                                // Přidáme jistoty pro createStandingsImage
                                _clinchStatus: clinchStatus,
                                _zoneProb: zoneProb
                            });
                        });
                    }
                    
                    // Seřadíme podle skupin a pozic
                    standingsData.sort((a, b) => {
                        if (a.group !== b.group) return a.group.localeCompare(b.group);
                        return a.position - b.position;
                    });

                    const title = standingsTitle || `Tabulka ${selectedLiga} - Základní část`;
                    const options = {
                        isPlayoff: false,
                        quarterfinal: qf,
                        playin: pi,
                        relegation: rel,
                        clinchMode: mode,
                        multiGroup: sortedGroups.length > 1
                    };
                    buffer = await createStandingsImage(standingsData, title, watermark !== 'false', options, customSettings);
                    filename = `standings-${selectedLiga}-${timestamp}.png`;
                }
                break;
            }
            case 'statistics': {
                const { selectedLiga, selectedSeason: reqSeason, statisticsTitle } = req.body;
                if (!selectedLiga) return res.status(400).json({ error: 'Chybí vybraná liga' });

                // Použijeme prepareDashboardData pro získání stejných dat jako left panel
                const dashboardData = await prepareDashboardData({
                    user: req.user,
                    query: { liga: selectedLiga, season: reqSeason },
                    session: req.session
                }, false, true);
                
                const { userStats } = dashboardData;
                
                // Použijeme přímo userStats z prepareDashboardData - má všechny správné výpočty
                const usersStats = userStats.map(u => ({
                    username: u.username,
                    correct: u.correct || 0,
                    total: u.total || 0,
                    totalRegular: u.totalRegular || 0,
                    totalPlayoff: u.totalPlayoff || 0,
                    tableCorrect: u.tableCorrect || 0,
                    tableDeviation: u.tableDeviation || 0
                })).sort((a, b) => {
                    // Seřazení podle správných tipů, pak trefených pozic, pak odchylky
                    if (b.correct !== a.correct) return b.correct - a.correct;
                    if (b.tableCorrect !== a.tableCorrect) return b.tableCorrect - a.tableCorrect;
                    return a.tableDeviation - b.tableDeviation;
                });

                const title = statisticsTitle || `Statistiky tipujících - ${selectedLiga}`;
                buffer = await createStatisticsImage(usersStats, title, watermark !== 'false', customSettings);
                filename = `statistics-${selectedLiga}-${timestamp}.png`;
                break;
            }
            case 'bilance': {
                const { selectedLiga, selectedSeason: reqSeason, bilanceTitle, bilanceScope, bilanceResultsCount, bilanceStats, bilanceCompare } = req.body;
                if (!selectedLiga) return res.status(400).json({ error: 'Chybí vybraná liga' });

                const [allUsers, allMatches, allTeams] = await Promise.all([
                    Users.findAll(),
                    Matches.findAll(),
                    Teams.findAll()
                ]);

                const username = req.session.user;
                const currentUser = allUsers.find(u => u.username === username);
                const userTips = currentUser?.tips?.[reqSeason]?.[selectedLiga] || [];

                const calculatePoints = (tip, match) => {
                    if (!tip || !match.result || tip.winner !== match.result.winner) return 0;
                    if (!match.isPlayoff) return 1;
                    const bo = match.bo || 1;
                    if (bo === 1) {
                        const tH = tip.scoreHome ?? 0;
                        const tA = tip.scoreAway ?? 0;
                        const diff = Math.abs(tH - (match.result.scoreHome || 0)) + Math.abs(tA - (match.result.scoreAway || 0));
                        if (diff === 0) return 5;
                        if (diff === 1) return 4;
                        if (diff === 2) return 3;
                        return 1;
                    }
                    const realLoserWins = match.result.winner === 'home' ? (match.result.scoreAway || 0) : (match.result.scoreHome || 0);
                    return parseInt(tip.loserWins, 10) === realLoserWins ? 3 : 1;
                };

                const allFinished = allMatches.filter(m =>
                    String(m.season) === String(reqSeason) &&
                    String(m.liga) === String(selectedLiga) &&
                    m.result
                ).sort((a, b) => new Date(b.datetime || b.date) - new Date(a.datetime || a.date));

                // Filtr období
                const scope = bilanceScope || 'all';
                let finishedMatches = allFinished;
                if (scope === 'regular') finishedMatches = allFinished.filter(m => !m.isPlayoff);
                else if (scope === 'playoff') finishedMatches = allFinished.filter(m => m.isPlayoff);
                else if (scope === 'last5') finishedMatches = allFinished.slice(0, 5);
                else if (scope === 'last10') finishedMatches = allFinished.slice(0, 10);

                let totalEarned = 0;
                let correct = 0;
                finishedMatches.forEach(m => {
                    const tip = userTips.find(t => String(t.matchId) === String(m.id));
                    const pts = calculatePoints(tip, m);
                    totalEarned += pts;
                    if (pts > 0) correct++;
                });

                const total = finishedMatches.length;
                const pct = total > 0 ? Math.round((correct / total) * 100) : 0;

                // Průměrná úspěšnost komunity (jen uživatelé, kteří na dané zápasy tipovali)
                let avgPct = null;
                if (bilanceCompare === 'avg' && finishedMatches.length > 0) {
                    const userPcts = allUsers.map(u => {
                        const tips = u.tips?.[reqSeason]?.[selectedLiga] || [];
                        let c = 0, t = 0;
                        finishedMatches.forEach(m => {
                            const tip = tips.find(tp => String(tp.matchId) === String(m.id) && tp.winner);
                            if (!tip) return;
                            t++;
                            if (calculatePoints(tip, m) > 0) c++;
                        });
                        return t > 0 ? (c / t) * 100 : null;
                    }).filter(v => v !== null);
                    if (userPcts.length > 0) {
                        avgPct = Math.round(userPcts.reduce((a, b) => a + b, 0) / userPcts.length);
                    }
                }

                const resultsCount = Math.max(0, Math.min(parseInt(bilanceResultsCount, 10) || 5, 10));
                const recentResults = finishedMatches.slice(0, resultsCount).map(m => {
                    const homeTeam = allTeams.find(t => String(t.id) === String(m.homeTeamId));
                    const awayTeam = allTeams.find(t => String(t.id) === String(m.awayTeamId));
                    const userTip = userTips.find(t => String(t.matchId) === String(m.id));
                    const pts = calculatePoints(userTip, m);
                    return {
                        homeName: homeTeam?.name || 'Domácí',
                        awayName: awayTeam?.name || 'Hosté',
                        score: `${m.result.scoreHome}:${m.result.scoreAway}`,
                        ot: !!m.result.ot,
                        decidedIn: m.result.decidedIn ?? null,
                        overtimeSplitUnavailable: m.result.overtimeSplitUnavailable === true,
                        userPicked: userTip?.winner === 'home' ? homeTeam?.name : (userTip?.winner === 'away' ? awayTeam?.name : null),
                        isCorrect: pts > 0,
                        points: pts
                    };
                });

                const title = bilanceTitle || `Bilance – ${username}`;
                const statsMode = bilanceStats || 'both';
                buffer = await createBilanceImage({
                    username, correct, total, points: totalEarned, pct, avgPct, recentResults,
                    showPoints: statsMode === 'both' || statsMode === 'points',
                    showPct: statsMode === 'both' || statsMode === 'pct',
                    showResults: resultsCount > 0
                }, title, watermark !== 'false', customSettings);
                filename = `bilance-${selectedLiga}-${timestamp}.png`;
                break;
            }

            default:
                return res.status(400).json({ error: 'Neznámý typ obrázku' });
        }

        const outputScale = req.body.outputScale === '2' || req.body.outputScale === 2 ? 2 : 1;
        const outputFormat = ['square', 'portrait', 'story', 'landscape'].includes(req.body.outputFormat)
            ? req.body.outputFormat
            : 'original';
        const safeFilenameBase = String(filename || 'export')
            .replace(/\.png$/i, '')
            .replace(/[^a-zA-Z0-9_-]+/g, '-')
            .replace(/-+/g, '-')
            .replace(/^-|-$/g, '') || 'export';
        filename = safeFilenameBase +
            (outputFormat !== 'original' ? `-${outputFormat}` : '') +
            (outputScale === 2 ? '@2x' : '') + '.png';
        const { loadImage } = require('canvas');
        const generatedImage = await loadImage(buffer);
        const outPath = path.join(outDir, filename);
        if (outputScale === 2 || outputFormat !== 'original') {
            const { createCanvas, loadImage } = require('canvas');
            const sourceImage = await loadImage(buffer);
            const dimensions = {
                square: [1080, 1080],
                portrait: [1080, 1350],
                story: [1080, 1920],
                landscape: [1920, 1080]
            }[outputFormat];
            const outputWidth = dimensions ? dimensions[0] * outputScale : sourceImage.width * outputScale;
            const outputHeight = dimensions ? dimensions[1] * outputScale : sourceImage.height * outputScale;
            const scaledCanvas = createCanvas(outputWidth, outputHeight);
            const scaledContext = scaledCanvas.getContext('2d');
            scaledContext.imageSmoothingEnabled = true;
            scaledContext.imageSmoothingQuality = 'high';
            if (dimensions) {
                const gradient = scaledContext.createLinearGradient(0, 0, 0, scaledCanvas.height);
                gradient.addColorStop(0, customSettings.bgColor);
                gradient.addColorStop(1, '#000000');
                scaledContext.fillStyle = gradient;
                scaledContext.fillRect(0, 0, scaledCanvas.width, scaledCanvas.height);
                let backgroundImage = sourceImage;
                if (customSettings.bgImage) {
                    try {
                        backgroundImage = await loadImage(Buffer.from(customSettings.bgImage.split(',')[1], 'base64'));
                    } catch (error) {
                        console.error('Vlastní pozadí formátu exportu se nepodařilo načíst:', error);
                    }
                }
                const coverScale = Math.max(scaledCanvas.width / backgroundImage.width, scaledCanvas.height / backgroundImage.height);
                const backgroundWidth = backgroundImage.width * coverScale;
                const backgroundHeight = backgroundImage.height * coverScale;
                scaledContext.drawImage(backgroundImage, (scaledCanvas.width - backgroundWidth) / 2, (scaledCanvas.height - backgroundHeight) / 2, backgroundWidth, backgroundHeight);
                scaledContext.fillStyle = 'rgba(0, 0, 0, 0.5)';
                scaledContext.fillRect(0, 0, scaledCanvas.width, scaledCanvas.height);
                const fitScale = Math.min(scaledCanvas.width / sourceImage.width, scaledCanvas.height / sourceImage.height);
                const imageWidth = sourceImage.width * fitScale;
                const imageHeight = sourceImage.height * fitScale;
                scaledContext.drawImage(sourceImage, (scaledCanvas.width - imageWidth) / 2, (scaledCanvas.height - imageHeight) / 2, imageWidth, imageHeight);
            } else {
                scaledContext.drawImage(sourceImage, 0, 0, scaledCanvas.width, scaledCanvas.height);
            }
            buffer = scaledCanvas.toBuffer('image/png');
        }
        fs.writeFileSync(outPath, buffer);

        await logUserAction(req.session.user, "IMAGE_EXPORT", `Generování obrázku typu: ${type}, soubor: ${filename}`, 'image_export', filename, req, 'info', true);

        res.json({
            url: `/images/exports/${filename}`,
            filename,
            width: generatedImage.width,
            height: generatedImage.height,
            sizeBytes: buffer.length
        });

    } catch (err) {
        console.error('Chyba při generování obrázku:', err);
        await logUserAction(req.session.user, "IMAGE_EXPORT", `Neúspěšné generování obrázku typu: ${req.body?.type || 'unknown'} - ${err.message}`, 'image_export', null, req, 'error', false);
        res.status(500).json({ error: 'Chyba při generování obrázku' });
    }
});

router.get("/image-exporter", requireLogin, async (req, res) => {
    const { getMatches, loadTeams, getAllowedLeagues, getLeaguesData } = require('../utils/fileUtils');
    
    // Načteme všechny ligy v sezóně (ne jen veřejné)
    const matches = await getMatches();
    const data = await prepareDashboardData(req, false, true);
    const { username, selectedSeason } = data;
    // EXPORTER: Načítáme VŠECHNY aktivní týmy ze VŠECH lig a sezón (odemčeno od ligy/sezóny)
    const teams = (await loadTeams()).filter(t => t.active);
    const allowedLeagues = await getAllowedLeagues(selectedSeason);
    const allSeasonData = await getLeaguesData();
    const leagues = (allSeasonData[selectedSeason] && allSeasonData[selectedSeason].leagues) ? allSeasonData[selectedSeason].leagues : [];
    const leaguesFromTeams = [...new Set(teams.map(t => t.liga))];
    const leaguesFromMatches = [...new Set(matches.map(m => m.liga))];
    const leaguesFromLeagues = [...new Set(leagues.map(l => l.name))];
    // OPRAVA: Prioritizovat pořadí z definice lig - nejprve definice, pak doplnit z týmů a zápasů
    const uniqueLeagues = [...new Set([...leaguesFromLeagues, ...leaguesFromTeams, ...leaguesFromMatches])];
    
    // Získání všech sezón z týmů pro dropdown v exportéru
    const seasonsFromTeams = [...new Set(teams.map(t => t.season).filter(Boolean))].sort();
    
    // Zjistíme jest je vybraná liga veřejná
    const selectedLiga = escapeHtml(req.query.liga && uniqueLeagues.includes(req.query.liga)
        ? req.query.liga
        : (allowedLeagues.find(l => uniqueLeagues.includes(l)) || uniqueLeagues[0] || "Neurčeno"));
    const navigationLeagues = uniqueLeagues.filter(league => league !== FRIENDLY_LEAGUE_NAME);
    const navigationLiga = navigationLeagues.includes(selectedLiga)
        ? selectedLiga
        : (allowedLeagues.find(league => navigationLeagues.includes(league)) || navigationLeagues[0] || '');
    
    // EXPORTER: Filtrování týmů podle vybrané ligy/sezóny v dropdownu (default: všechny)
    const exporterLiga = escapeHtml(req.query.exporterLiga || "all");
    const exporterSeason = escapeHtml(req.query.exporterSeason || "all");
    
    let teamsList = teams || [];
    if (exporterLiga !== "all") {
        teamsList = teamsList.filter(t => t.liga === exporterLiga || t.liga.toLowerCase() === exporterLiga.toLowerCase());
    }
    if (exporterSeason !== "all") {
        teamsList = teamsList.filter(t => t.season === exporterSeason);
    }
    
    let html = `<!DOCTYPE html>
<html lang="cs">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="preconnect" href="https://fonts.googleapis.com">
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
            <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
            <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
<title>Image Exporter - Tipovačka</title>
<link rel="stylesheet" href="/css/modern-design.css" />
<script src="/js/version-notification.js"></script>
<link rel="icon" href="/images/logo.png">
</head>
<script>
let activeExporterType = 'match';

function showImageType(type) {
    activeExporterType = type;
    document.querySelector('.exporter-config-heading .exporter-reset-btn').hidden = false;
    document.querySelectorAll('.image-type-btn').forEach(btn => {
        const selected = btn.dataset.type === type;
        btn.classList.toggle('active', selected);
        btn.setAttribute('aria-selected', String(selected));
    });
    document.querySelectorAll('.form-section').forEach(section => section.classList.remove('active'));
    document.getElementById(type + '-section')?.classList.add('active');
    document.querySelectorAll('.exporter-tool-btn').forEach(btn => {
        btn.classList.remove('active');
        btn.setAttribute('aria-expanded', 'false');
    });
    document.getElementById('exporter-config-step').textContent = '02';
}

function showExporterTool(type, toggle = false) {
    if (toggle && document.getElementById(type + '-section')?.classList.contains('active')) {
        showImageType(activeExporterType);
        return;
    }
    document.querySelectorAll('.image-type-btn').forEach(btn => {
        btn.classList.remove('active');
        btn.setAttribute('aria-selected', 'false');
    });
    document.querySelectorAll('.form-section').forEach(section => section.classList.remove('active'));
    document.getElementById(type + '-section')?.classList.add('active');
    document.querySelector('.exporter-config-heading .exporter-reset-btn').hidden = true;
    document.querySelectorAll('.exporter-tool-btn').forEach(btn => {
        const selected = btn.dataset.tool === type;
        btn.classList.toggle('active', selected);
        btn.setAttribute('aria-expanded', String(selected));
    });
    document.getElementById('exporter-config-step').textContent = 'N';
}

function resetActiveExporterForm() {
    const activeSection = document.querySelector('.image-type-btn.active')?.dataset.type;
    if (!activeSection) return;
    const form = document.getElementById(activeSection + '-form');
    if (!form) return;
    form.reset();
    localStorage.removeItem('imageExporterDraft-' + activeSection);
    if (activeSection === 'match') {
        ['home', 'away'].forEach(toggleCustomTeam);
        ['home', 'away'].forEach(updateCustomLogoPreview);
        document.getElementById('match-logo-overrides').open = false;
    }
    if (activeSection === 'transfer') ['from', 'to'].forEach(toggleCustomTeam);
    if (activeSection === 'result') document.getElementById('series-row').style.display = 'none';
    if (activeSection === 'standings') document.getElementById('clinch-mode-row').style.display = 'block';
}

function swapTeams(type) {
    const pairs = type === 'match'
        ? [['homeTeamId', 'awayTeamId'], ['customHomeTeamName', 'customAwayTeamName'], ['customHomeLeague', 'customAwayLeague'], ['customHomeLogoBase64', 'customAwayLogoBase64'], ['customHomeLogo', 'customAwayLogo']]
        : [['fromTeamId', 'toTeamId'], ['customFromTeamName', 'customToTeamName'], ['customFromLeague', 'customToLeague'], ['customFromLogoBase64', 'customToLogoBase64']];
    const form = document.getElementById(type + '-form');
    pairs.forEach(([leftName, rightName]) => {
        const left = form.elements.namedItem(leftName);
        const right = form.elements.namedItem(rightName);
        if (!left || !right) return;
        const value = left.value;
        left.value = right.value;
        right.value = value;
    });
    if (type === 'match') {
        ['home', 'away'].forEach(toggleCustomTeam);
        ['home', 'away'].forEach(side => {
            const sideName = side.charAt(0).toUpperCase() + side.slice(1);
            const fileInput = document.getElementById('custom' + sideName + 'LogoInput');
            if (fileInput) fileInput.value = '';
        });
        ['home', 'away'].forEach(renderCustomLogoPreview);
    }
    else ['from', 'to'].forEach(toggleCustomTeam);
    saveExporterDrafts();
}

function validateExporterForm(type) {
    const form = document.getElementById(type + '-form');
    if (!form || !form.reportValidity()) return false;
    const names = type === 'match' ? ['homeTeamId', 'awayTeamId'] :
        type === 'transfer' ? ['fromTeamId', 'toTeamId'] :
        type === 'result' ? ['homeTeamId', 'awayTeamId'] : null;
    if (!names) return true;
    const [left, right] = names.map(name => form.elements.namedItem(name));
    if (left.value && left.value === right.value && left.value !== 'custom') {
        right.setCustomValidity('Vyber dva různé týmy.');
        right.reportValidity();
        right.setCustomValidity('');
        return false;
    }
    return true;
}

function handlePlayerPhoto(input) {
    const file = input.files[0];
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
        alert("Fotka je příliš velká. Maximum je 2MB.");
        input.value = "";
        return;
    }
    const reader = new FileReader();
    reader.onload = function(e) {
        document.getElementById("playerPhotoBase64").value = e.target.result;
    };
    reader.readAsDataURL(file);
}

function handleCustomBg(input) {
    const file = input.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
        alert("Obrázek je příliš velký. Maximum je 5MB.");
        input.value = "";
        return;
    }
    const reader = new FileReader();
    reader.onload = function(e) {
        document.getElementById("customBgBase64").value = e.target.result;
        document.getElementById('use-custom-settings').checked = true;
        const select = document.getElementById('custom-bg-image-select');
        if (select) select.value = '';
        savedExporterBackgroundName = '';
        const preview = document.getElementById('exporter-bg-preview');
        if (preview) preview.replaceChildren();
        saveCustomSettings();
    };
    reader.readAsDataURL(file);
}

function handleWatermarkLogoUpload(input) {
    const file = input.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
        alert('Logo watermarku je příliš velké. Maximum je 5MB.');
        input.value = '';
        return;
    }
    const reader = new FileReader();
    reader.onload = function(event) {
        document.getElementById('customWatermarkLogoBase64').value = event.target.result;
        document.getElementById('use-custom-settings').checked = true;
        const preview = document.getElementById('exporter-watermark-logo-preview');
        preview.replaceChildren();
        const image = document.createElement('img');
        image.src = event.target.result;
        image.alt = 'Náhled loga watermarku';
        preview.appendChild(image);
        saveCustomSettings();
    };
    reader.readAsDataURL(file);
}

function saveCustomSettings() {
    const settings = {
        bgColor: document.querySelector('input[name="customBgColor"]').value,
        textColor: document.querySelector('input[name="customTextColor"]').value,
        accentColor: document.querySelector('input[name="customAccentColor"]').value,
        watermarkColor: document.querySelector('input[name="customWatermarkColor"]').value,
        bgImage: document.getElementById("customBgBase64").value,
        bgImageName: document.getElementById('custom-bg-image-select').value,
        watermarkText: document.querySelector('input[name="customWatermarkText"]').value,
        watermarkLogo: document.getElementById('customWatermarkLogoBase64').value,
        useCustom: document.getElementById("use-custom-settings").checked,
        outputScale: document.getElementById('export-output-scale').value,
        outputFormat: document.getElementById('export-output-format').value
    };
    const status = document.getElementById('exporter-settings-status');
    try {
        localStorage.setItem('imageExporterSettings', JSON.stringify(settings));
        if (status) status.textContent = 'Vzhled je uložený pro další návštěvu.';
    } catch (error) {
        console.error('Vzhled exportu se nepodařilo uložit.', error);
        if (status) status.textContent = 'Vzhled se nepodařilo uložit. Zkontroluj místo v úložišti prohlížeče.';
    }
}

function resetCustomSettings() {
    localStorage.removeItem('imageExporterSettings');
    document.querySelector('input[name="customBgColor"]').value = '#1a1a1a';
    document.querySelector('input[name="customTextColor"]').value = '#ffffff';
    document.querySelector('input[name="customAccentColor"]').value = '#ff4500';
    document.querySelector('input[name="customWatermarkColor"]').value = '#888888';
    document.getElementById("customBgBase64").value = '';
    document.getElementById('customWatermarkLogoBase64').value = '';
    document.getElementById('customWatermarkLogoInput').value = '';
    document.getElementById('exporter-watermark-logo-preview').replaceChildren();
    document.querySelector('input[name="customWatermarkText"]').value = '';
    document.getElementById("use-custom-settings").checked = false;
    document.getElementById("customBgInput").value = '';
    document.getElementById('export-output-scale').value = '1';
    document.getElementById('export-output-format').value = 'original';
    document.getElementById('custom-bg-image-select').value = '';
    savedExporterBackgroundName = '';
    document.getElementById('exporter-bg-preview').replaceChildren();
    document.querySelectorAll('.exporter-preset-btn').forEach(button => button.classList.remove('active'));
    saveCustomSettings();
    const status = document.getElementById('exporter-settings-status');
    if (status) status.textContent = 'Výchozí vzhled je obnovený.';
}

function applyExporterPreset(preset, event) {
    const presets = {
        arena: { bgColor: '#101820', textColor: '#ffffff', accentColor: '#ff6b35', watermarkColor: '#aeb9c4' },
        ice: { bgColor: '#0b2330', textColor: '#e8f8ff', accentColor: '#39b8e6', watermarkColor: '#9ab9c7' },
        night: { bgColor: '#111018', textColor: '#f5f1ff', accentColor: '#9a78ff', watermarkColor: '#aaa4b8' }
    };
    const colors = presets[preset];
    if (!colors) return;

    Object.entries(colors).forEach(([key, value]) => {
        document.querySelector('input[name="custom' + key.charAt(0).toUpperCase() + key.slice(1) + '"]').value = value;
    });
    const winnerColor = document.querySelector('input[name="winnerColor"]');
    if (winnerColor) winnerColor.value = colors.accentColor;
    document.getElementById('use-custom-settings').checked = true;
    document.querySelectorAll('.exporter-preset-btn').forEach(button => button.classList.toggle('active', button === event.currentTarget));
    saveCustomSettings();
}

function updateExportFormatDescription() {
    const format = document.getElementById('export-output-format').value;
    const descriptions = {
        original: 'Zachová se přirozený poměr stran dané grafiky.',
        square: 'Čtvercový výstup 1080 × 1080 px; původní grafika se neořízne.',
        portrait: 'Portrét 1080 × 1350 px; obsah zůstane celý a doplní se pozadí.',
        story: 'Stories 1080 × 1920 px; obsah zůstane celý a doplní se pozadí.',
        landscape: 'Krajina 1920 × 1080 px; obsah zůstane celý a doplní se pozadí.'
    };
    document.getElementById('export-format-description').textContent = descriptions[format] || descriptions.original;
}

async function loadGlobalExporterBranding() {
    try {
        const response = await fetch('/image-exporter/branding');
        if (!response.ok) {
            console.error('Společný branding se nepodařilo načíst.');
            return;
        }
        const settings = await response.json();
        if (!settings || Object.keys(settings).length === 0) return;

        document.querySelector('input[name="customBgColor"]').value = settings.bgColor || '#1a1a1a';
        document.querySelector('input[name="customTextColor"]').value = settings.textColor || '#ffffff';
        document.querySelector('input[name="customAccentColor"]').value = settings.accentColor || '#ff4500';
        document.querySelector('input[name="customWatermarkColor"]').value = settings.watermarkColor || '#888888';
        document.getElementById('customBgBase64').value = settings.bgImage || '';
        document.querySelector('input[name="customWatermarkText"]').value = settings.watermarkText || '';
        document.getElementById('customWatermarkLogoBase64').value = settings.watermarkLogo || '';
        if (settings.watermarkLogo) {
            const image = document.createElement('img');
            image.src = settings.watermarkLogo;
            image.alt = 'Náhled loga watermarku';
            document.getElementById('exporter-watermark-logo-preview').replaceChildren(image);
        }
        document.getElementById('use-custom-settings').checked = true;
        if (settings.bgImage) {
            const image = document.createElement('img');
            image.src = settings.bgImage;
            image.alt = 'Náhled vlastního pozadí';
            document.getElementById('exporter-bg-preview').replaceChildren(image);
        }
        const winnerColor = document.querySelector('input[name="winnerColor"]');
        if (winnerColor) winnerColor.value = settings.accentColor || '#ff4500';
    } catch (error) {
        console.error('Společný branding exportu se nepodařilo načíst.', error);
    }
}

async function saveGlobalExporterBranding() {
    const csrfToken = document.getElementById('globalCsrfToken')?.value || '';
    const settings = {
        bgColor: document.querySelector('input[name="customBgColor"]').value,
        textColor: document.querySelector('input[name="customTextColor"]').value,
        accentColor: document.querySelector('input[name="customAccentColor"]').value,
        watermarkColor: document.querySelector('input[name="customWatermarkColor"]').value,
        watermarkText: document.querySelector('input[name="customWatermarkText"]').value,
        bgImage: document.getElementById('customBgBase64').value,
        watermarkLogo: document.getElementById('customWatermarkLogoBase64').value
    };
    const status = document.getElementById('exporter-settings-status');
    try {
        const response = await fetch('/image-exporter/branding', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
            body: JSON.stringify(settings)
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
            console.error(result.error || 'Společný branding se nepodařilo uložit.');
            status.textContent = result.error || 'Společný branding se nepodařilo uložit.';
            return;
        }
        status.textContent = 'Branding exportů a automatických notifikací je uložený.';
    } catch (error) {
        console.error('Společný branding se nepodařilo uložit.', error);
        status.textContent = error.message || 'Společný branding se nepodařilo uložit.';
    }
}

// Načíst uložená nastavení při načtení stránky
document.addEventListener('DOMContentLoaded', function() {
    const savedSettings = localStorage.getItem('imageExporterSettings');
    let useLocalCustomAppearance = false;
    if (savedSettings) {
        try {
            const settings = JSON.parse(savedSettings);
            useLocalCustomAppearance = settings.useCustom === true;
            document.querySelector('input[name="customBgColor"]').value = settings.bgColor || '#1a1a1a';
            document.querySelector('input[name="customTextColor"]').value = settings.textColor || '#ffffff';
            document.querySelector('input[name="customAccentColor"]').value = settings.accentColor || '#ff4500';
            document.querySelector('input[name="customWatermarkColor"]').value = settings.watermarkColor || '#888888';
            document.getElementById("customBgBase64").value = settings.bgImage || '';
            savedExporterBackgroundName = settings.bgImageName || '';
            document.querySelector('input[name="customWatermarkText"]').value = settings.watermarkText || '';
            document.getElementById('customWatermarkLogoBase64').value = settings.watermarkLogo || '';
            if (settings.watermarkLogo) {
                const image = document.createElement('img');
                image.src = settings.watermarkLogo;
                image.alt = 'Náhled loga watermarku';
                document.getElementById('exporter-watermark-logo-preview').replaceChildren(image);
            }
            document.getElementById("use-custom-settings").checked = settings.useCustom === true;
            document.getElementById('export-output-scale').value = settings.outputScale === '2' ? '2' : '1';
            document.getElementById('export-output-format').value =
                ['square', 'portrait', 'story', 'landscape'].includes(settings.outputFormat) ? settings.outputFormat : 'original';
        } catch (error) {
            console.error('Uložené nastavení exportéru se nepodařilo načíst.', error);
        }
    }
    if (!useLocalCustomAppearance) loadGlobalExporterBranding();
    
    // Načíst custom obrázky
    loadCustomImages();
    restoreExporterDrafts();
    ['home', 'away'].forEach(renderCustomLogoPreview);
    document.getElementById('match-logo-overrides').open = Boolean(
        document.getElementById('custom-home-logo-select').value ||
        document.getElementById('custom-away-logo-select').value
    );
    applyCustomLogoSelection('from');
    applyCustomLogoSelection('to');
    ['home', 'away', 'from', 'to'].forEach(toggleCustomTeam);
    document.getElementById('series-row').style.display =
        document.getElementById('is-playoff').checked ? 'grid' : 'none';
    document.getElementById('clinch-mode-row').style.display =
        document.getElementById('standings-type').value === 'regular' ? 'block' : 'none';
    document.querySelectorAll('.image-type-btn').forEach(button => {
        const form = document.getElementById(button.dataset.type + '-form');
        if (!form) return;
        form.addEventListener('input', saveExporterDrafts);
        form.addEventListener('change', saveExporterDrafts);
    });
    document.getElementById('export-output-scale').addEventListener('change', saveCustomSettings);
    document.getElementById('export-output-format').addEventListener('change', () => {
        updateExportFormatDescription();
        saveCustomSettings();
    });
    updateExportFormatDescription();
    document.querySelectorAll('#custom-section input, #custom-section select').forEach(input => {
        const updateSettings = () => {
            if (input.id !== 'use-custom-settings' && input.type !== 'file') {
                document.getElementById('use-custom-settings').checked = true;
            }
            saveCustomSettings();
        };
        input.addEventListener('input', updateSettings);
        input.addEventListener('change', updateSettings);
    });
});

// Custom obrázky - proměnná pro uložený obrázek
let uploadedCustomImageBase64 = null;
let savedExporterBackgroundName = '';

function handleCustomImageUpload(input) {
    const file = input.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
        alert("Obrázek je příliš velký. Maximum je 5MB.");
        input.value = "";
        return;
    }
    const reader = new FileReader();
    reader.onload = function(e) {
        uploadedCustomImageBase64 = e.target.result;
    };
    reader.readAsDataURL(file);
}

function uploadCustomImage() {
    const name = document.getElementById('customImageName').value.trim();
    if (!name) {
        alert('Zadej název obrázku');
        return;
    }
    if (!uploadedCustomImageBase64) {
        alert('Nejprve vyber obrázek');
        return;
    }
    
    // Načíst existující obrázky
    let customImages = JSON.parse(localStorage.getItem('customExporterImages') || '{}');
    
    // Přidat nový obrázek
    customImages[name] = {
        data: uploadedCustomImageBase64,
        uploadedAt: new Date().toISOString()
    };
    
    // Uložit
    localStorage.setItem('customExporterImages', JSON.stringify(customImages));
    
    // Reset
    document.getElementById('customImageInput').value = '';
    document.getElementById('customImageName').value = '';
    uploadedCustomImageBase64 = null;
    
    // Znovu načíst
    loadCustomImages();
    
    alert('Obrázek nahrán!');
}

function loadCustomImages() {
    let customImages;
    const grid = document.getElementById('custom-images-grid');
    try {
        customImages = JSON.parse(localStorage.getItem('customExporterImages') || '{}');
    } catch (error) {
        console.error('Uložené vlastní obrázky mají neplatný formát.', error);
        customImages = {};
    }

    if (!customImages || typeof customImages !== 'object' || Array.isArray(customImages)) {
        customImages = {};
    }

    const validImages = Object.fromEntries(Object.entries(customImages).filter(([, image]) =>
        image && typeof image.data === 'string' && image.data.startsWith('data:image/')
    ));

    updateCustomLogoSelects(Object.keys(validImages));
    if (Object.keys(validImages).length === 0) {
        grid.innerHTML = '<p style="color: #888; grid-column: 1/-1;">Žádné uložené obrázky</p>';
        return;
    }
    
    grid.innerHTML = Object.entries(validImages).map(([, imgData]) => {
        return '<div style="background: #222; padding: 10px; border: 1px solid #444;">' +
        '<img src="' + imgData.data + '" alt="" style="width: 100%; height: 100px; object-fit: contain; margin-bottom: 8px;">' +
        '<div style="font-size: 0.85em; color: #aaa; word-break: break-all; margin-bottom: 8px;"></div>' +
        '<div style="display: flex; gap: 5px;">' +
            '<button type="button" style="flex: 1; padding: 5px; background: #00d4ff; color: #000; border: none; cursor: pointer; font-size: 0.8em;">Jako pozadí</button>' +
            '<button type="button" style="flex: 1; padding: 5px; background: #ff4444; color: white; border: none; cursor: pointer; font-size: 0.8em;">Smazat</button>' +
        '</div>' +
        '</div>';
    }).join('');

    Array.from(grid.children).forEach((card, index) => {
        const name = Object.keys(validImages)[index];
        card.querySelector('div').textContent = name;
        card.querySelectorAll('button')[0].addEventListener('click', () => useCustomImage(name));
        card.querySelectorAll('button')[1].addEventListener('click', () => deleteCustomImage(name));
    });
}

function updateCustomLogoSelects(imageNames) {
    const selects = [
        [document.getElementById('custom-home-logo-select'), 'Použít výchozí logo týmu'],
        [document.getElementById('custom-away-logo-select'), 'Použít výchozí logo týmu'],
        [document.getElementById('transfer-from-logo-select'), 'Použít logo z nahraného souboru'],
        [document.getElementById('transfer-to-logo-select'), 'Použít logo z nahraného souboru'],
        [document.getElementById('custom-bg-image-select'), 'Použít barevné pozadí']
    ];

    selects.filter(([select]) => select).forEach(([select, placeholder]) => {
        const previousValue = select.value;
        const emptyLabel = imageNames.length === 0 &&
            (select.id === 'custom-home-logo-select' || select.id === 'custom-away-logo-select')
            ? 'Výchozí logo (nebo nahraj vlastní níže)'
            : placeholder;
        select.replaceChildren(new Option(emptyLabel, ''));
        imageNames.forEach(name => select.add(new Option(name, name)));
        if (imageNames.includes(previousValue)) select.value = previousValue;
        else if (previousValue) {
            if (select.id === 'custom-bg-image-select') {
                document.getElementById('customBgBase64').value = '';
                savedExporterBackgroundName = '';
            }
            if (select.id === 'transfer-from-logo-select') document.getElementById('customFromLogoBase64').value = '';
            if (select.id === 'transfer-to-logo-select') document.getElementById('customToLogoBase64').value = '';
        }
    });
    const backgroundSelect = document.getElementById('custom-bg-image-select');
    if (backgroundSelect && imageNames.includes(savedExporterBackgroundName)) {
        backgroundSelect.value = savedExporterBackgroundName;
    } else if (savedExporterBackgroundName) {
        savedExporterBackgroundName = '';
    }
    renderCustomLogoPreview('home');
    renderCustomLogoPreview('away');
    applyCustomLogoSelection('from');
    applyCustomLogoSelection('to');
    applyCustomBackgroundSelection();
}

function applyCustomLogoSelection(side, clearWhenEmpty = false) {
    const select = document.getElementById('transfer-' + side + '-logo-select');
    const hidden = document.getElementById('custom' + side.charAt(0).toUpperCase() + side.slice(1) + 'LogoBase64');
    if (!select || !hidden) return;
    const imageName = select.value;
    if (!imageName) {
        const fileInput = document.getElementById('custom' + side.charAt(0).toUpperCase() + side.slice(1) + 'LogoInput');
        if (clearWhenEmpty && !fileInput?.files.length) hidden.value = '';
        return;
    }
    try {
        const images = JSON.parse(localStorage.getItem('customExporterImages') || '{}');
        hidden.value = images[imageName]?.data || '';
    } catch (error) {
        console.error('Vlastní logo týmu se nepodařilo načíst.', error);
        hidden.value = '';
    }
}

function applyCustomBackgroundSelection(clearWhenEmpty = false) {
    const select = document.getElementById('custom-bg-image-select');
    const preview = document.getElementById('exporter-bg-preview');
    if (!select) return;
    const imageName = select.value;
    if (!imageName) {
        savedExporterBackgroundName = '';
        if (clearWhenEmpty) document.getElementById('customBgBase64').value = '';
        if (preview) preview.replaceChildren();
        if (clearWhenEmpty) saveCustomSettings();
        return;
    }
    try {
        const images = JSON.parse(localStorage.getItem('customExporterImages') || '{}');
        const imageData = images[imageName]?.data;
        if (!imageData || !imageData.startsWith('data:image/')) return;
        document.getElementById('customBgBase64').value = imageData;
        savedExporterBackgroundName = imageName;
        if (clearWhenEmpty) document.getElementById('use-custom-settings').checked = true;
        if (preview) {
            preview.replaceChildren();
            const thumbnail = document.createElement('img');
            thumbnail.src = imageData;
            thumbnail.alt = '';
            const label = document.createElement('span');
            label.textContent = imageName;
            preview.append(thumbnail, label);
        }
        if (clearWhenEmpty) saveCustomSettings();
    } catch (error) {
        console.error('Vlastní pozadí se nepodařilo načíst.', error);
    }
}

function updateCustomLogoPreview(side) {
    const select = document.getElementById('custom-' + side + '-logo-select');
    const preview = document.getElementById('custom-' + side + '-logo-preview');
    if (!select || !preview) return;

    const sideName = side.charAt(0).toUpperCase() + side.slice(1);
    const base64Input = document.getElementById('custom' + sideName + 'LogoBase64');
    const fileInput = document.getElementById('custom' + sideName + 'LogoInput');
    if (base64Input) base64Input.value = '';
    if (fileInput) fileInput.value = '';
    renderCustomLogoPreview(side);
}

function renderCustomLogoPreview(side) {
    const select = document.getElementById('custom-' + side + '-logo-select');
    const preview = document.getElementById('custom-' + side + '-logo-preview');
    if (!select || !preview) return;

    const sideName = side.charAt(0).toUpperCase() + side.slice(1);
    const uploadedImage = document.getElementById('custom' + sideName + 'LogoBase64')?.value;
    let image = uploadedImage
        ? { data: uploadedImage }
        : null;
    const selectedName = select.value;
    if (!image && selectedName) {
        try {
            const customImages = JSON.parse(localStorage.getItem('customExporterImages') || '{}');
            image = customImages[selectedName];
        } catch (error) {
            console.error('Náhled vlastního loga se nepodařilo načíst.', error);
        }
    }

    preview.replaceChildren();
    if (!image || typeof image.data !== 'string' || !image.data.startsWith('data:image/')) return;
    const thumbnail = document.createElement('img');
    thumbnail.src = image.data;
    thumbnail.alt = '';
    const label = document.createElement('span');
    label.textContent = uploadedImage
        ? document.getElementById('custom' + sideName + 'LogoInput')?.files[0]?.name || 'Nahrané logo'
        : selectedName;
    preview.append(thumbnail, label);
}

function deleteCustomImage(name) {
    if (!confirm('Opravdu smazat obrázek "' + name + '"?')) return;
    
    let customImages = JSON.parse(localStorage.getItem('customExporterImages') || '{}');
    delete customImages[name];
    localStorage.setItem('customExporterImages', JSON.stringify(customImages));
    
    loadCustomImages();
}

function useCustomImage(name) {
    const select = document.getElementById('custom-bg-image-select');
    if (!select || !Array.from(select.options).some(option => option.value === name)) {
        alert('Nejprve vyber obrázek pozadí v nástroji Vzhled a branding.');
        return;
    }
    showExporterTool('custom');
    select.value = name;
    applyCustomBackgroundSelection(true);
    document.getElementById('custom-section').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function generateImage(type) {
    const btn = document.getElementById('generate-btn-' + type);
    if (!btn) return;
    if (!validateExporterForm(type)) return;
    const errorMessage = document.getElementById('exporter-error');
    errorMessage.hidden = true;
    btn.disabled = true;
    btn.textContent = 'Generuji...';

    try {
        const form = document.getElementById(type + '-form');
        if (!form) {
            console.error('Formulář pro export nebyl nalezen.');
            return;
        }
        const formData = new FormData(form);
        const data = Object.fromEntries(formData);
        data.type = type;
        data.outputScale = document.getElementById('export-output-scale').value;
        data.outputFormat = document.getElementById('export-output-format').value;
        const watermarkInput = form.querySelector('input[name="watermark"]');
        if (watermarkInput) data.watermark = watermarkInput.checked ? 'true' : 'false';

        const useCustom = document.getElementById("use-custom-settings").checked;
        if (useCustom) {
            data.customBgColor = document.querySelector('input[name="customBgColor"]').value;
            data.customTextColor = document.querySelector('input[name="customTextColor"]').value;
            data.customAccentColor = document.querySelector('input[name="customAccentColor"]').value;
            data.customWatermarkColor = document.querySelector('input[name="customWatermarkColor"]').value;
            data.customBgImage = document.getElementById("customBgBase64").value;
            data.customWatermarkText = document.querySelector('input[name="customWatermarkText"]').value;
            data.customWatermarkLogo = document.getElementById('customWatermarkLogoBase64').value;
            if (type === 'winner') data.winnerColor = data.customAccentColor;
        }

        let customImages;
        try {
            customImages = JSON.parse(localStorage.getItem('customExporterImages') || '{}');
        } catch (error) {
            console.error('Uložené vlastní obrázky se nepodařilo načíst.', error);
            customImages = {};
        }
        ['customHomeLogo', 'customAwayLogo'].forEach(field => {
            const imageName = data[field];
            if (!imageName) return;
            const image = customImages[imageName];
            if (!image || typeof image.data !== 'string' || !image.data.startsWith('data:image/')) {
                throw new Error('Vybraný vlastní obrázek "' + imageName + '" už není dostupný. Obnov výběr loga.');
            }
            data[field] = image.data;
        });

        const csrfToken = document.getElementById('globalCsrfToken')?.value || '';
        const res = await fetch('/image-exporter/generate', {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'X-CSRF-Token': csrfToken
            },
            body: JSON.stringify(data)
        });
        
        if (res.ok) {
            const result = await res.json();
            window.lastExportResult = result;
            const preview = document.getElementById('preview-container');
            const img = document.getElementById('preview-img');
            const downloadBtn = document.getElementById('download-btn');
            const typeLabel = document.querySelector('.image-type-btn[data-type="' + type + '"] span:not(.exporter-tab-icon)');

            img.onerror = () => {
                document.getElementById('preview-meta').textContent = 'Náhled se nepodařilo zobrazit.';
            };
            img.src = result.url + '?t=' + Date.now();
            downloadBtn.href = result.url;
            downloadBtn.download = result.filename;
            document.getElementById('open-preview-btn').href = result.url;
            document.getElementById('preview-generated-type').textContent =
                (typeLabel?.textContent || 'Export') + ' · ' + new Date().toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' });
            preview.classList.add('active');
            preview.classList.add('has-image');
            const dimensions = result.width && result.height ? result.width + ' × ' + result.height + ' px' : 'PNG';
            const size = result.sizeBytes ? ' · ' + (result.sizeBytes / 1024 / 1024).toFixed(2) + ' MB' : '';
            document.getElementById('preview-meta').textContent = dimensions + size;
            preview.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } else {
            const response = await res.json().catch(() => ({}));
            console.error(response.error || 'Obrázek se nepodařilo vygenerovat.');
            errorMessage.textContent = response.error || 'Obrázek se nepodařilo vygenerovat.';
            errorMessage.hidden = false;
        }
    } catch (error) {
        console.error('Chyba při generování obrázku:', error);
        errorMessage.textContent = error.message || 'Chyba při generování obrázku.';
        errorMessage.hidden = false;
    } finally {
        btn.disabled = false;
        btn.textContent = 'Vygenerovat obrázek';
    }
}

async function shareExportImage() {
    const result = window.lastExportResult;
    if (!result || !result.url) return;
    const shareBtn = document.getElementById('share-btn');
    try {
        const res = await fetch(result.url);
        if (!res.ok) {
            // Obrázek se nepodařilo načíst – rovnou fallback na download
            const a = document.createElement('a');
            a.href = result.url;
            a.download = result.filename || 'export.png';
            a.click();
            if (shareBtn) {
                shareBtn.textContent = 'Stahování…';
                setTimeout(() => { shareBtn.textContent = 'Sdílet'; }, 2000);
            }
            return;
        }
        const blob = await res.blob();
        const file = new File([blob], result.filename || 'export.png', { type: 'image/png' });

        if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: 'Tipovačka – export' });
            return;
        }

        if (navigator.clipboard && window.ClipboardItem) {
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
            if (shareBtn) {
                shareBtn.textContent = 'Zkopírováno!';
                setTimeout(() => { shareBtn.textContent = 'Sdílet'; }, 2000);
            }
            return;
        }

        const a = document.createElement('a');
        a.href = result.url;
        a.download = result.filename || 'export.png';
        a.click();
    } catch (err) {
        if (err && err.name === 'AbortError') return;
        console.error('Sdílení obrázku selhalo:', err);
        // Fallback: zkus alespoň stáhnout obrázek
        try {
            const a = document.createElement('a');
            a.href = result.url;
            a.download = result.filename || 'export.png';
            a.click();
        } catch (e) { /* ignore */ }
        if (shareBtn) {
            shareBtn.textContent = 'Chyba sdílení';
            setTimeout(() => { shareBtn.textContent = 'Sdílet'; }, 2000);
        }
    }
}

function saveExporterDrafts() {
    document.querySelectorAll('.image-type-btn').forEach(button => {
        const type = button.dataset.type;
        const form = document.getElementById(type + '-form');
        if (!form) return;
        const values = {};
        form.querySelectorAll('input:not([type="file"]):not([type="hidden"]), select, textarea').forEach(field => {
            if (!field.name) return;
            values[field.name] = field.type === 'checkbox' ? field.checked : field.value;
        });
        try {
            localStorage.setItem('imageExporterDraft-' + type, JSON.stringify(values));
        } catch (error) {
            console.warn('Rozpracované nastavení exportu se nepodařilo uložit.', error);
        }
    });
}

function restoreExporterDrafts() {
    document.querySelectorAll('.image-type-btn').forEach(button => {
        const type = button.dataset.type;
        const form = document.getElementById(type + '-form');
        if (!form) return;
        try {
            const values = JSON.parse(localStorage.getItem('imageExporterDraft-' + type) || '{}');
            Object.entries(values).forEach(([name, value]) => {
                const field = form.elements.namedItem(name);
                if (!field || field instanceof RadioNodeList) return;
                if (field.type === 'checkbox') field.checked = Boolean(value);
                else if (Array.from(field.options || []).some(option => option.value === value) || field.tagName !== 'SELECT') {
                    field.value = value;
                }
            });
        } catch (error) {
            console.warn('Rozpracovaný export ' + type + ' se nepodařilo obnovit.', error);
        }
    });
}

function toggleCustomTeam(side) {
    const select = document.getElementById(side + 'TeamSelect');
    const customDiv = document.getElementById('custom' + side.charAt(0).toUpperCase() + side.slice(1) + 'Team');
    if (!select || !customDiv) return;
    
    if (select.value === 'custom') {
        customDiv.style.display = 'flex';
        const nameInput = customDiv.querySelector('input[type="text"]');
        if (nameInput) nameInput.required = true;
    } else {
        customDiv.style.display = 'none';
        const nameInput = customDiv.querySelector('input[type="text"]');
        if (nameInput) nameInput.required = false;
    }
}

function handleCustomLogoUpload(side, input) {
    const file = input.files[0];
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
        alert('Obrázek je příliš velký. Maximum je 5MB.');
        input.value = '';
        return;
    }
    const reader = new FileReader();
    reader.onload = function(e) {
        const sideName = side.charAt(0).toUpperCase() + side.slice(1);
        const base64Input = document.getElementById('custom' + sideName + 'LogoBase64');
        if (!base64Input) return;
        base64Input.value = e.target.result;
        const select = document.getElementById('custom-' + side + '-logo-select');
        if (select) select.value = '';
        renderCustomLogoPreview(side);
    };
    reader.readAsDataURL(file);
}

</script>
${renderNotificationScript(req.session.csrfToken || '')}
<body class="usersite">
${await renderUserHeader({
    username: username,
    selectedLiga: navigationLiga,
    uniqueLeagues: navigationLeagues,
    activeTab: 'exporter',
    csrfToken: req.session.csrfToken || '',
    timeWidgetHtml: await generateTimeWidget()
})}
<main class="main_page image-exporter-layout">`;

html += await generateLeftPanel(data);

html += `<section class="matches-container image-exporter-page">
    <div class="section-header exporter-heading">
        <div class="section-title">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/></svg>
            <span>Exportér obrázků a grafiky<small>Vytvoř si vlastní zápasovou grafiku během pár kliknutí.</small></span>
        </div>
    </div>
    
    <div class="exporter-filter-panel">
        <h4>🔧 Filtr týmů pro exportér</h4>
        <form method="GET" class="exporter-filter-form">
            <div style="flex: 1; min-width: 200px;">
                <label>Liga:</label>
                <select name="exporterLiga" onchange="this.form.submit()">
                    <option value="all" ${exporterLiga === "all" ? "selected" : ""}>Všechny ligy</option>
                    ${uniqueLeagues.map(l => `<option value="${l}" ${exporterLiga === l ? "selected" : ""}>${l}</option>`).join('')}
                </select>
            </div>
            <div style="flex: 1; min-width: 200px;">
                <label>Sezóna:</label>
                <select name="exporterSeason" onchange="this.form.submit()">
                    <option value="all" ${exporterSeason === "all" ? "selected" : ""}>Všechny sezóny</option>
                    ${seasonsFromTeams.map(s => `<option value="${s}" ${exporterSeason === s ? "selected" : ""}>${s}</option>`).join('')}
                </select>
            </div>
            <div class="exporter-team-count">
                ${teamsList.length} týmů k dispozici
            </div>
        </form>
    </div>
    
    <div class="image-exporter-container">
        <div class="exporter-step-heading">
            <span class="exporter-step-number">01</span>
            <div><h3>Vyber typ grafiky</h3><p>Každý typ má vlastní formulář. Textová nastavení se průběžně ukládají v tomto prohlížeči; nahrané soubory je potřeba po návratu vybrat znovu.</p></div>
        </div>
        <div class="image-type-selector" role="tablist" aria-label="Typ exportu">
            <button type="button" role="tab" data-type="match" aria-selected="true" aria-controls="match-section" class="image-type-btn active" onclick="showImageType('match', event)"><span class="exporter-tab-icon">🏒</span><span>Zápas</span><small>Grafika před utkáním</small></button>
            <button type="button" role="tab" data-type="result" aria-selected="false" aria-controls="result-section" class="image-type-btn" onclick="showImageType('result', event)"><span class="exporter-tab-icon">📊</span><span>Výsledek</span><small>Skóre i stav série</small></button>
            <button type="button" role="tab" data-type="transfer" aria-selected="false" aria-controls="transfer-section" class="image-type-btn" onclick="showImageType('transfer', event)"><span class="exporter-tab-icon">🔄</span><span>Přestup</span><small>Hráč mezi kluby</small></button>
            <button type="button" role="tab" data-type="winner" aria-selected="false" aria-controls="winner-section" class="image-type-btn" onclick="showImageType('winner', event)"><span class="exporter-tab-icon">🏆</span><span>Vítěz ligy</span><small>Oslava titulu</small></button>
            <button type="button" role="tab" data-type="standings" aria-selected="false" aria-controls="standings-section" class="image-type-btn" onclick="showImageType('standings', event)"><span class="exporter-tab-icon">📋</span><span>Tabulka</span><small>Základní část / playoff</small></button>
            <button type="button" role="tab" data-type="statistics" aria-selected="false" aria-controls="statistics-section" class="image-type-btn" onclick="showImageType('statistics', event)"><span class="exporter-tab-icon">📈</span><span>Statistiky</span><small>Výkony tipujících</small></button>
            <button type="button" role="tab" data-type="bilance" aria-selected="false" aria-controls="bilance-section" class="image-type-btn" onclick="showImageType('bilance', event)"><span class="exporter-tab-icon">📤</span><span>Bilance</span><small>Tvůj týden do PNG</small></button>
        </div>

        <div class="exporter-workspace">
          <div class="exporter-controls">
        <div class="exporter-step-heading exporter-config-heading">
            <span class="exporter-step-number" id="exporter-config-step">02</span>
            <div><h3>Nastav obsah</h3><p>Vyplň jen potřebné údaje; nepovinná pole můžeš nechat prázdná.</p></div>
            <button type="button" class="exporter-reset-btn" onclick="resetActiveExporterForm()">Vymazat formulář</button>
        </div>
        <div id="match-section" class="form-section active">
            <h3 style="color: #ff4500; margin-top: 0;">Obrázek zápasu (VS)</h3>
            <form id="match-form" onsubmit="event.preventDefault(); generateImage('match');">
                <div class="form-row">
                    <div class="form-group">
                        <label>Domácí tým</label>
                        <select name="homeTeamId" id="homeTeamSelect" required onchange="toggleCustomTeam('home')">
                            <option value="">Vyber tým</option>
                            <option value="custom">Vlastní tým</option>
                            ${teamsList.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => `<option value="${t.id}">${t.name} (${t.liga} - ${t.season})</option>`).join('')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Hostující tým</label>
                        <select name="awayTeamId" id="awayTeamSelect" required onchange="toggleCustomTeam('away')">
                            <option value="">Vyber tým</option>
                            <option value="custom">Vlastní tým</option>
                            ${teamsList.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => `<option value="${t.id}">${t.name} (${t.liga} - ${t.season})</option>`).join('')}
                        </select>
                    </div>
                </div>
                <div class="exporter-swap-row"><button type="button" class="exporter-swap-btn" onclick="swapTeams('match')">⇄ Prohodit domácí a hostující</button></div>
                <div class="form-row" id="customHomeTeam" style="display: none;">
                    <div class="form-group">
                        <label>Vlastní název týmu (domácí)</label>
                        <input type="text" name="customHomeTeamName" placeholder="např. Toronto Maple Leafs">
                    </div>
                    <div class="form-group">
                        <label>Liga (domácí)</label>
                        <input type="text" name="customHomeLeague" placeholder="např. NHL">
                    </div>
                </div>
                <div class="form-row" id="customAwayTeam" style="display: none;">
                    <div class="form-group">
                        <label>Vlastní název týmu (hostující)</label>
                        <input type="text" name="customAwayTeamName" placeholder="např. Edmonton Oilers">
                    </div>
                    <div class="form-group">
                        <label>Liga (hostující)</label>
                        <input type="text" name="customAwayLeague" placeholder="např. NHL">
                    </div>
                </div>
                <details class="exporter-logo-settings" id="match-logo-overrides">
                    <summary>
                        <span>Vlastní loga</span>
                        <small>Nepovinné · výchozí loga týmů se použijí automaticky</small>
                    </summary>
                    <div class="exporter-logo-overrides">
                        <div class="exporter-logo-card">
                            <div class="exporter-logo-card-heading">
                                <strong>Logo domácího týmu</strong>
                            </div>
                            <div class="form-group">
                                <label for="custom-home-logo-select">Logo z Knihovny obrázků</label>
                                <select name="customHomeLogo" id="custom-home-logo-select" onchange="updateCustomLogoPreview('home')">
                                    <option value="">Použít výchozí logo týmu</option>
                                </select>
                            </div>
                            <div class="exporter-logo-upload">
                                <label for="customHomeLogoInput">Nebo nahrát logo z počítače</label>
                                <input type="file" id="customHomeLogoInput" accept="image/*" onchange="handleCustomLogoUpload('home', this)">
                                <input type="hidden" name="customHomeLogoBase64" id="customHomeLogoBase64">
                                <small>Obrázek do 5 MB. Nahrané logo má přednost před výběrem z knihovny.</small>
                            </div>
                            <div id="custom-home-logo-preview" class="exporter-logo-preview" aria-live="polite"></div>
                        </div>
                        <div class="exporter-logo-card">
                            <div class="exporter-logo-card-heading">
                                <strong>Logo hostujícího týmu</strong>
                            </div>
                            <div class="form-group">
                                <label for="custom-away-logo-select">Logo z Knihovny obrázků</label>
                                <select name="customAwayLogo" id="custom-away-logo-select" onchange="updateCustomLogoPreview('away')">
                                    <option value="">Použít výchozí logo týmu</option>
                                </select>
                            </div>
                            <div class="exporter-logo-upload">
                                <label for="customAwayLogoInput">Nebo nahrát logo z počítače</label>
                                <input type="file" id="customAwayLogoInput" accept="image/*" onchange="handleCustomLogoUpload('away', this)">
                                <input type="hidden" name="customAwayLogoBase64" id="customAwayLogoBase64">
                                <small>Obrázek do 5 MB. Nahrané logo má přednost před výběrem z knihovny.</small>
                            </div>
                            <div id="custom-away-logo-preview" class="exporter-logo-preview" aria-live="polite"></div>
                        </div>
                    </div>
                </details>
                <div class="form-group watermark-option">
                    <input type="checkbox" name="watermark" id="match-watermark" checked>
                    <label for="match-watermark" style="margin: 0;">Přidat watermark</label>
                </div>
                <button type="submit" id="generate-btn-match" class="generate-btn">Vygenerovat obrázek</button>
            </form>
        </div>
        
        <div id="result-section" class="form-section">
            <h3 style="color: #ff4500; margin-top: 0;">Obrázek výsledku zápasu</h3>
            <form id="result-form" onsubmit="event.preventDefault(); generateImage('result');">
                <div class="form-row">
                    <div class="form-group">
                        <label>Domácí tým</label>
                        <select name="homeTeamId" required>
                            <option value="">Vyber tým</option>
                            ${teamsList.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => `<option value="${t.id}">${t.name} (${t.liga} - ${t.season})</option>`).join('')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Hostující tým</label>
                        <select name="awayTeamId" required>
                            <option value="">Vyber tým</option>
                            ${teamsList.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => `<option value="${t.id}">${t.name} (${t.liga} - ${t.season})</option>`).join('')}
                        </select>
                    </div>
                </div>
                <div class="form-row">
                    <div class="form-group">
                        <label>Skóre domácí</label>
                        <input type="number" name="scoreHome" min="0" value="0" required>
                    </div>
                    <div class="form-group">
                        <label>Skóre hosté</label>
                        <input type="number" name="scoreAway" min="0" value="0" required>
                    </div>
                </div>
                <div class="form-group">
                    <label>Nadpis (nepovinné)</label>
                    <input type="text" name="title" placeholder="např. Finále série, 3. zápas...">
                </div>
                <div class="form-group watermark-option">
                    <input type="checkbox" name="isPlayoff" id="is-playoff" onchange="document.getElementById('series-row').style.display = this.checked ? 'grid' : 'none'">
                    <label for="is-playoff" style="margin: 0;">Playoff zápas (zobrazit stav série)</label>
                </div>
                <div class="form-row" id="series-row" style="display: none;">
                    <div class="form-group">
                        <label>Výhry domácí v sérii</label>
                        <input type="number" name="seriesHomeWins" min="0" max="4" value="0">
                    </div>
                    <div class="form-group">
                        <label>Výhry hosté v sérii</label>
                        <input type="number" name="seriesAwayWins" min="0" max="4" value="0">
                    </div>
                </div>
                <div class="form-group watermark-option">
                    <input type="checkbox" name="watermark" id="result-watermark" checked>
                    <label for="result-watermark" style="margin: 0;">Přidat watermark</label>
                </div>
                <button type="submit" id="generate-btn-result" class="generate-btn">Vygenerovat obrázek</button>
            </form>
        </div>
        
        <div id="transfer-section" class="form-section">
            <h3 style="color: #ff4500; margin-top: 0;">Obrázek přestupu</h3>
            <form id="transfer-form" onsubmit="event.preventDefault(); generateImage('transfer');">
                <div class="form-row">
                    <div class="form-group">
                        <label>Z týmu</label>
                        <select name="fromTeamId" id="fromTeamSelect" required onchange="toggleCustomTeam('from')">
                            <option value="">Vyber tým</option>
                            <option value="custom">Vlastní tým</option>
                            ${teamsList.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => `<option value="${t.id}">${t.name} (${t.liga} - ${t.season})</option>`).join('')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Do týmu</label>
                        <select name="toTeamId" id="toTeamSelect" required onchange="toggleCustomTeam('to')">
                            <option value="">Vyber tým</option>
                            <option value="custom">Vlastní tým</option>
                            ${teamsList.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => `<option value="${t.id}">${t.name} (${t.liga} - ${t.season})</option>`).join('')}
                        </select>
                    </div>
                </div>
                <div class="exporter-swap-row"><button type="button" class="exporter-swap-btn" onclick="swapTeams('transfer')">⇄ Prohodit původní a nový tým</button></div>
                <div class="form-row" id="customFromTeam" style="display: none;">
                    <div class="form-group">
                        <label>Vlastní název týmu (z)</label>
                        <input type="text" name="customFromTeamName" placeholder="např. Toronto Maple Leafs">
                    </div>
                    <div class="form-group">
                        <label>Liga týmu (z)</label>
                        <input type="text" name="customFromLeague" placeholder="např. NHL">
                    </div>
                </div>
                <div class="form-group" id="customFromLogoUpload" style="display: none;">
                    <label>Vlastní logo týmu (z) (nepovinné)</label>
                    <select name="transferFromLogoSelection" id="transfer-from-logo-select" onchange="applyCustomLogoSelection('from', true)">
                        <option value="">Použít logo z nahraného souboru</option>
                    </select>
                    <input type="file" id="customFromLogoInput" accept="image/*,image/webp" onchange="handleCustomLogoUpload('from', this)">
                    <input type="hidden" name="customFromLogoBase64" id="customFromLogoBase64">
                    <small style="color: #888; display: block; margin-top: 5px;">Vyber uložené logo nebo nahraj soubor (max. 5MB).</small>
                </div>
                <div class="form-row" id="customToTeam" style="display: none;">
                    <div class="form-group">
                        <label>Vlastní název týmu (do)</label>
                        <input type="text" name="customToTeamName" placeholder="např. Edmonton Oilers">
                    </div>
                    <div class="form-group">
                        <label>Liga týmu (do)</label>
                        <input type="text" name="customToLeague" placeholder="např. NHL">
                    </div>
                </div>
                <div class="form-group" id="customToLogoUpload" style="display: none;">
                    <label>Vlastní logo týmu (do) (nepovinné)</label>
                    <select name="transferToLogoSelection" id="transfer-to-logo-select" onchange="applyCustomLogoSelection('to', true)">
                        <option value="">Použít logo z nahraného souboru</option>
                    </select>
                    <input type="file" id="customToLogoInput" accept="image/*,image/webp" onchange="handleCustomLogoUpload('to', this)">
                    <input type="hidden" name="customToLogoBase64" id="customToLogoBase64">
                    <small style="color: #888; display: block; margin-top: 5px;">Vyber uložené logo nebo nahraj soubor (max. 5MB).</small>
                </div>
                <div class="form-group">
                    <label>Jméno hráče (nepovinné)</label>
                    <input type="text" name="playerName" placeholder="např. Jan Novák">
                </div>
                <div class="form-group">
                    <label>Fotka hráče (nepovinné)</label>
                    <input type="file" id="playerPhotoInput" accept="image/*" onchange="handlePlayerPhoto(this)">
                    <input type="hidden" name="playerPhoto" id="playerPhotoBase64">
                    <small style="color: #888; display: block; margin-top: 5px;">Max 2MB, zobrazí se mezi týmy</small>
                </div>
                <div class="form-group watermark-option">
                    <input type="checkbox" name="watermark" id="transfer-watermark" checked>
                    <label for="transfer-watermark" style="margin: 0;">Přidat watermark</label>
                </div>
                <button type="submit" id="generate-btn-transfer" class="generate-btn">Vygenerovat obrázek</button>
            </form>
        </div>
        
        <div id="winner-section" class="form-section">
            <h3 style="color: #ff4500; margin-top: 0;">Obrázek vítěze ligy</h3>
            <form id="winner-form" onsubmit="event.preventDefault(); generateImage('winner');">
                <div class="form-group">
                    <label>Vítězný tým</label>
                    <select name="winnerTeamId" required>
                        <option value="">Vyber tým</option>
                        ${teamsList.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => `<option value="${t.id}">${t.name} (${t.liga} - ${t.season})</option>`).join('')}
                    </select>
                </div>
                <div class="form-group">
                    <label>Text nadpisu</label>
                    <input type="text" name="winnerTitle" value="VÍTĚZ ${selectedLiga}" placeholder="např. VÍTĚZ TELH 2024/25">
                </div>
                <div class="form-row">
                    <div class="form-group">
                        <label>Barva akcentu</label>
                        <input type="color" name="winnerColor" value="#ff4500" style="width: 60px; height: 40px; padding: 0; border: none; cursor: pointer;">
                        <small style="color: #888; display: block; margin-top: 5px;">Výchozí barva odpovídá společnému akcentu.</small>
                    </div>
                    <div class="form-group watermark-option" style="align-items: flex-start; margin-top: 20px;">
                        <input type="checkbox" name="showTrophy" id="show-trophy" checked value="true">
                        <label for="show-trophy" style="margin: 0;">Zobrazit hvězdičku ⭐</label>
                    </div>
                </div>
                <div class="form-group watermark-option">
                    <input type="checkbox" name="watermark" id="winner-watermark" checked>
                    <label for="winner-watermark" style="margin: 0;">Přidat watermark</label>
                </div>
                <button type="submit" id="generate-btn-winner" class="generate-btn">Vygenerovat obrázek</button>
            </form>
        </div>
        
        <div id="standings-section" class="form-section">
            <h3 style="color: #ff4500; margin-top: 0;">Export tabulky</h3>
            <form id="standings-form" onsubmit="event.preventDefault(); generateImage('standings');">
                <div class="form-row">
                    <div class="form-group">
                        <label>Liga</label>
                        <select name="selectedLiga" required>
                            ${uniqueLeagues.map(l => `<option value="${l}" ${l === selectedLiga ? 'selected' : ''}>${l}</option>`).join('')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Sezóna</label>
                        <select name="selectedSeason" required>
                            ${seasonsFromTeams.map(s => `<option value="${s}" ${s === selectedSeason ? 'selected' : ''}>${s}</option>`).join('')}
                        </select>
                    </div>
                </div>
                <div class="form-group">
                    <label>Typ tabulky</label>
                    <select name="standingsType" id="standings-type" onchange="document.getElementById('clinch-mode-row').style.display = this.value === 'regular' ? 'block' : 'none'">
                        <option value="regular">Základní část</option>
                        <option value="playoff">Playoff</option>
                    </select>
                </div>
                <div class="form-group" id="clinch-mode-row">
                    <label>Mód zobrazení zóny</label>
                    <select name="clinchMode">
                        <option value="cascade">Kaskádový (výchozí)</option>
                        <option value="strict">Přísný</option>
                    </select>
                    <small style="color: #888; display: block; margin-top: 5px;">Kaskádový = kumulativní zóny, Přísný = striktní dělení</small>
                </div>
                <div class="form-group">
                    <label>Nadpis tabulky</label>
                    <input type="text" name="standingsTitle" placeholder="např. Tabulka TELH 2024/25">
                </div>
                <div class="form-group watermark-option">
                    <input type="checkbox" name="watermark" id="standings-watermark" checked>
                    <label for="standings-watermark" style="margin: 0;">Přidat watermark</label>
                </div>
                <button type="submit" id="generate-btn-standings" class="generate-btn">Vygenerovat obrázek</button>
            </form>
        </div>
        
        <div id="statistics-section" class="form-section">
            <h3 style="color: #ff4500; margin-top: 0;">Export statistik tipujících</h3>
            <form id="statistics-form" onsubmit="event.preventDefault(); generateImage('statistics');">
                <div class="form-row">
                    <div class="form-group">
                        <label>Liga</label>
                        <select name="selectedLiga" required>
                            ${uniqueLeagues.map(l => `<option value="${l}" ${l === selectedLiga ? 'selected' : ''}>${l}</option>`).join('')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Sezóna</label>
                        <select name="selectedSeason" required>
                            ${seasonsFromTeams.map(s => `<option value="${s}" ${s === selectedSeason ? 'selected' : ''}>${s}</option>`).join('')}
                        </select>
                    </div>
                </div>
                <div class="form-group">
                    <label>Nadpis statistik</label>
                    <input type="text" name="statisticsTitle" value="Statistiky tipujících" placeholder="např. Statistiky TELH 2024/25">
                </div>
                <div class="form-group watermark-option">
                    <input type="checkbox" name="watermark" id="statistics-watermark" checked>
                    <label for="statistics-watermark" style="margin: 0;">Přidat watermark</label>
                </div>
                <button type="submit" id="generate-btn-statistics" class="generate-btn">Vygenerovat obrázek</button>
            </form>
        </div>

        <div id="bilance-section" class="form-section">
            <h3 style="color: #ff4500; margin-top: 0;">Export bilance tipování</h3>
            <form id="bilance-form" onsubmit="event.preventDefault(); generateImage('bilance');">
                <div class="form-row">
                    <div class="form-group">
                        <label>Liga</label>
                        <select name="selectedLiga" required>
                            ${uniqueLeagues.map(l => `<option value="${l}" ${l === selectedLiga ? 'selected' : ''}>${l}</option>`).join('')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Sezóna</label>
                        <select name="selectedSeason" required>
                            ${seasonsFromTeams.map(s => `<option value="${s}" ${s === selectedSeason ? 'selected' : ''}>${s}</option>`).join('')}
                        </select>
                    </div>
                </div>
                <div class="form-row">
                    <div class="form-group">
                        <label>Období</label>
                        <select name="bilanceScope">
                            <option value="all">Celá sezóna</option>
                            <option value="regular">Jen základní část</option>
                            <option value="playoff">Jen playoff</option>
                            <option value="last5">Posledních 5 zápasů</option>
                            <option value="last10">Posledních 10 zápasů</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Počet výsledků na obrázku</label>
                        <select name="bilanceResultsCount">
                            <option value="10">10</option>
                            <option value="9">9</option>
                            <option value="8">8</option>
                            <option value="7">7</option>
                            <option value="6">6</option>
                            <option value="5">5</option>
                            <option value="4">4</option>
                            <option value="3">3</option>
                            <option value="2">2</option>
                            <option value="1">1</option>
                            <option value="0">Žádné</option>
                        </select>
                    </div>
                </div>
                <div class="form-row">
                    <div class="form-group">
                        <label>Co zobrazit</label>
                        <select name="bilanceStats">
                            <option value="both">Body i úspěšnost</option>
                            <option value="points">Jen body</option>
                            <option value="pct">Jen úspěšnost</option>
                            <option value="none">Bez čísel</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Porovnání</label>
                        <select name="bilanceCompare">
                            <option value="none">Bez porovnání</option>
                            <option value="avg">Průměr komunity</option>
                        </select>
                    </div>
                </div>
                <div class="form-group">
                    <label>Nadpis obrázku</label>
                    <input type="text" name="bilanceTitle" placeholder="např. Můj tipovací týden">
                </div>
                <div class="form-group watermark-option">
                    <input type="checkbox" name="watermark" id="bilance-watermark" checked>
                    <label for="bilance-watermark" style="margin: 0;">Přidat watermark</label>
                </div>
                <button type="submit" id="generate-btn-bilance" class="generate-btn">Vygenerovat obrázek</button>
            </form>
        </div>

        <div class="exporter-tools">
            <span>Další nástroje</span>
            <button type="button" class="exporter-tool-btn" data-tool="custom" aria-expanded="false" onclick="showExporterTool('custom', true)">🎨 Vzhled a branding</button>
            <button type="button" class="exporter-tool-btn" data-tool="custom-images" aria-expanded="false" onclick="showExporterTool('custom-images', true)">🖼️ Knihovna obrázků</button>
        </div>
        
        <div id="custom-images-section" class="form-section">
            <h3 style="color: #ff4500; margin-top: 0;">Knihovna vlastních obrázků</h3>
            <p style="color: #888; font-size: 0.9em; margin-bottom: 15px;">Obrázky se ukládají pouze v tomto prohlížeči a můžeš je použít jako týmová loga nebo pozadí.</p>
            
            <div class="form-group">
                <label>Nahrát nový obrázek</label>
                <input type="file" id="customImageInput" accept="image/*" onchange="handleCustomImageUpload(this)">
                <input type="text" id="customImageName" placeholder="Název obrázku (např. logo-tymu)" style="margin-top: 10px; width: 100%; padding: 8px; background: #222; color: white; border: 1px solid #444;">
                <button type="button" onclick="uploadCustomImage()" class="generate-btn">Nahrát do knihovny</button>
                <small style="color: #888; display: block; margin-top: 5px;">Max 5MB, uloží se do prohlížeče (localStorage)</small>
            </div>
            
            <div id="custom-images-list" style="margin-top: 20px;">
                <h4 style="color: #00d4ff; margin-bottom: 10px;">Uložené obrázky:</h4>
                <div id="custom-images-grid" style="display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 15px;">
                    <!-- Obrázky se načtou dynamicky -->
                </div>
            </div>
        </div>
        
        <div id="custom-section" class="form-section">
            <h3 style="color: #ff4500; margin-top: 0;">Vzhled a branding</h3>
            <p style="color: #888; font-size: 0.9em; margin-bottom: 15px;">Jednotný vzhled všech šesti grafik. Administrátor může tento branding nastavit také pro automatické obrázky v notifikacích.</p>

            <div class="exporter-presets" aria-label="Předvolby vzhledu">
                <button type="button" class="exporter-preset-btn" onclick="applyExporterPreset('arena', event)"><span>🏟️</span><b>Aréna</b><small>Tmavá / oranžová</small></button>
                <button type="button" class="exporter-preset-btn" onclick="applyExporterPreset('ice', event)"><span>❄️</span><b>Led</b><small>Temná / ledově modrá</small></button>
                <button type="button" class="exporter-preset-btn" onclick="applyExporterPreset('night', event)"><span>🌙</span><b>Noční</b><small>Tmavá / fialová</small></button>
            </div>
            
            <div class="form-row">
                <div class="form-group">
                    <label>Barva pozadí</label>
                    <input type="color" name="customBgColor" value="#1a1a1a" style="width: 60px; height: 40px; padding: 0; border: none; cursor: pointer;">
                    <small style="color: #888; display: block; margin-top: 5px;">Výchozí: #1a1a1a (tmavě šedá)</small>
                </div>
                <div class="form-group">
                    <label>Barva textu</label>
                    <input type="color" name="customTextColor" value="#ffffff" style="width: 60px; height: 40px; padding: 0; border: none; cursor: pointer;">
                    <small style="color: #888; display: block; margin-top: 5px;">Výchozí: #ffffff (bílá)</small>
                </div>
            </div>
            
            <div class="form-row">
                <div class="form-group">
                    <label>Barva akcentu (nadpisy, zvýraznění)</label>
                    <input type="color" name="customAccentColor" value="#ff4500" style="width: 60px; height: 40px; padding: 0; border: none; cursor: pointer;">
                    <small style="color: #888; display: block; margin-top: 5px;">Výchozí: #ff4500 (oranžová)</small>
                </div>
                <div class="form-group">
                    <label>Barva watermarku</label>
                    <input type="color" name="customWatermarkColor" value="#888888" style="width: 60px; height: 40px; padding: 0; border: none; cursor: pointer;">
                    <small style="color: #888; display: block; margin-top: 5px;">Výchozí: #888888 (šedá)</small>
                </div>
            </div>
            
            <div class="form-group">
                <label>Custom pozadí (nepovinné)</label>
                <select id="custom-bg-image-select" onchange="applyCustomBackgroundSelection(true)">
                    <option value="">Použít barevné pozadí</option>
                </select>
                <div id="exporter-bg-preview" class="exporter-logo-preview" aria-live="polite"></div>
                <input type="file" id="customBgInput" accept="image/png,image/jpeg,image/webp,image/gif" onchange="handleCustomBg(this)">
                <input type="hidden" name="customBgImage" id="customBgBase64">
                <small style="color: #888; display: block; margin-top: 5px;">Max 5MB. Pozadí se použije u všech exportovaných grafik i obrázků v notifikacích.</small>
            </div>
            
            <div class="form-group">
                <label>Text brandingu / watermarku (nepovinný)</label>
                <input type="text" name="customWatermarkText" placeholder="např. @muj_tipovacka">
                <small style="color: #888; display: block; margin-top: 5px;">Zobrazí se ve všech grafikách, pokud je watermark zapnutý.</small>
            </div>

            <div class="form-group">
                <label>Logo watermarku (nepovinné)</label>
                <input type="file" id="customWatermarkLogoInput" accept="image/png,image/jpeg,image/webp,image/gif" onchange="handleWatermarkLogoUpload(this)">
                <input type="hidden" id="customWatermarkLogoBase64">
                <div id="exporter-watermark-logo-preview" class="exporter-logo-preview" aria-live="polite"></div>
                <small style="color: #888; display: block; margin-top: 5px;">Max 5MB. Nahradí výchozí logo značky ve watermarku.</small>
            </div>
            
            <div class="form-group watermark-option">
                <input type="checkbox" name="useCustomSettings" id="use-custom-settings">
                <label for="use-custom-settings" style="margin: 0;">Používat vlastní barvy při generování</label>
            </div>
            
            <div class="exporter-settings-actions">
                <button type="button" onclick="saveCustomSettings()" class="generate-btn">Uložit jako výchozí vzhled</button>
                ${req.session.role === 'admin' ? '<button type="button" onclick="saveGlobalExporterBranding()" class="generate-btn">Uložit branding pro všechny a notifikace</button>' : ''}
                <button type="button" onclick="resetCustomSettings()" class="exporter-reset-btn">Obnovit výchozí</button>
                <span id="exporter-settings-status" aria-live="polite"></span>
            </div>
        </div>
          </div>

          <aside class="exporter-preview-column" aria-label="Náhled exportu">
            <div class="exporter-step-heading">
                <span class="exporter-step-number">03</span>
                <div><h3>Vygeneruj a stáhni</h3><p>Náhled se vytvoří až po potvrzení formuláře.</p></div>
            </div>
            <div class="exporter-output-settings">
                <label for="export-output-format">Formát a poměr stran</label>
                <select id="export-output-format">
                    <option value="original">Původní poměr stran</option>
                    <option value="square">Čtverec · 1:1</option>
                    <option value="portrait">Portrét · 4:5</option>
                    <option value="story">Stories · 9:16</option>
                    <option value="landscape">Krajina · 16:9</option>
                </select>
                <small id="export-format-description"></small>
                <label for="export-output-scale">Rozlišení</label>
                <select id="export-output-scale">
                    <option value="1">Standardní</option>
                    <option value="2">Vysoké · 2× více pixelů</option>
                </select>
                <small>2× rozměry znamenají 4× tolik pixelů a delší generování.</small>
            </div>
            <div id="preview-container" class="preview-container active">
                <div id="preview-empty-state" class="preview-empty-state">
                    <span>🏒</span>
                    <strong>Grafika se objeví tady</strong>
                    <p>Vyber typ, doplň údaje a stiskni „Vygenerovat obrázek“.</p>
                </div>
                <div class="exporter-preview-result">
                    <div class="exporter-preview-title">
                        <h3>Náhled exportu</h3>
                        <span id="preview-meta" aria-live="polite"></span>
                    </div>
                    <div id="preview-generated-type" class="preview-generated-type"></div>
                    <img id="preview-img" src="" alt="Náhled vygenerovaného obrázku">
                    <div class="exporter-preview-actions">
                        <a id="download-btn" href="" download class="download-btn">Stáhnout PNG</a>
                        <button type="button" id="share-btn" class="exporter-open-btn exporter-share-btn" onclick="shareExportImage()">Sdílet</button>
                        <a id="open-preview-btn" href="" target="_blank" rel="noopener" class="exporter-open-btn">Otevřít samostatně</a>
                    </div>
                </div>
            </div>
            <div id="exporter-error" class="exporter-error" role="alert" hidden></div>
          </aside>
        </div>
    </div>
</section>
</main>
<script>
    document.addEventListener('DOMContentLoaded', () => {
        fetch('/api/version')
            .then(res => res.json())
            .then(data => {
                const versionBadge = document.getElementById('current-version');
                if (versionBadge) {
                    versionBadge.textContent = data.version;
                }
            })
            .catch(err => console.error('Nepodařilo se načíst verzi', err));
    });
</script>
</body>
<script src="/js/version-notification.js"></script>
</html>`;
    res.send(html);
});
// Endpoint pro statistiky
router.get("/statistics", requireLogin, async (req, res) => {
    try {
        const username = req.session.user;
        const [users, matches, teams, tableTips, chosenSeason] = await Promise.all([
            Users.findAll(),
            Matches.findAll(),
            Teams.findAll(),
            TableTips.findAll(),
            ChosenSeason.findAll()
        ]);
        const preferredSeason = typeof req.query.season === 'string' && req.query.season
            ? req.query.season
            : (chosenSeason || '');
        const payload = buildStatisticsBoard({
            users,
            matches,
            teams,
            tableTips,
            viewer: username,
            preferredSeason
        });
        if (payload.audit.mismatches) {
            console.warn('Statistiky: přepočet nesedí u ' + payload.audit.mismatches + ' lig.');
        }
        if (req.query.format === 'json' || req.headers.accept === 'application/json') {
            return res.json(payload);
        }

        const leagueBrandings = await LeagueBrandings.findAll().catch(() => []);
        payload.leagueBrandings = (Array.isArray(leagueBrandings) ? leagueBrandings : [])
            .filter(branding => branding?.league)
            .map(branding => ({
                league: String(branding.league),
                season: String(branding.season || ''),
                logo: getLeagueBrandingImageFilename(branding.logo),
                variables: getLeagueBrandingVariables(branding)
            }));
        const json = JSON.stringify(payload).replace(/</g, '\\u003c');
        const header = await renderUserHeader({
            username,
            selectedLiga: '',
            uniqueLeagues: [],
            activeTab: 'statistics',
            csrfToken: req.session.csrfToken || '',
            timeWidgetHtml: await generateTimeWidget()
        });
        const html = `<!DOCTYPE html>
<html lang="cs">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Statistiky – Tipovačka</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/css/modern-design.css" />
<link rel="icon" href="/images/logo.png">
<script src="/js/version-notification.js"></script>
</head>
<body class="usersite">
${renderNotificationScript(req.session.csrfToken || '')}
${header}
<main class="layout-single-column stb-page">
    <div class="stb-toolbar">
        <div class="stb-tabs" id="stb-tabs"></div>
        <div class="stb-filters" id="stb-filters"></div>
    </div>
    <div id="stb-view"></div>
</main>
<script type="application/json" id="statistics-data">${json}</script>
<script src="/js/statistics-board.js"></script>
</body>
</html>`;
        res.send(html);
    } catch (error) {
        console.error('Chyba při načítání statistik:', error);
        res.status(500).send('Statistiky se teď nechtějí spočítat, server dostal křeč do lýtka.');
    }
});

router.get('/api/zone-probabilities/:jobId', requireLogin, (req, res) => {
    const jobId = req.params.jobId;
    if (typeof jobId !== 'string' || !/^[a-f0-9]{64}$/.test(jobId)) {
        return res.status(400).json({ error: 'Neplatný identifikátor výpočtu.' });
    }

    const job = getZoneProbabilityJob(jobId);
    if (!job) return res.status(404).json({ error: 'Výpočet pravděpodobností už není dostupný.' });
    if (job.status === 'failed') {
        return res.status(500).json({ status: 'failed' });
    }

    res.set('Cache-Control', 'private, no-store');
    res.json(job);
});

router.post('/api/zone-probabilities/:jobId/retry', requireLogin, (req, res) => {
    const jobId = req.params.jobId;
    if (typeof jobId !== 'string' || !/^[a-f0-9]{64}$/.test(jobId)) {
        return res.status(400).json({ error: 'Neplatný identifikátor výpočtu.' });
    }

    const csrfToken = req.headers['x-csrf-token'] || req.body?._csrf;
    if (!csrfToken || csrfToken !== req.session.csrfToken) {
        return res.status(403).json({ error: 'Neplatný CSRF token.' });
    }

    const job = retryZoneProbabilityCalculation(jobId);
    if (!job) return res.status(404).json({ error: 'Výpočet už není dostupný.' });
    if (!job.canRetry && job.status === 'failed') {
        return res.status(409).json({ status: job.status, canRetry: false, error: 'Výpočet opakovaně selhal. Obnov stránku a zkus to znovu.' });
    }

    res.set('Cache-Control', 'private, no-store');
    res.status(202).json({ status: job.status });
});

router.get('/api/stats/teams', requireLogin, async (req, res) => {
    try {
        if (req.query.scope !== undefined && typeof req.query.scope !== 'string') {
            return res.status(400).json({ error: 'Neplatný kontext statistik.' });
        }
        const scope = typeof req.query.scope === 'string' ? req.query.scope : 'all';
        if (!['all', 'home', 'away'].includes(scope)) {
            return res.status(400).json({ error: 'Neplatný kontext statistik.' });
        }

        const context = await getTeamStatisticsContext(req);
        if (context.error) return res.status(400).json({ error: context.error });
        const { season, liga, teams, matches, leagueObj, bonusesBySeason, statusData } = context;
        const summaryTeams = leagueObj?.isMultigroup ? teams : teams.map(team => ({ ...team, group: null }));
        const summaries = buildTeamStatisticsOverview(matches, summaryTeams, {
            season,
            liga,
            scope,
            bonusesByTeam: scope === 'all' ? bonusesBySeason?.[season]?.[liga] || {} : {}
        });
        if (scope === 'all') {
            const positions = buildTeamStandingsPositions(teams, matches, season, liga, leagueObj, bonusesBySeason, statusData);
            summaries.forEach(team => {
                team.position = positions.get(String(team.id)) ?? team.position;
            });
        }
        res.set('Cache-Control', 'private, no-store');
        res.json({ season, liga, scope, teams: summaries });
    } catch (error) {
        console.error('Chyba při načítání přehledu týmových statistik:', error);
        res.status(500).json({ error: 'Přehled týmových statistik se nepodařilo načíst.' });
    }
});

router.get('/api/stats/teams/:teamId', requireLogin, async (req, res) => {
    try {
        const teamId = typeof req.params.teamId === 'string' ? req.params.teamId.trim() : '';
        if (!teamId || teamId.length > 100 || !/^[a-zA-Z0-9_-]+$/.test(teamId)) {
            return res.status(400).json({ error: 'Neplatné ID týmu.' });
        }

        const context = await getTeamStatisticsContext(req);
        if (context.error) return res.status(400).json({ error: context.error });
        const { season, liga, teams, matches, leagueObj, bonusesBySeason, statusData } = context;
        if (!teams.some(team => String(team.id) === teamId)) {
            return res.status(404).json({ error: 'Tým v této lize a sezóně nebyl nalezen.' });
        }

        const [historicalTeams, historicalMatches, teamLinks, teamLinkExclusions, users] = await Promise.all([
            Teams.findAll(),
            Matches.findAll(),
            TeamLinks.findAll(),
            TeamLinkExclusions.findAll(),
            Users.findAll()
        ]);

        const positions = buildTeamStandingsPositions(teams, matches, season, liga, leagueObj, bonusesBySeason, statusData);
        const detail = buildTeamStatisticsDetail(matches, teams, teamId, {
            season,
            liga,
            position: positions.get(teamId) ?? null,
            historicalTeams: Array.isArray(historicalTeams) ? historicalTeams : teams,
            historicalMatches: Array.isArray(historicalMatches) ? historicalMatches : matches,
            teamLinks: Array.isArray(teamLinks) ? teamLinks : [],
            teamLinkExclusions: Array.isArray(teamLinkExclusions) ? teamLinkExclusions : [],
            users: Array.isArray(users) ? users : []
        });
        if (!detail) return res.status(404).json({ error: 'Tým nebyl nalezen.' });

        res.set('Cache-Control', 'private, no-store');
        res.json(detail);
    } catch (error) {
        console.error('Chyba při načítání detailu týmových statistik:', error);
        res.status(500).json({ error: 'Detail týmových statistik se nepodařilo načíst.' });
    }
});

// API endpoint pro získání soupisky týmu (pro uživatele)
router.get('/api/team-statistics', requireLogin, async (req, res) => {
    try {
        const chosenSeason = await ChosenSeason.findAll();
        const season = typeof req.query.season === 'string' ? req.query.season.trim() : chosenSeason;
        const allowedLeagues = await getAllowedLeagues(season);
        const settings = await Settings.findAll();
        const liga = typeof req.query.liga === 'string'
            ? req.query.liga.trim()
            : settings?.defaultLeague?.[season] || allowedLeagues[0] || '';

        if (!season || season.length > 100 || !liga || liga.length > 100 || !allowedLeagues.includes(liga)) {
            return res.status(400).json({ error: 'Vyberte platnou sezónu a ligu.' });
        }

        const [matches, allTeams] = await Promise.all([Matches.findAll(), Teams.findAll()]);
        const teams = allTeams.filter(team => team.active && String(team.season) === season && String(team.liga) === liga);
        const statsByTeamId = calculateTeamMatchStats(matches, teams, { season, liga });

        res.json({
            season,
            liga,
            overtimeSplitUnavailable: Object.values(statsByTeamId).some(stats => stats.overtimeSplitUnavailable),
            teams: teams.map(team => ({
                id: team.id,
                name: team.name,
                logo: team.logo || null,
                ...(statsByTeamId[String(team.id)] || {})
            }))
        });
    } catch (error) {
        console.error('Chyba při načítání statistik týmů:', error);
        res.status(500).json({ error: 'Statistiky týmů se nepodařilo načíst.' });
    }
});

router.get('/api/players/:teamId', requireLogin, async (req, res) => {
    try {
        const teamId = parseInt(req.params.teamId);
        const { getChosenSeason } = require('../utils/fileUtils');
        const { Teams } = require('../utils/mongoDataAccess');
        const chosenSeason = await getChosenSeason();
        
        // Použít sezónu z query param nebo aktuální sezónu
        const requestedSeason = req.query.season || chosenSeason;

        // Načtení hráčů týmu pro zadanou sezónu
        const allPlayers = await Players.findAll();
        const teamPlayers = allPlayers.filter(p =>
            p.teamId === teamId &&
            p.season === requestedSeason
        ).sort((a, b) => (a.number || 999) - (b.number || 999));

        // Načtení týmu pro logo
        const allTeams = await Teams.findAll();
        const team = allTeams.find(t => t.id === teamId);
        const logoUrl = team?.logo ? `/logoteamu/${team.logo}` : '/images/logo.png';

        // Stavy hráčů
        const statusColors = {
            'active': '#28a745',
            'injured': '#ffc107',
            'suspended': '#dc3545',
            'loan': '#fd7e14',
            'retired': '#6c757d'
        };

        const statusLabels = {
            'active': 'Aktivní',
            'injured': 'Zraněný',
            'suspended': 'Suspendován',
            'loan': 'Hostování',
            'retired': 'Konec kariéry'
        };

        const statusIcons = {
            'active': '✓',
            'injured': '🏥',
            'suspended': '⚠',
            'loan': '↔',
            'retired': '○'
        };

        res.json({
            logoUrl,
            players: teamPlayers.map(p => ({
                name: p.name,
                number: p.number,
                position: p.position,
                status: p.status,
                statusDetails: p.statusDetails,
                statusColor: statusColors[p.status] || '#888',
                statusLabel: statusLabels[p.status] || p.status,
                statusIcon: statusIcons[p.status] || '?'
            }))
        });
    } catch (error) {
        console.error('Chyba při načítání soupisky:', error);
        res.status(500).json({ error: 'Chyba serveru' });
    }
});


// =========================================================
// API: UŽIVATELSKÝ PROFIL & H2H DUEL (POPUP MODAL)
// =========================================================
router.get('/api/user-profile-h2h', requireLogin, async (req, res) => {
    try {
        const currentUsername = req.session.user;
        const targetUsername = req.query.targetUser || currentUsername;
        const chosenSeason = await ChosenSeason.findAll();
        const selectedSeason = req.query.season || chosenSeason;
        const allowedLeagues = await getAllowedLeagues(selectedSeason);
        const settingsData = await Settings.findAll();
        const defaultLeagueForSeason = settingsData?.defaultLeague?.[selectedSeason];
        const selectedLiga = req.query.liga || defaultLeagueForSeason || allowedLeagues[0] || '';

        const [allUsers, allMatches, allTeams] = await Promise.all([
            Users.findAll(),
            Matches.findAll(),
            Teams.findAll()
        ]);

        const currentUser = allUsers.find(u => u.username === currentUsername);
        const targetUser = allUsers.find(u => u.username === targetUsername);

        if (!targetUser) {
            return res.status(404).json({ error: 'Uživatel nebyl nalezen.' });
        }

        const isSelf = currentUsername === targetUsername;

        // Odehrané zápasy v této sezóně a lize s výsledkem
        const seasonMatches = allMatches.filter(m =>
            String(m.season) === String(selectedSeason) &&
            String(m.liga) === String(selectedLiga) &&
            m.result
        ).sort((a, b) => new Date(b.datetime || b.date) - new Date(a.datetime || a.date));

        // Výpočet bodů
        const calculatePoints = (tip, match) => {
            if (!tip || !match.result || tip.winner !== match.result.winner) return 0;
            if (!match.isPlayoff) return 1;
            const bo = match.bo || 1;
            if (bo === 1) {
                const tH = tip.scoreHome ?? 0;
                const tA = tip.scoreAway ?? 0;
                const diff = Math.abs(tH - (match.result.scoreHome || 0)) + Math.abs(tA - (match.result.scoreAway || 0));
                if (diff === 0) return 5;
                if (diff === 1) return 4;
                if (diff === 2) return 3;
                return 1;
            } else {
                const realLoserWins = match.result.winner === 'home' ? (match.result.scoreAway || 0) : (match.result.scoreHome || 0);
                return parseInt(tip.loserWins, 10) === realLoserWins ? 3 : 1;
            }
        };

        const targetTips = targetUser.tips?.[selectedSeason]?.[selectedLiga] || [];
        const currentTips = currentUser ? (currentUser.tips?.[selectedSeason]?.[selectedLiga] || []) : [];

        let targetPoints = 0;
        let targetCorrect = 0;

        // Spočítáme unikátní vyhodnocené zápasy, na které si cílový uživatel vsadil
        const tippedMatchIds = new Set(targetTips.map(t => String(t.matchId)));
        const targetTotalTipped = seasonMatches.filter(m => tippedMatchIds.has(String(m.id))).length;

        // Úspěšnost podle týmů
        const teamPerfMap = {};

        seasonMatches.forEach(m => {
            // BEZPEČNÉ POROVNÁNÍ ID (String - String)
            const tTip = targetTips.find(t => String(t.matchId) === String(m.id));
            if (tTip && tTip.winner) {
                const pts = calculatePoints(tTip, m);
                targetPoints += pts;
                if (pts > 0) targetCorrect++;

                const pickedTeamId = tTip.winner === 'home' ? m.homeTeamId : m.awayTeamId;
                if (pickedTeamId) {
                    const key = String(pickedTeamId);
                    if (!teamPerfMap[key]) teamPerfMap[key] = { teamId: pickedTeamId, correct: 0, total: 0, points: 0 };
                    teamPerfMap[key].total++;
                    teamPerfMap[key].points += pts;
                    if (pts > 0) teamPerfMap[key].correct++;
                }
            }
        });

        // Top týmy pro cílového uživatele
        const topTeams = Object.values(teamPerfMap)
            .map(perf => {
                const team = allTeams.find(t => String(t.id) === String(perf.teamId));
                const pct = perf.total > 0 ? Math.round((perf.correct / perf.total) * 100) : 0;
                return {
                    name: team?.name || 'Tým',
                    logo: team?.logo ? `/logoteamu/${team.logo}` : '/images/logo.png',
                    ...perf,
                    pct
                };
            })
            .filter(t => t.total >= 2)
            .sort((a, b) => (b.pct - a.pct) || (b.points - a.points))
            .slice(0, 3);

        // H2H duel s přihlášeným uživatelem
        let h2h = null;
        if (!isSelf && currentUser) {
            let myWins = 0;
            let targetWins = 0;
            let draws = 0;
            let agreedCount = 0;
            let disagreedCount = 0;
            const recentDuels = [];

            seasonMatches.forEach(m => {
                // BEZPEČNÉ POROVNÁNÍ ID
                const myTip = currentTips.find(t => String(t.matchId) === String(m.id));
                const targetTip = targetTips.find(t => String(t.matchId) === String(m.id));

                if (myTip && targetTip && myTip.winner && targetTip.winner) {
                    const myPts = calculatePoints(myTip, m);
                    const targetPts = calculatePoints(targetTip, m);

                    // 1. Shoda / odlišnost v typu tipu (vítěze)
                    if (myTip.winner === targetTip.winner) {
                        agreedCount++;
                    } else {
                        disagreedCount++;
                    }

                    // 2. Porovnání bodů na zápase (H2H výhra / prohra / remíza)
                    if (myPts > targetPts) {
                        myWins++;
                    } else if (targetPts > myPts) {
                        targetWins++;
                    } else {
                        draws++;
                    }

                    // 3. Posledních 5 odlišných soubojů pro detail
                    if (myTip.winner !== targetTip.winner && recentDuels.length < 5) {
                        const homeTeam = allTeams.find(t => String(t.id) === String(m.homeTeamId));
                        const awayTeam = allTeams.find(t => String(t.id) === String(m.awayTeamId));
                        recentDuels.push({
                            matchId: m.id,
                            homeName: homeTeam?.name || 'Domácí',
                            awayName: awayTeam?.name || 'Hosté',
                            score: formatMatchScore(m.result),
                            myPick: myTip.winner === 'home' ? (homeTeam?.name || 'Domácí') : (awayTeam?.name || 'Hosté'),
                            targetPick: targetTip.winner === 'home' ? (homeTeam?.name || 'Domácí') : (awayTeam?.name || 'Hosté'),
                            myPts,
                            targetPts
                        });
                    }
                }
            });

            const totalCompared = agreedCount + disagreedCount;
            const agreementPct = totalCompared > 0 ? Math.round((agreedCount / totalCompared) * 100) : 0;

            h2h = {
                myWins,
                targetWins,
                draws,
                agreedCount,
                disagreedCount,
                agreementPct,
                recentDuels
            };
        }

        // Rank v lize
        const validUsers = allUsers.filter(u => u.username && u.username.toLowerCase() !== 'admin');
        const userScores = validUsers.map(u => {
            const uTips = u.tips?.[selectedSeason]?.[selectedLiga] || [];
            let pts = 0;
            let corr = 0;
            seasonMatches.forEach(m => {
                const tip = uTips.find(t => String(t.matchId) === String(m.id));
                const p = calculatePoints(tip, m);
                pts += p;
                if (p > 0) corr++;
            });
            return { username: u.username, points: pts, correct: corr };
        }).sort((a, b) => (b.correct - a.correct) || (b.points - a.points));

        const targetRank = userScores.findIndex(u => u.username === targetUsername) + 1;

        // Nedávné výsledky cílového uživatele (pro rozšířený profilový modal)
        const recentResults = seasonMatches
            .filter(m => targetTips.some(t => String(t.matchId) === String(m.id) && t.winner))
            .slice(0, 5)
            .map(m => {
                const tTip = targetTips.find(t => String(t.matchId) === String(m.id));
                const homeTeam = allTeams.find(t => String(t.id) === String(m.homeTeamId));
                const awayTeam = allTeams.find(t => String(t.id) === String(m.awayTeamId));
                const pts = calculatePoints(tTip, m);
                const pickedTeamName = tTip?.winner === 'home' ? homeTeam?.name : (tTip?.winner === 'away' ? awayTeam?.name : null);
                return {
                    homeName: homeTeam?.name || 'Domácí',
                    awayName: awayTeam?.name || 'Hosté',
                    homeLogo: homeTeam?.logo ? `/logoteamu/${homeTeam.logo}` : '/images/logo.png',
                    awayLogo: awayTeam?.logo ? `/logoteamu/${awayTeam.logo}` : '/images/logo.png',
                    score: formatMatchScore(m.result),
                    userPicked: pickedTeamName,
                    isCorrect: pts > 0,
                    points: pts
                };
            });

        res.json({
            currentUsername,
            targetUser: {
                username: targetUser.username,
                rank: targetRank || 1,
                points: targetPoints,
                correct: targetCorrect,
                totalTipped: targetTotalTipped,
                pct: targetTotalTipped > 0 ? ((targetCorrect / targetTotalTipped) * 100).toFixed(1) : '0.0'
            },
            isSelf,
            h2h,
            topTeams,
            recentResults
        });
    } catch (err) {
        console.error('Chyba v /api/user-profile-h2h:', err);
        res.status(500).json({ error: 'Chyba serveru při načítání profilu.' });
    }
});

// =========================================================
// API: NEDÁVNÁ AKTIVITA & BODY (POPUP MODAL)
// =========================================================
router.get('/api/recent-activity', requireLogin, async (req, res) => {
    try {
        const username = req.session.user;
        const chosenSeason = await ChosenSeason.findAll();
        const selectedSeason = req.query.season || chosenSeason;
        const allowedLeagues = await getAllowedLeagues(selectedSeason);
        const settingsData = await Settings.findAll();
        const defaultLeagueForSeason = settingsData?.defaultLeague?.[selectedSeason];
        const selectedLiga = req.query.liga || defaultLeagueForSeason || allowedLeagues[0] || '';

        const [allUsers, allMatches, allTeams] = await Promise.all([
            Users.findAll(),
            Matches.findAll(),
            Teams.findAll()
        ]);

        const currentUser = allUsers.find(u => u.username === username);
        const userTips = currentUser?.tips?.[selectedSeason]?.[selectedLiga] || [];

        // Posledních až N dohraných zápasů (limit pro souhrnné statistiky)
        const limit = Math.min(parseInt(req.query.limit, 10) || 8, 100);
        const finishedMatches = allMatches.filter(m =>
            String(m.season) === String(selectedSeason) &&
            String(m.liga) === String(selectedLiga) &&
            m.result
        ).sort((a, b) => new Date(b.datetime || b.date) - new Date(a.datetime || a.date))
        .slice(0, limit);

        const calculatePoints = (tip, match) => {
            if (!tip || !match.result || tip.winner !== match.result.winner) return 0;
            if (!match.isPlayoff) return 1;
            const bo = match.bo || 1;
            if (bo === 1) {
                const tH = tip.scoreHome ?? 0;
                const tA = tip.scoreAway ?? 0;
                const diff = Math.abs(tH - (match.result.scoreHome || 0)) + Math.abs(tA - (match.result.scoreAway || 0));
                if (diff === 0) return 5;
                if (diff === 1) return 4;
                if (diff === 2) return 3;
                return 1;
            } else {
                const realLoserWins = match.result.winner === 'home' ? (match.result.scoreAway || 0) : (match.result.scoreHome || 0);
                return parseInt(tip.loserWins, 10) === realLoserWins ? 3 : 1;
            }
        };

        let totalEarned = 0;
        let totalPossible = finishedMatches.length;

        const results = finishedMatches.map(m => {
            const homeTeam = allTeams.find(t => String(t.id) === String(m.homeTeamId));
            const awayTeam = allTeams.find(t => String(t.id) === String(m.awayTeamId));
            const userTip = userTips.find(t => String(t.matchId) === String(m.id));
            const friendly = isFriendlyMatch(m);
            const pts = friendly
                ? (getFriendlyMatchTipPoints(m, userTip) ?? 0)
                : calculatePoints(userTip, m);
            totalEarned += pts;

            let homeTipsCount = 0;
            let awayTipsCount = 0;
            if (!friendly) {
                allUsers.forEach(u => {
                    const tip = u.tips?.[selectedSeason]?.[selectedLiga]?.find(t => String(t.matchId) === String(m.id));
                    if (tip?.winner === 'home') homeTipsCount++;
                    else if (tip?.winner === 'away') awayTipsCount++;
                });
            }

            const pickedTeamName = userTip?.winner === 'home'
                ? homeTeam?.name
                : (userTip?.winner === 'away' ? awayTeam?.name : null);

            let dateFormatted = m.datetime ? m.datetime.slice(0, 10) : '';

            return {
                matchId: m.id,
                date: dateFormatted,
                homeName: homeTeam?.name || 'Domácí',
                awayName: awayTeam?.name || 'Hosté',
                homeLogo: homeTeam?.logo ? `/logoteamu/${teamLogoSanitize(homeTeam.logo)}` : '/images/logo.png',
                awayLogo: awayTeam?.logo ? `/logoteamu/${teamLogoSanitize(awayTeam.logo)}` : '/images/logo.png',
                score: formatMatchScore(m.result),
                ot: !!m.result.ot,
                decidedIn: m.result.decidedIn ?? null,
                overtimeSplitUnavailable: m.result.overtimeSplitUnavailable === true,
                winner: m.result.winner,
                isFriendly: friendly,
                userPicked: friendly ? null : pickedTeamName,
                isCorrect: pts > 0,
                points: pts,
                community: friendly ? null : { home: homeTipsCount, away: awayTipsCount }
            };
        });

        function teamLogoSanitize(logo) {
            return logo ? encodeURIComponent(logo) : '';
        }

        res.json({
            selectedLiga,
            selectedSeason,
            totalEarned,
            totalPossible,
            results
        });
    } catch (err) {
        console.error('Chyba v /api/recent-activity:', err);
        res.status(500).json({ error: 'Chyba serveru při načítání nedávných výsledků.' });
    }
});


// =========================================================
// FAQ – uživatelská stránka
// =========================================================
router.get('/faq', requireLogin, async (req, res) => {
    try {
        const data = await prepareDashboardData(req, false, true);
        const { username, selectedLiga, uniqueLeagues } = data;

        const items = (await Faq.findAll().catch(() => []) || [])
            .filter(item => item.active !== false)
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

        const faqHtml = items.length
            ? items.map((item, idx) => `
                <details class="faq-item">
                    <summary class="faq-question">
                        <span class="faq-num">${String(idx + 1).padStart(2, '0')}</span>
                        <span class="faq-q-text">${escapeHtmlGlobal(item.question || '')}</span>
                        <span class="faq-chevron"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg></span>
                    </summary>
                    <div class="faq-answer">${item.answer || ''}</div>
                </details>`).join('')
            : '<div class="faq-empty"><p>Žádné otázky zatím nebyly přidány.</p></div>';

        const html = `<!DOCTYPE html>
<html lang="cs">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
<meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
<title>FAQ – Tipovačka</title>
<link rel="stylesheet" href="/css/modern-design.css?v=new-year-theme-20261231" />
<script src="/js/version-notification.js"></script>
<link rel="icon" href="/images/logo.png">
<style>
    .faq-page { margin: 0 50px; padding: 28px 16px 60px; }
    .faq-hero { margin-bottom: 26px; }
    .faq-hero h1 { font-size: 28px; font-weight: 800; color: #fff; margin: 0 0 6px; letter-spacing: -0.5px; }
    .faq-hero h1 span { color: var(--primary, #ff5500); }
    .faq-hero p { color: var(--text-muted, #888); font-size: 14px; margin: 0; }
    .faq-list { display: flex; flex-direction: column; gap: 10px; }
    .faq-item { position: relative; background: var(--bg-surface, #1a1a1a); border: 1px solid var(--border-subtle, #2a2a2a); border-radius: 14px; transition: border-color 0.2s, box-shadow 0.2s; }
    .faq-item:hover { border-color: rgba(255,85,0,0.35); }
    .faq-item[open] { border-color: rgba(255,85,0,0.5); box-shadow: 0 4px 20px rgba(255,85,0,0.08); z-index: 20; }
    .faq-question { padding: 16px 18px; font-size: 15px; font-weight: 700; color: #fff; cursor: pointer; list-style: none; display: flex; align-items: center; gap: 14px; }
    .faq-question::-webkit-details-marker { display: none; }
    .faq-num { font-family: 'JetBrains Mono', monospace; font-size: 11px; font-weight: 700; color: var(--primary, #ff5500); background: rgba(255,85,0,0.12); border-radius: 8px; padding: 3px 8px; flex-shrink: 0; }
    .faq-q-text { flex: 1; }
    .faq-chevron { color: var(--text-muted, #888); transition: transform 0.25s, color 0.25s; flex-shrink: 0; display: flex; }
    .faq-item[open] .faq-chevron { transform: rotate(180deg); color: var(--primary, #ff5500); }
    .faq-answer { position: absolute; top: calc(100% + 6px); left: 0; right: 0; z-index: 30; background: var(--bg-surface, #1a1a1a); border: 1px solid rgba(255,85,0,0.4); border-radius: 14px; box-shadow: 0 12px 32px rgba(0,0,0,0.5); padding: 16px 20px; font-size: 14px; color: var(--text-muted, #aaa); line-height: 1.65; }
    .faq-answer p { margin: 0 0 8px; }
    .faq-answer p:last-child { margin-bottom: 0; }
    .faq-answer ul { margin: 0 0 8px; padding-left: 20px; }
    .faq-answer a { color: var(--primary, #ff5500); }
    .faq-empty { text-align: center; color: var(--text-muted, #888); padding: 50px 0; font-size: 14px; background: var(--bg-surface, #1a1a1a); border: 1px dashed var(--border-subtle, #2a2a2a); border-radius: 14px; }
    @media (max-width: 640px) { .faq-page { padding: 20px 10px 50px; } .faq-answer { padding: 14px 16px; } .faq-hero h1 { font-size: 22px; } }
</style>
</head>
${renderNotificationScript(req.session.csrfToken || '')}
<body class="usersite">
${await renderUserHeader({
    username,
    selectedLiga,
    uniqueLeagues,
    activeTab: 'faq',
    csrfToken: req.session.csrfToken || '',
    timeWidgetHtml: await generateTimeWidget()
})}
<main class="faq-page">
    <div class="faq-hero">
        <h1>Často kladené <span>otázky</span></h1>
        <p>Vše, co potřebuješ vědět o tipování. Nenašel jsi odpověď? Napiš adminovi.</p>
    </div>
    <div class="faq-list">
        ${faqHtml}
    </div>
</main>
</body>
</html>`;
        res.send(html);
    } catch (err) {
        console.error('Chyba v /faq:', err);
        await renderErrorHtml(res, 'Při načítání FAQ se něco pokazilo. Zkus to znovu.', 500);
    }
});

// =========================================================
// KALENDÁŘ – měsíční pohled na zápasy
// =========================================================
router.get('/calendar', requireLogin, async (req, res) => {
    try {
        const data = await prepareDashboardData(req, false, true);
        const { username, selectedSeason, selectedLiga, uniqueLeagues, teams } = data;

        const allMatches = await Matches.findAll().catch(() => []);
        const seasonMatches = (Array.isArray(allMatches) ? allMatches : [])
            .filter(m => String(m.season) === String(selectedSeason))
            .sort((a, b) => String(a.datetime || a.date || '').localeCompare(String(b.datetime || b.date || '')));

        // Měsíc z query (YYYY-MM), default = aktuální měsíc v Praze
        const nowPrague = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Prague' }));
        const monthParam = typeof req.query.month === 'string' && /^\d{4}-\d{2}$/.test(req.query.month) ? req.query.month : null;
        const [year, month] = monthParam ? monthParam.split('-').map(Number) : [nowPrague.getFullYear(), nowPrague.getMonth() + 1];
        const daysInMonth = new Date(year, month, 0).getDate();
        const firstWeekday = (new Date(year, month - 1, 1).getDay() + 6) % 7; // Po=0

        const dayParam = typeof req.query.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.day) ? req.query.day : null;

        // Skupina zápasů podle dne (pražský čas)
        const matchesByDay = {};
        seasonMatches.forEach(m => {
            const dt = toPragueDateTime(m.datetime || m.date);
            if (!dt) return;
            const dayKey = dt.slice(0, 10);
            if (!matchesByDay[dayKey]) matchesByDay[dayKey] = [];
            matchesByDay[dayKey].push(m);
        });

        const monthKey = `${year}-${String(month).padStart(2, '0')}`;
        const todayMonthKey = `${nowPrague.getFullYear()}-${String(nowPrague.getMonth() + 1).padStart(2, '0')}`;
        const todayKey = `${todayMonthKey}-${String(nowPrague.getDate()).padStart(2, '0')}`;

        // Výchozí vybraný den: dnešek s zápasy, jinak první den s zápasy v měsíci, jinak dnešek/1. den
        const monthDayKeys = Object.keys(matchesByDay).filter(k => k.startsWith(monthKey + '-')).sort();
        let selectedDay = dayParam;
        if (!selectedDay) {
            if (monthDayKeys.includes(todayKey)) selectedDay = todayKey;
            else if (monthDayKeys.length) selectedDay = monthDayKeys[0];
            else selectedDay = todayKey.startsWith(monthKey) ? todayKey : `${monthKey}-01`;
        }
        const prevMonthDate = new Date(year, month - 2, 1);
        const nextMonthDate = new Date(year, month, 1);
        const prevMonthKey = `${prevMonthDate.getFullYear()}-${String(prevMonthDate.getMonth() + 1).padStart(2, '0')}`;
        const nextMonthKey = `${nextMonthDate.getFullYear()}-${String(nextMonthDate.getMonth() + 1).padStart(2, '0')}`;
        const monthNames = ['leden', 'únor', 'březen', 'duben', 'květen', 'červen', 'červenec', 'srpen', 'září', 'říjen', 'listopad', 'prosinec'];
        const weekdayNames = ['Po', 'Út', 'St', 'Čt', 'Pá', 'So', 'Ne'];

        const baseQuery = `liga=${encodeURIComponent(selectedLiga)}&season=${encodeURIComponent(selectedSeason)}`;

        // Barvy pro ligy (tečky v buňkách kalendáře)
        const ligaList = [...new Set(seasonMatches.map(m => String(m.liga || '')).filter(Boolean))];
        const LIGA_COLORS = ['#ff5500', '#00d4ff', '#a855f7', '#22c55e', '#eab308', '#ec4899', '#3b82f6', '#f97316'];
        const ligaColor = {};
        ligaList.forEach((l, i) => { ligaColor[l] = LIGA_COLORS[i % LIGA_COLORS.length]; });

        let cells = '';
        for (let i = 0; i < firstWeekday; i++) cells += '<div class="cal-cell cal-empty"></div>';
        for (let d = 1; d <= daysInMonth; d++) {
            const dayKey = `${monthKey}-${String(d).padStart(2, '0')}`;
            const dayMatches = matchesByDay[dayKey] || [];
            const isSelected = dayParam === dayKey;
            const isToday = dayKey === todayKey;
            const dayLigas = [...new Set(dayMatches.map(m => String(m.liga || '')).filter(Boolean))];
            const dotsHtml = dayLigas.length
                ? `<span class="cal-liga-dots">${dayLigas.slice(0, 4).map(l => `<span class="cal-liga-dot" style="background:${ligaColor[l] || '#888'}" title="${escapeHtmlGlobal(l)}"></span>`).join('')}${dayLigas.length > 4 ? `<span class="cal-liga-dot cal-liga-dot--more">+${dayLigas.length - 4}</span>` : ''}</span>`
                : '';
            cells += `
            <a href="/calendar?${baseQuery}&month=${monthKey}&day=${dayKey}" class="cal-cell ${isSelected ? 'cal-selected' : ''} ${isToday ? 'cal-today' : ''} ${dayMatches.length ? 'cal-has-matches' : ''}" title="${dayMatches.length} zápasů">
                <span class="cal-day-num">${d}</span>
                ${dotsHtml}
            </a>`;
        }

        // Detail dne
        let dayDetailHtml = '';
        if (selectedDay && matchesByDay[selectedDay]) {
            const dayMatches = matchesByDay[selectedDay];
            const dayLabel = new Date(selectedDay + 'T12:00:00').toLocaleDateString('cs-CZ', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
            dayDetailHtml = `
            <div class="cal-day-detail">
                <h2>${dayLabel}</h2>
                ${dayMatches.map(m => {
                    const homeTeam = teams.find(t => String(t.id) === String(m.homeTeamId));
                    const awayTeam = teams.find(t => String(t.id) === String(m.awayTeamId));
                    const homeName = homeTeam?.name || '???';
                    const awayName = awayTeam?.name || '???';
                    const time = (toPragueDateTime(m.datetime || m.date) || '').slice(11, 16);
                    const result = formatMatchScore(m.result);
                    const friendly = isFriendlyMatch(m);
                    const typeBadge = friendly ? 'Přátelský' : m.isPlayoff ? `Playoff${m.bo > 1 ? ` BO${m.bo}` : ''}` : 'Základní část';
                    const ligaName = escapeHtmlGlobal(String(m.liga || ''));
                    return `
                    <div class="cal-match-row" onclick="openMatchDetailModal('${escapeHtmlGlobal(String(m.id))}', { liga: '${ligaName}', season: '${escapeHtmlGlobal(String(m.season || selectedSeason))}', showMainLink: true })" role="button" tabindex="0" title="Detail zápasu">
                        <span class="cal-match-time">${time}</span>
                        <span class="cal-match-liga">${ligaName}</span>
                        <span class="cal-match-teams">${escapeHtmlGlobal(homeName)} <span class="cal-vs">vs</span> ${escapeHtmlGlobal(awayName)}</span>
                        ${result ? `<span class="cal-match-score">${result}</span>` : ''}
                        <span class="cal-match-type ${friendly ? 'cal-match-type--friendly' : ''}" ${friendly ? 'title="Přátelské utkání – nezapočítává se do ligové tabulky ani týmových bodů"' : ''}>${typeBadge}</span>
                    </div>`;
                }).join('')}
            </div>`;
        } else if (selectedDay) {
            dayDetailHtml = `<div class="cal-day-detail"><h2>Žádné zápasy</h2></div>`;
        }

        const html = `<!DOCTYPE html>
<html lang="cs">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
<meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
<title>Kalendář – Tipovačka</title>
<link rel="stylesheet" href="/css/modern-design.css?v=new-year-theme-20261231" />
<script src="/js/version-notification.js"></script>
<script src="/js/match-tips.js?v=h2h-winner-20261129"></script>
<link rel="icon" href="/images/logo.png">
<style>
    .calendar-page { max-width: none; width: 100%; padding: 24px 16px 60px; }
    .cal-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 18px; gap: 12px; flex-wrap: wrap; }
    .cal-header h1 { font-size: 22px; font-weight: 800; color: #fff; margin: 0; text-transform: capitalize; }
    .cal-nav { display: flex; gap: 8px; }
    .cal-nav a { padding: 7px 14px; border-radius: 8px; background: var(--bg-surface, #1a1a1a); border: 1px solid var(--border-subtle, #2a2a2a); color: #fff; text-decoration: none; font-size: 13px; font-weight: 600; }
    .cal-nav a:hover { border-color: var(--primary, #ff5500); }
    .cal-grid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 4px; grid-auto-rows: 52px; }
    .cal-weekday { text-align: center; font-size: 10px; font-weight: 700; color: var(--text-muted, #888); padding: 2px 0; text-transform: uppercase; }
    .cal-cell { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; border-radius: 8px; background: var(--bg-surface, #1a1a1a); border: 1px solid var(--border-subtle, #2a2a2a); text-decoration: none; color: #fff; font-size: 12px; font-weight: 600; transition: border-color 0.15s, background 0.15s; padding: 2px; }
    .cal-cell:hover { border-color: var(--primary, #ff5500); }
    .cal-cell.cal-empty { background: transparent; border: none; pointer-events: none; }
    .cal-cell.cal-today { border-color: var(--primary, #ff5500); }
    .cal-cell.cal-selected { background: var(--primary, #ff5500); border-color: var(--primary, #ff5500); }
    .cal-cell.cal-selected .cal-day-num { color: #fff; }
    .cal-day-num { font-size: 12px; line-height: 1; }
    .cal-liga-dots { display: flex; gap: 3px; flex-wrap: wrap; justify-content: center; max-width: 100%; }
    .cal-liga-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
    .cal-liga-dot--more { width: auto; height: auto; border-radius: 6px; background: rgba(255,255,255,0.15) !important; color: var(--text-muted, #888); font-size: 8px; font-weight: 700; padding: 0 3px; line-height: 1.4; }
    .cal-legend { display: flex; flex-wrap: wrap; gap: 8px 16px; margin-top: 12px; padding: 10px 14px; background: var(--bg-surface, #1a1a1a); border: 1px solid var(--border-subtle, #2a2a2a); border-radius: 10px; }
    .cal-legend-item { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 600; color: var(--text-muted, #aaa); }
    .cal-day-detail { margin-top: 14px; background: var(--bg-surface, #1a1a1a); border: 1px solid var(--border-subtle, #2a2a2a); border-radius: 12px; padding: 12px 14px; }
    .cal-day-detail h2 { font-size: 15px; font-weight: 800; color: #fff; margin: 0 0 8px; text-transform: capitalize; }
    .cal-match-row { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 8px; cursor: pointer; border: 1px solid transparent; }
    .cal-match-row:hover { background: rgba(255,255,255,0.05); border-color: var(--border-subtle, #2a2a2a); }
    .cal-match-time { font-family: 'JetBrains Mono', monospace; font-size: 11px; color: var(--text-muted, #888); min-width: 34px; }
    .cal-match-liga { font-size: 9px; font-weight: 700; color: var(--primary, #ff5500); background: rgba(255,85,0,0.12); border-radius: 7px; padding: 1px 6px; white-space: nowrap; text-transform: uppercase; letter-spacing: 0.3px; }
    .cal-match-teams { flex: 1; font-size: 12px; font-weight: 600; color: #fff; }
    .cal-vs { color: var(--text-muted, #888); font-weight: 400; margin: 0 3px; }
    .cal-match-score { font-family: 'JetBrains Mono', monospace; font-weight: 700; color: #fff; font-size: 12px; }
    .cal-match-type { font-size: 9px; color: var(--text-muted, #888); background: rgba(255,255,255,0.06); border-radius: 7px; padding: 1px 6px; white-space: nowrap; }
    @media (max-width: 640px) { .cal-cell { font-size: 11px; } .cal-match-teams { font-size: 11px; } .cal-grid { grid-auto-rows: 46px; } }
</style>
</head>
${renderNotificationScript(req.session.csrfToken || '')}
<body class="usersite">
${await renderUserHeader({
    username,
    selectedLiga,
    uniqueLeagues,
    activeTab: 'calendar',
    csrfToken: req.session.csrfToken || '',
    timeWidgetHtml: await generateTimeWidget()
})}
<main class="calendar-page">
    <div class="cal-header">
        <h1>${monthNames[month - 1]} ${year}</h1>
        <div class="cal-nav">
            <a href="/calendar?${baseQuery}&month=${prevMonthKey}">← ${monthNames[prevMonthDate.getMonth()]} ${prevMonthDate.getFullYear()}</a>
            <a href="/calendar?${baseQuery}&month=${todayMonthKey}">Dnes</a>
            <a href="/calendar?${baseQuery}&month=${nextMonthKey}">${monthNames[nextMonthDate.getMonth()]} ${nextMonthDate.getFullYear()} →</a>
        </div>
    </div>
    <div class="cal-grid">
        ${weekdayNames.map(w => `<div class="cal-weekday">${w}</div>`).join('')}
        ${cells}
    </div>
    ${ligaList.length ? `
    <div class="cal-legend">
        ${ligaList.map(l => `<span class="cal-legend-item"><span class="cal-liga-dot" style="background:${ligaColor[l] || '#888'}"></span>${escapeHtmlGlobal(l)}</span>`).join('')}
    </div>` : ''}
    ${dayDetailHtml}
</main>
</body>
</html>`;
        res.send(html);
    } catch (err) {
        console.error('Chyba v /calendar:', err);
        await renderErrorHtml(res, 'Při načítání kalendáře se něco pokazilo. Zkus to znovu.', 500);
    }
});

// =========================================================
// API: DETAIL ZÁPASU (modal na hlavní stránce)
// =========================================================
router.get('/api/match-detail', requireLogin, async (req, res) => {
    try {
        const matchId = req.query.matchId;
        if (!matchId) return res.status(400).json({ error: 'Chybí ID zápasu.' });

        const chosenSeason = await ChosenSeason.findAll();
        const selectedSeason = req.query.season || chosenSeason;
        const allowedLeagues = await getAllowedLeagues(selectedSeason);
        const settingsData = await Settings.findAll();
        const defaultLeagueForSeason = settingsData?.defaultLeague?.[selectedSeason];
        const selectedLiga = req.query.liga || defaultLeagueForSeason || allowedLeagues[0] || '';

        const [allUsers, allMatches, allTeams] = await Promise.all([
            Users.findAll(),
            Matches.findAll(),
            Teams.findAll()
        ]);

        const match = allMatches.find(m =>
            String(m.id) === String(matchId) &&
            String(m.season) === String(selectedSeason) &&
            (selectedLiga === FRIENDLY_LEAGUE_NAME
                ? isFriendlyMatch(m)
                : String(m.liga) === String(selectedLiga))
        );
        if (!match) return res.status(404).json({ error: 'Zápas nenalezen.' });

        const homeTeam = allTeams.find(t => String(t.id) === String(match.homeTeamId));
        const awayTeam = allTeams.find(t => String(t.id) === String(match.awayTeamId));
        const publicFriendlyTeamIds = new Set(allTeams
            .filter(team => team.season === selectedSeason && allowedLeagues.includes(team.liga))
            .map(team => String(team.id)));
        if (selectedLiga === FRIENDLY_LEAGUE_NAME &&
            (!homeTeam || !awayTeam || !isVisibleFriendlyMatch(match, publicFriendlyTeamIds))) {
            return res.status(404).json({ error: 'Zápas nenalezen.' });
        }
        const isVisibleInFriendlyLeague = otherMatch => selectedLiga !== FRIENDLY_LEAGUE_NAME || (
            isFriendlyMatch(otherMatch)
                ? isVisibleFriendlyMatch(otherMatch, publicFriendlyTeamIds)
                : allowedLeagues.includes(otherMatch.liga)
        );
        const username = req.session.user;
        const currentUser = allUsers.find(u => u.username === username);
        const myTip = isFriendlyMatch(match)
            ? getFriendlyMatchTip(currentUser, match, selectedSeason)
            : currentUser?.tips?.[selectedSeason]?.[selectedLiga]
                ?.find(t => String(t.matchId) === String(match.id)) || null;

        const matchStartPrague = toPragueDateTime(match.datetime || match.date);
        const currentPragueTimeISO = toPragueDateTime(new Date());
        const isStarted = match.locked === true || match.postponed || Boolean(matchStartPrague && matchStartPrague <= currentPragueTimeISO);
        const deadlineEpoch = (!isStarted && matchStartPrague) ? pragueWallTimeToEpoch(matchStartPrague) : null;

        // Párování týmů napříč ligami/sezónami (TeamLinks) – ekvivalentní ID
        const teamLinks = await TeamLinks.findAll().catch(() => []);
        const linkGroups = (Array.isArray(teamLinks) ? teamLinks : [])
            .map(g => (g.teamIds || []).map(String))
            .filter(ids => ids.length >= 2);
        const eqHome = new Set([String(match.homeTeamId)]);
        const eqAway = new Set([String(match.awayTeamId)]);
        linkGroups.forEach(ids => {
            const hasHome = ids.includes(String(match.homeTeamId));
            const hasAway = ids.includes(String(match.awayTeamId));
            if (hasHome && !hasAway) ids.forEach(id => eqHome.add(id));
            if (hasAway && !hasHome) ids.forEach(id => eqAway.add(id));
        });
        const setsOverlap = [...eqHome].some(id => eqAway.has(id));
        const inSet = (id, set) => set.has(String(id));
        const isH2HPair = (m) => {
            if (setsOverlap) return false;
            const h = String(m.homeTeamId), a = String(m.awayTeamId);
            return (inSet(h, eqHome) && inSet(a, eqAway)) || (inSet(h, eqAway) && inSet(a, eqHome));
        };
        const winnerSideOf = (m) => {
            if (!m.result || !m.result.winner) return null;
            const winningTeamId = m.result.winner === 'home' ? m.homeTeamId : m.awayTeamId;
            if (inSet(winningTeamId, eqHome)) return 'home';
            if (inSet(winningTeamId, eqAway)) return 'away';
            return null;
        };
        const sortDesc = (a, b) => String(b.datetime || b.date || '').localeCompare(String(a.datetime || a.date || ''));

        // H2H ve vybrané lize (respektuje párování)
        const h2hMatches = allMatches
            .filter(m => (String(m.liga) === String(selectedLiga) || (selectedLiga === FRIENDLY_LEAGUE_NAME && isFriendlyMatch(m))) && m.result &&
                String(m.id) !== String(match.id) && isH2HPair(m) && isVisibleInFriendlyLeague(m))
            .sort(sortDesc);

        // H2H z ostatních lig (spárované týmy) – bonus, max 20 nejnovějších
        const h2hOtherMatches = allMatches
            .filter(m => (String(m.liga) !== String(selectedLiga) && !(selectedLiga === FRIENDLY_LEAGUE_NAME && isFriendlyMatch(m))) && m.result &&
                String(m.id) !== String(match.id) && isH2HPair(m) && isVisibleInFriendlyLeague(m))
            .sort(sortDesc)
            .slice(0, 20);

        const buildH2HList = (matches, limit) => matches.slice(0, limit).map(m => {
            const hm = allTeams.find(t => String(t.id) === String(m.homeTeamId));
            const am = allTeams.find(t => String(t.id) === String(m.awayTeamId));
            return {
                id: m.id,
                date: toPragueDateTime(m.datetime || m.date),
                season: m.season,
                liga: m.liga,
                isFriendly: isFriendlyMatch(m),
                isPlayoff: !!m.isPlayoff,
                bo: m.bo || 1,
                homeTeamId: m.homeTeamId,
                awayTeamId: m.awayTeamId,
                homeName: hm?.name || 'Domácí',
                awayName: am?.name || 'Hosté',
                homeLogo: hm?.logo ? `/logoteamu/${hm.logo}` : '/images/logo.png',
                awayLogo: am?.logo ? `/logoteamu/${am.logo}` : '/images/logo.png',
                score: formatMatchScore(m.result),
                winnerSide: winnerSideOf(m),
                // Výherce relativně k orientaci TÉTO H2H utkání (zobrazené strany), ne k aktuálnímu zápasu
                homeWon: m.result.sideSwap === true ? m.result.winner === 'away' : m.result.winner === 'home',
                awayWon: m.result.sideSwap === true ? m.result.winner === 'home' : m.result.winner === 'away',
                winnerTeamId: m.result.winner === 'home' ? m.homeTeamId : (m.result.winner === 'away' ? m.awayTeamId : null),
                playedMatches: (m.playedMatches || []).map(serializePlayedMatch)
            };
        });

        // Pro statistiky rozbalíme playoff série na jednotlivé odehrané zápasy
        const computeH2HStats = (matches) => {
            const entries = [];
            matches.forEach(m => {
                if (m.isPlayoff && m.playedMatches && m.playedMatches.length > 0) {
                    m.playedMatches.forEach(pm => entries.push({ m, pm }));
                } else {
                    entries.push({ m, pm: null });
                }
            });
            if (entries.length === 0) return null;
            let homeWins = 0, awayWins = 0, draws = 0, totalGoals = 0;
            entries.forEach(({ m, pm }) => {
                let sH, sA, winnerTeamId;
                if (pm) {
                    // scoreHome/scoreAway jsou vždy v orientaci zápasu (sideSwap je jen vizuální)
                    sH = pm.scoreHome || 0;
                    sA = pm.scoreAway || 0;
                    totalGoals += sH + sA;
                    if (sH === sA) { draws++; return; }
                    winnerTeamId = sH > sA ? m.homeTeamId : m.awayTeamId;
                } else {
                    sH = m.result.scoreHome || 0;
                    sA = m.result.scoreAway || 0;
                    totalGoals += sH + sA;
                    if (sH === sA) { draws++; return; }
                    winnerTeamId = m.result.winner === 'home' ? m.homeTeamId : m.awayTeamId;
                }
                if (inSet(winnerTeamId, eqHome)) homeWins++;
                else if (inSet(winnerTeamId, eqAway)) awayWins++;
            });
            return {
                total: entries.length,
                homeWins,
                awayWins,
                draws,
                avgGoals: (totalGoals / entries.length).toFixed(2)
            };
        };

        const h2hList = buildH2HList(h2hMatches, 6);
        const h2hStats = computeH2HStats(h2hMatches);
        const h2hOtherList = buildH2HList(h2hOtherMatches, 20);
        const h2hOtherStats = computeH2HStats(h2hOtherMatches);

        res.json({
            match: {
                id: match.id,
                homeTeamId: match.homeTeamId,
                awayTeamId: match.awayTeamId,
                homeName: homeTeam?.name || 'Domácí',
                awayName: awayTeam?.name || 'Hosté',
                homeLogo: homeTeam?.logo ? `/logoteamu/${homeTeam.logo}` : '/images/logo.png',
                awayLogo: awayTeam?.logo ? `/logoteamu/${awayTeam.logo}` : '/images/logo.png',
                datetime: matchStartPrague,
                liga: match.liga,
                season: match.season,
                isFriendly: isFriendlyMatch(match),
                isPlayoff: !!match.isPlayoff,
                bo: match.bo || 1,
                postponed: !!match.postponed,
                locked: match.locked === true,
                result: match.result || null,
                playedMatches: (match.playedMatches || []).map(serializePlayedMatch)
            },
            myTip,
            isStarted,
            deadlineEpoch,
            h2h: { stats: h2hStats, matches: h2hList },
            h2hOther: h2hOtherList.length ? { stats: h2hOtherStats, matches: h2hOtherList } : null
        });
    } catch (err) {
        console.error('Chyba v /api/match-detail:', err);
        res.status(500).json({ error: 'Chyba serveru při načítání detailu zápasu.' });
    }
});


module.exports = router;
