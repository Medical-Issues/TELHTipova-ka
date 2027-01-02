const fs = require("fs");
const crypto = require("crypto");
const { Users, Matches, Teams, Leagues, AllowedLeagues, ChosenSeason, Settings, TeamBonuses, LeagueStatus, TableTips, Playoff, PlayoffTemplates, TransferLeagues, Transfers, Tips, Players, Faq, TeamLinks, TeamLinkExclusions, LeagueBrandings} = require('../utils/mongoDataAccess');
const express = require("express");
const router = express.Router();
const path = require('path');
require('axios');
require('cheerio');
const multer = require('multer');
const notif = require('./notificationService');
const bcrypt = require("bcrypt");
const {
    requireAdmin,
    updateTeamsPoints,
    evaluateAndAssignPoints,
    generateSeasonRange,
    removeTipsForDeletedMatch,
    renameLeagueGlobal,
    evaluateRegularSeasonTable,
    renderErrorHtml,
    logAdminAction,
    getAvailableImages,
    calculateClinchStatusesForGroup,
} = require("../utils/fileUtils");
const { fetchMatchesFromLivesport, fetchStandingsFromLivesport } = require('../utils/livesportService');
const {
    getStandingsCriteria,
    STANDINGS_CRITERIA,
    normalizeStandingsCriteria,
    copyStandingsRules,
    rankTeams,
} = require('../utils/standings');
const {
    prepareTemplate,
    addRound,
    addSlot,
    deleteSlot,
    setDensity,
    updateSlot,
    importTemplate,
    presetTemplate,
    presetCatalog,
    planPlayoffFill,
    playoffRanking,
    buildLeagueTable,
    collectZonePreview,
    renderPlayoffAdminPage,
    listSlots,
    resolveNameIds,
    refreshStandingsStats,
    upgradeLegacySemifinalSeedingWithStatus
} = require('../utils/playoffEditor');
const { createLocalSnapshot, listAvailableSnapshots, restoreFromLocalSnapshot, backupToGitHub } = require('../utils/backupService');
const escapeHtml = require('escape-html');
const { 
    scanImageHashes, 
    findDuplicates, 
    checkNewFileDuplicate,
    syncImageHashesToDatabase 
} = require('../utils/imageUtils');
const {
    validateLeagueColors,
    normalizeLeagueColors,
    getLeagueLogoFilename,
    getLeagueBrandingImageFilename,
    findLeagueBranding,
    getLeagueBrandingKey,
    getConfiguredSeasonNames,
    getConfiguredLeagueNamesForSeason
} = require('../utils/leagueBranding');
const { DECIDED_IN, formatMatchScore, getMatchDecision, getMatchPoints, normalizeResultForStorage, validateMatchResultInput } = require('../utils/matchDecision');
const { getMatchEditTeamOptions } = require('../utils/matchEditPage');
const { buildAdminMatchRedirect, hasExistingMatchResult } = require('../utils/adminMatchRedirect');
const { FRIENDLY_LEAGUE_NAME, isFriendlyMatch, ensureFriendlyLeagueEnabled } = require('../utils/matchType');
const { normalizeSubscriptions, getSubscriptionId, getSubscriptionLabel, findSubscriptionById, buildSubscriptionRemovalUpdate } = require('../utils/notificationSubscriptions');
const { shouldSendNotification: shouldSendUserNotification } = require('../utils/notificationPreferences');
const { hasVerifiedEmail, isEmailVerificationExempt, isValidPassword } = require('../utils/accountSecurity');
const { getBulkMatchSelection } = require('../utils/bulkMatchSelection');
const { resolveDefaultLeague } = require('../utils/upcomingDefaultLeague');
const {
    countCompletedRegularSeasonMatches,
    getRegularSeasonFinishMode,
    isRegularSeasonFinished
} = require('../utils/regularSeasonCompletion');
const {
    SEASONAL_THEMES,
    buildSeasonalThemeSettings,
    formatSeasonalSchedule,
    getActiveSeasonalTheme,
    normalizeSeasonalThemeSettings
} = require('../utils/seasonalThemes');

const leagueLogoUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
        const allowedExtensions = /\.(png|jpe?g|webp|gif)$/i;
        if (!allowedTypes.has(file.mimetype) || !allowedExtensions.test(file.originalname)) {
            return cb(new Error('Vyberte obrázek ve formátu PNG, JPEG, WebP nebo GIF.'));
        }
        cb(null, true);
    }
});

function parseLeagueLogoUpload(req, res, next) {
    leagueLogoUpload.single('logo')(req, res, error => {
        if (error) {
            const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
            return res.status(status).send(escapeHtml(error.message));
        }
        next();
    });
}
router.post('/backup', requireAdmin, async (req, res) => {
    try {
        const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
        if (!csrfToken || csrfToken !== req.session.csrfToken) {
            return res.status(403).json({ error: 'Neplatný CSRF token' });
        }

        await backupJsonFilesToGitHub();
        res.json({ success: true, message: '✅ Záloha provedena' });
        await logAdminAction(req.session.user, "ZÁLOHA_DAT", `Spuštěna manuální záloha na GitHub`, 'admin', null, req);
    } catch (err) {
        console.error(err);
        await logAdminAction(req.session.user, "BACKUP_FAILED", `Chyba při zálohování: ${err.message}`, 'admin', null, req, 'critical', false);
        res.status(500).json({ success: false, message: '❌ Chyba při záloze' });
    }
});
const storage = multer.diskStorage({
    'destination': function (req, file, cb) {
        const uploadPath = path.resolve(__dirname, '..', 'data', 'images');
        const fs = require('fs');
        if (!fs.existsSync(uploadPath)) {
            fs.mkdirSync(uploadPath, { recursive: true });
        }
        cb(null, uploadPath);
    },
    'filename': function (req, file, cb) {
        const safeName = Date.now() + '-' + file.originalname.replace(/[^a-zA-Z0-9.]/g, '_');
        cb(null, safeName);
    }
});


const fileFilter = (req, file, cb) => {
    // Zakázat WebP - canvas nepodporuje WebP a notifikace by se nezobrazovaly správně
    if (file.originalname.toLowerCase().endsWith('.webp')) {
        return cb(new Error('WebP formát není podporován. Použijte prosím PNG nebo JPEG.'), false);
    }
    cb(null, true);
};

const upload = multer({ storage: storage, fileFilter: fileFilter });

// Speciální multer pro FormData s lepším zpracováním textových polí
const uploadMemory = multer({ 
    storage: multer.memoryStorage(),
    fileFilter: fileFilter
});
router.get('/', requireAdmin, async (req, res) => {
    // Načtení všech dat z MongoDB
    const [matches, teams, transferLeagues, allowedLeagues, allSeasonData, chosenSeason, settingsData] = await Promise.all([
        Matches.findAll(),
        Teams.findAll(),
        TransferLeagues.findAll(),
        AllowedLeagues.findAll(),
        Leagues.findAll(),
        ChosenSeason.findAll(),
        Settings.findAll()
    ]);
    
    // NOVÉ: Admin může mít vlastní sezónu v session pro prohlížení dat
    const adminSeason = req.session.adminSeason || chosenSeason;
    const selectedSeason = adminSeason;
    const leagues = (allSeasonData[selectedSeason] && allSeasonData[selectedSeason].leagues)
        ? allSeasonData[selectedSeason].leagues
        : [];

    // Získání zveřejněných lig pro vybranou admin sezónu
    const allowedLeaguesForSeason = ensureFriendlyLeagueEnabled(allowedLeagues[selectedSeason] || []);
    
    // Získání lig s přestupy pro vybranou admin sezónu
    const transferLeaguesForSeason = ensureFriendlyLeagueEnabled(transferLeagues[selectedSeason] || []);
    
    const chosenSeasonValue = chosenSeason;

    let clinchMode = 'strict';
    if (settingsData && settingsData.clinchMode) clinchMode = settingsData.clinchMode;
    const seasonalThemeSettings = normalizeSeasonalThemeSettings(settingsData);
    const activeSeasonalTheme = getActiveSeasonalTheme(settingsData);
    const activeSeasonalThemeStatus = activeSeasonalTheme
        ? `${activeSeasonalTheme.icon} ${activeSeasonalTheme.label} · ${activeSeasonalTheme.source === 'schedule' ? 'podle časovače' : activeSeasonalTheme.source === 'transition' ? 'po přechodu časovače' : 'ručně'}`
        : 'Žádný vzhled není právě aktivní';

    // OPRAVA: Filter teams and matches by selectedSeason (admin sezóna) - admin sees all teams from selected season (active and inactive)
    const teamsFromCurrentSeason = teams.filter(t => t.season === selectedSeason);
    const matchesFromCurrentSeason = matches.filter(m => m.season === selectedSeason);
    const configuredDefaultLeague = allowedLeaguesForSeason.includes(settingsData?.defaultLeague?.[selectedSeason])
        ? settingsData.defaultLeague[selectedSeason]
        : '';
    const automaticDefaultLeague = resolveDefaultLeague(
        '',
        allowedLeaguesForSeason,
        matchesFromCurrentSeason,
        { season: selectedSeason }
    );
    const currentDefaultLeague = configuredDefaultLeague || automaticDefaultLeague;

    const leaguesFromMatches = [...new Set(matchesFromCurrentSeason.map(m => m.liga))];
    const leaguesFromTeams = [...new Set(teamsFromCurrentSeason.map(t => t.liga))];
    const leaguesFromLeagues = [...new Set(leagues.map(t => t.name))];
    // OPRAVA: Prioritizovat pořadí z definice lig - nejprve definice, pak doplnit z týmů a zápasů
    const allLeagues = [...new Set([...leaguesFromLeagues, ...leaguesFromTeams, ...leaguesFromMatches])];
    const currentYear = new Date().getFullYear();
    const seasonsFromTeams = teams.map(t => t.season).filter(Boolean);
    const seasonsFromMatches = matches.map(m => m.season).filter(Boolean);

    const knownSeasons = [...seasonsFromTeams, ...seasonsFromMatches];
    const futureSeasons = await generateSeasonRange(currentYear, 10);

    const allSeasons = [...new Set([...futureSeasons, ...knownSeasons])];
    allSeasons.sort((a, b) => {
        const [a1, a2] = a.split('/').map(Number);
        const [b1, b2] = b.split('/').map(Number);
        return b1 - a1 || b2 - a2; // Reverse chronological order (newest first)
    });

    const uniqueLeagues = allLeagues.filter(l =>
        leaguesFromLeagues.includes(l) || (l === FRIENDLY_LEAGUE_NAME && leaguesFromMatches.includes(l))
    );
    const configurableLeagues = allLeagues.filter(l => l !== FRIENDLY_LEAGUE_NAME);

    const selectedLiga = escapeHtml(req.query.liga && uniqueLeagues.includes(req.query.liga)
        ? req.query.liga
        : uniqueLeagues[0] || allLeagues[0]);
    const teamsByLeague = {};
    teamsFromCurrentSeason.forEach(team => {
        if (!teamsByLeague[team.liga]) teamsByLeague[team.liga] = [];
        teamsByLeague[team.liga].push(team);
    });
    const teamsByGroup = {};
    teamsFromCurrentSeason.forEach(team => {
        if (team.liga === selectedLiga) {
            if (!teamsByGroup[team.group]) teamsByGroup[team.group] = [];
            teamsByGroup[team.group].push(team);
        }
    });

    const selectedSeasonQuery = escapeHtml(req.query.season && allSeasons.includes(req.query.season)
        ? req.query.season
        : chosenSeason || 'Neurčeno');

    const filteredMatches = matchesFromCurrentSeason.filter(m =>
        m.liga === selectedLiga && (m.season || 'Neurčeno') === selectedSeasonQuery
    );

    const pendingMatches = filteredMatches
        .filter(m => !m.result)
        .sort((a, b) => new Date(a.datetime) - new Date(b.datetime));

    const finishedMatches = filteredMatches
        .filter(m => m.result)
        .sort((a, b) => new Date(a.datetime) - new Date(b.datetime));

    // Načíst počet nevyřešených critical logů pro badge u audit-log
    let criticalCount = 0;
    try {
        const AuditLog = require('../models/AuditLog');
        criticalCount = await AuditLog.getUnresolvedCriticalCount();
    } catch (e) {
        console.error('Chyba při načítání critical logů:', e);
    }

    let html = `
<!DOCTYPE html>
<html lang="cs">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <title>Admin - Správa zápasů</title>
  <link rel="stylesheet" href="/css/styles.css" />
  <link rel="icon" href="/images/logo.png">
</head>
<header class="header">
  <div class="header-main">
    <div class="logo_title"><img class="image_logo" src="/images/logo.png" alt="Logo"><h1 id="title">Tipovačka</h1></div>
    <div class="header-user">
      <a href="/" class="history-btn">← Zpět na hlavní stránku</a>
    </div>
  </div>
</header>
<body class="usersite">
<main class="admin_site">
  <div class="admin-header">
    <div class="admin-title">
      <h1>🛠️ Admin Panel</h1>
      <p class="admin-subtitle">Správa aplikace TELH Tipovačka</p>
    </div>
    
    <!-- Nastavení aplikace - integrované všechny funkce v grid layoutu -->
    <div class="settings-card">
      <div class="card-header">
        <h3>⚙️ Nastavení aplikace</h3>
      </div>
      <div class="card-body">
        <div class="settings-grid">
          <!-- Registrace -->
          <div class="setting-item">
            <div class="setting-info">
              <label id="registrationLabel" class="setting-label">Registrace nových uživatelů</label>
              <span id="registrationStatus" class="setting-description">
                ${settingsData && settingsData.registrationsBlocked ? 'Noví uživatelé se nemohou registrovat' : 'Noví uživatelé se mohou registrovat'}
              </span>
            </div>
            <button id="toggleRegistrations" class="btn ${settingsData && settingsData.registrationsBlocked ? 'btn-danger' : 'btn-success'} btn-lg">
              ${settingsData && settingsData.registrationsBlocked ? '🔒 BLOKOVÁNY' : '🔓 POVOLENY'}
            </button>
          </div>

          <!-- Sváteční vzhledy -->
          <div class="setting-item theme-settings-item">
            <div class="setting-info">
              <label class="setting-label">🎨 Sezónní vzhledy</label>
              <span class="setting-description">Právě aktivní: ${escapeHtml(activeSeasonalThemeStatus)}.</span>
            </div>
            <form method="POST" action="/admin/settings/seasonal-themes" class="seasonal-themes-form">
              <input type="hidden" name="_csrf" value="${escapeHtml(req.session.csrfToken || '')}">
              <label class="seasonal-theme-manual-control">
                <span>Vzhled</span>
                <select class="modern-select" name="themeId">
                  <option value="" ${seasonalThemeSettings.themeId ? '' : 'selected'}>Bez vzhledu</option>
                  ${SEASONAL_THEMES.map(theme => `<option value="${theme.id}" ${seasonalThemeSettings.themeId === theme.id ? 'selected' : ''}>${theme.icon} ${escapeHtml(theme.label)}</option>`).join('')}
                </select>
              </label>
              <div class="seasonal-theme-timer">
                <label class="seasonal-theme-timer-toggle">
                  <input type="checkbox" name="scheduleEnabled" value="true" ${seasonalThemeSettings.scheduleEnabled ? 'checked' : ''}>
                  <span>Použít časovač</span>
                </label>
                <div class="seasonal-theme-schedule-fields">
                  <label>
                    <span>Zapnout od (český čas, volitelné)</span>
                    <input type="datetime-local" name="scheduleStart" value="${escapeHtml(formatSeasonalSchedule(seasonalThemeSettings.schedule.start))}">
                  </label>
                  <label>
                    <span>Vypnout v (český čas, volitelné)</span>
                    <input type="datetime-local" name="scheduleEnd" value="${escapeHtml(formatSeasonalSchedule(seasonalThemeSettings.schedule.end))}">
                  </label>
                </div>
                <label class="seasonal-theme-transition-control">
                  <span>Po skončení přepnout na (volitelné)</span>
                  <select class="modern-select" name="transitionThemeId">
                    <option value="" ${seasonalThemeSettings.transitionThemeId ? '' : 'selected'}>Bez vzhledu</option>
                    ${SEASONAL_THEMES.map(theme => `<option value="${theme.id}" ${seasonalThemeSettings.transitionThemeId === theme.id ? 'selected' : ''} ${seasonalThemeSettings.themeId === theme.id ? 'disabled' : ''}>${theme.icon} ${escapeHtml(theme.label)}</option>`).join('')}
                  </select>
                </label>
                <span class="setting-description">Stačí vyplnit zapnutí, vypnutí, nebo obojí. Bez zapnutí je vzhled aktivní ihned až do času vypnutí; po vypnutí lze přepnout na jiný vzhled. Bez vypnutí zůstane po zapnutí aktivní.</span>
              </div>
              <button type="submit" class="btn btn-primary">Uložit vzhled</button>
            </form>
          </div>
          
          <!-- Vybraná sezóna -->
          <div class="setting-item">
            <div class="setting-info">
              <label id="seasonLabel" class="setting-label">📅 Vybraná sezóna</label>
              <span class="setting-description">Aktuální sezóna pro celou aplikaci</span>
            </div>
            <form method="POST" action="/admin/season" style="display: flex; align-items: center; gap: 10px;">
              <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
              <select id="season-select" class="modern-select" name="season" style="width: 150px;">
                ${allSeasons.map(s => `<option value="${s}" ${s === chosenSeasonValue ? 'selected' : ''}>${s}</option>`).join('')}
              </select>
              <button type="submit" class="btn btn-primary">💾 Uložit</button>
            </form>
          </div>
          
          <!-- Admin sezóna (prohlížení) -->
          <div class="setting-item" style="background: rgba(0, 212, 255, 0.1);">
            <div class="setting-info">
              <label class="setting-label">👁️ Admin prohlížení</label>
              <span class="setting-description">Sezóna pro prohlížení dat v adminu (neovlivní uživatel stránku)<br>
                <strong>Aktuálně:</strong> ${adminSeason} ${req.session.adminSeason ? '(vlastní výběr)' : '(= vybraná sezóna)'}
              </span>
            </div>
            <form method="POST" action="/admin/admin-season" style="display: flex; align-items: center; gap: 10px;">
              <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
              <select class="modern-select" name="adminSeason" style="width: 150px;">
                <option value="">= Vybraná sezóna</option>
                ${allSeasons.map(s => `<option value="${s}" ${s === adminSeason ? 'selected' : ''}>${s}</option>`).join('')}
              </select>
              <button type="submit" class="btn btn-secondary">👁️ Prohlížet</button>
            </form>
          </div>
          
          <!-- Veřejné ligy -->
          <div class="setting-item">
            <div class="setting-info">
              <label id="publicLeaguesLabel" class="setting-label">🏆 Veřejné ligy</label>
              <span class="setting-description">Ligy viditelné pro uživatele (nastavení pro každou sezónu zvlášť)<br>
                <strong>Aktuálně zobrazeno pro sezónu:</strong> ${selectedSeason}</span>
            </div>
            <form method="POST" action="/admin/leagues/visibility" style="display: flex; flex-direction: column; gap: 10px;">
              <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
              <div class="leagues-grid" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px;">
                ${configurableLeagues.map(l => `
                  <label style="display: flex; align-items: center; gap: 6px; font-size: 0.9em;">
                    <input type="checkbox" name="allowedLeagues" value="${l}" ${allowedLeaguesForSeason.includes(l) ? 'checked' : ''}/>
                    <span>${l}</span>
                  </label>
                `).join('')}
                <label style="display: flex; align-items: center; gap: 6px; font-size: 0.9em;">
                  <input type="checkbox" checked disabled />
                  <span>${FRIENDLY_LEAGUE_NAME} (vždy zapnuto)</span>
                </label>
              </div>
              <button type="submit" class="btn btn-primary">🔓 Uložit viditelnost</button>
            </form>
          </div>
          
          <!-- Ligy s přestupy -->
          <div class="setting-item">
            <div class="setting-info">
              <label id="transfersLeaguesLabel" class="setting-label">💰 Ligy s přestupy</label>
              <span class="setting-description">Ligy s aktivním přestupovým oknem (nastavení pro každou sezónu zvlášť)<br>
                <strong>Aktuálně zobrazeno pro sezónu:</strong> ${selectedSeason}</span>
            </div>
            <form method="POST" action="/admin/leagues/transfers" style="display: flex; flex-direction: column; gap: 10px;">
              <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
              <div class="leagues-grid" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px;">
                ${configurableLeagues.map(l => `
                  <label style="display: flex; align-items: center; gap: 6px; font-size: 0.9em;">
                    <input type="checkbox" name="transferLeagues" value="${l}" ${transferLeaguesForSeason.includes(l) ? 'checked' : ''}/>
                    <span>${l}</span>
                  </label>
                `).join('')}
                <label style="display: flex; align-items: center; gap: 6px; font-size: 0.9em;">
                  <input type="checkbox" checked disabled />
                  <span>${FRIENDLY_LEAGUE_NAME} (vždy zapnuto)</span>
                </label>
              </div>
              <button type="submit" class="btn btn-primary">💸 Uložit přestupy</button>
            </form>
          </div>

          <!-- Defaultní liga -->
          <div class="setting-item" style="background: rgba(255, 193, 7, 0.1);">
            <div class="setting-info">
              <label class="setting-label">🎯 Defaultní liga</label>
              <span class="setting-description">Liga, která se automaticky zobrazí uživatelům (nastavení pro každou sezónu zvlášť). Automatika sleduje nejbližší dvouhodinový blok zápasů; při souběhu vybere ligu s nejvíce utkáními.<br>
                <strong>Aktuálně zobrazeno pro sezónu:</strong> ${selectedSeason}<br>
                <strong>Aktuální default:</strong> ${escapeHtml(String(currentDefaultLeague || 'Není nastaveno'))}${configuredDefaultLeague ? ' (ručně)' : ' (automaticky)'}</span>
            </div>
            <form method="POST" action="/admin/settings/default-league" style="display: flex; align-items: center; gap: 10px;">
              <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
              <input type="hidden" name="season" value="${selectedSeason}">
              <select class="modern-select" name="defaultLeague" style="width: 200px;'">
                <option value="" ${configuredDefaultLeague ? '' : 'selected'}>Automaticky${automaticDefaultLeague ? ` – nyní ${escapeHtml(automaticDefaultLeague)}` : ''}</option>
                ${allowedLeaguesForSeason.map(l => `
                  <option value="${escapeHtml(l)}" ${configuredDefaultLeague === l ? 'selected' : ''}>${escapeHtml(l)}</option>
                `).join('')}
              </select>
              <button type="submit" class="btn btn-primary">🎯 Uložit</button>
            </form>
          </div>
          
          <!-- Logika zamykání tabulky -->
          <div class="setting-item">
            <div class="setting-info">
              <label id="clinchLogicLabel" class="setting-label">🔒 Logika zamykání tabulky</label>
              <span class="setting-description">Jak se týmy obarvují při zamykání pozic</span>
            </div>
            <form method="POST" action="/admin/settings/clinch" style="display: flex; flex-direction: column; gap: 10px;">
              <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
              <div style="display: flex; flex-direction: column; gap: 8px;">
                <label style="display: flex; align-items: center; gap: 8px;">
                  <input type="radio" name="mode" value="strict" ${clinchMode === 'strict' ? 'checked' : ''} />
                  <div>
                    <strong>Striktní (Doporučeno)</strong>
                    <span style="display:block; font-size: 0.8em; color: gray;">Tým se obarví až když je pevně uzamčen ve svém patře.</span>
                  </div>
                </label>
                <label style="display: flex; align-items: center; gap: 8px;">
                  <input type="radio" name="mode" value="cascade" ${clinchMode === 'cascade' ? 'checked' : ''} />
                  <div>
                    <strong>Kaskádové (Nejvyšší meta)</strong>
                    <span style="display:block; font-size: 0.8em; color: gray;">Tým se obarví barvou nejvyššího patra, pod který už nemůže slézt.</span>
                  </div>
                </label>
              </div>
              <button type="submit" class="btn btn-primary">🔐 Uložit logiku</button>
            </form>
          </div>
        </div>
      </div>
    </div>
    
    <!-- Navigační karty - nové pořadí -->
    <div class="admin-nav">
      <div class="nav-section">
        <h3>⚽ Zápasy a týmy</h3>
        <div class="nav-buttons">
          <a href="/admin/new/match" class="btn btn-primary">🆕 Nový zápas</a>
          <a href="/admin/new/team" class="btn btn-primary">👥 Nový tým</a>
          <a href="/admin/matches/import" class="btn btn-secondary">📥 Import zápasů</a>
          <a href="/admin/teams/points" class="btn btn-secondary">📊 Manuální body</a>
        </div>
      </div>
      
      <div class="nav-section">
        <h3>🏆 Playoff a ligy</h3>
        <div class="nav-buttons">
          <a href="/admin/playoff" class="btn btn-primary">🏆 Playoff tabulky</a>
          <a href="/admin/playoff/templates" class="btn btn-secondary">📋 Playoff Templaty</a>
          <a href="/admin/leagues/manage" class="btn btn-secondary">⚙️ Správa lig</a>
          <a href="/admin/league-branding" class="btn btn-secondary">🎨 Vzhled lig</a>
          <a href="/admin/standings" class="btn btn-secondary">⚖️ Pravidla pořadí a nasazení</a>
        </div>
      </div>
      
      <div class="nav-section">
        <h3>👤 Uživatelé a obsah</h3>
        <div class="nav-buttons">
          <a href="/admin/users" class="btn btn-primary">👥 Správa uživatelů</a>
          <a href="/admin/tips" class="btn btn-warning">🔐 Správa tipů</a>
          <a href="/admin/audit-log" class="btn btn-secondary" style="position: relative;">
            📋 Audit Log
            ${criticalCount > 0 ? `<span style="position: absolute; top: -8px; right: -8px; background: #dc3545; color: white; border-radius: 50%; width: 20px; height: 20px; display: flex; align-items: center; justify-content: center; font-size: 0.75em; font-weight: bold;">${criticalCount}</span>` : ''}
          </a>
          <a href="/admin/images/manage" class="btn btn-secondary">🖼️ Správce obrázků</a>
          <a href="/admin/image-gallery" class="btn btn-secondary">🎨 Galerie všech obrázků</a>
          <a href="/admin/transfers/manage" class="btn btn-secondary">💰 Správa přestupů</a>
          <a href="/admin/faq" class="btn btn-secondary">❓ FAQ</a>
          <a href="/admin/team-links" class="btn btn-secondary">🔗 Párování týmů</a>
        </div>
      </div>
      
      <div class="nav-section">
        <h3>🔔 Systém a notifikace</h3>
        <div class="nav-buttons">
          <a href="/admin/broadcast-ping" class="btn btn-secondary">📢 Test notifikace</a>
          <a href="/api/versions/manage" class="btn btn-secondary">📋 Správa verzí</a>
          <a href="/admin/transfer-data" class="btn btn-warning">🔄 Převod dat z minulého roku</a>
          <a href="/admin/fix-teams-season" class="btn btn-info">🔧 Opravit sezóny týmů</a>
          <a id="backupBtn" class="btn btn-warning">💾 Záloha dat do JSONů</a>
          <a href="/admin/backups" class="btn btn-secondary">🛡️ Správa záloh a snapshotů</a>
          <a id="verifyStatsBtn" class="btn btn-danger">🔍 Kontrola statistik</a>
        </div>
      </div>
    </div>
  </div>
  
  <form class="league-dropdown-modern" method="GET" action="/admin/">
    <div class="filter-group">
      <label class="filter-label">Liga:</label>
      <select class="league-select" name="liga" required onchange="this.form.submit()">
        ${uniqueLeagues.map(l => `<option value="${l}" ${l === selectedLiga ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
    </div>
    <div class="filter-group">
      <label class="filter-label">Sezóna:</label>
      <select class="league-select" name="season" onchange="this.form.submit()">
        ${allSeasons.map(s => `<option value="${s}" ${s === selectedSeason ? 'selected' : ''}>${s}</option>`).join('')}
      </select>
    </div>
    <div class="filter-group" style="margin-left: 20px; border-left: 2px solid orangered; padding-left: 15px;">
      <label class="filter-label">⚙️ Hromadné akce:</label>
      <a href="/admin/matches/bulk-lock" class="btn btn-secondary">
        🔒 Lock/Unlock zápasů
      </a>
      <a href="/admin/matches/bulk-lock" class="btn btn-danger" style="background: #8B0000; border-color: #ff0000;">
        🗑️ Smazat nevyhodnocené
      </a>
    </div>
  </form>
  
  <section class="matches-section">
    <div class="section-card">
      <div class="section-header">
        <h2>⚽ Nevyhodnocené zápasy <span class="badge">${pendingMatches.length}</span></h2>
      </div>
      <div class="table-container">
        <table class="modern-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Domácí</th>
              <th>Hosté</th>
              <th>Datum a čas</th>
              <th>Výsledek</th>
              <th>Akce</th>
            </tr>
          </thead>
          <tbody>
`;

    for (const m of pendingMatches) {
        const homeTeam = teamsFromCurrentSeason.find(t => t.id === m.homeTeamId)?.name || '???';
        const awayTeam = teamsFromCurrentSeason.find(t => t.id === m.awayTeamId)?.name || '???';
        
        let result = '-';
        if (m.isPlayoff && m.bo > 1 && m.playedMatches && m.playedMatches.length > 0) {
            let sH = 0, sA = 0;
            m.playedMatches.forEach(pm => {
                if (pm.scoreHome > pm.scoreAway) sH++;
                else if (pm.scoreAway > pm.scoreHome) sA++;
            });
            result = `${sH} : ${sA} (série)`;
        }
        const dateObj = new Date(m.datetime);
        const formattedDate = dateObj.toLocaleString('cs-CZ', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
        });

        html += `
      <tr id="match-${m.id}" class="${m.isPlayoff ? 'playoff-row' : ''}">
        <td><span class="id-badge">${m.id}</span></td>
         <td><span class="team-name">${homeTeam}</span></td>
         <td><span class="team-name">${awayTeam}</span></td>
         <td><span class="date-time">${formattedDate}</span></td>
         <td><span class="result finished">${result}</span></td>
        <td>
          <div class="action-buttons">
            <a href="/admin/edit/${m.id}" class="btn btn-sm btn-primary">✏️</a>
            <form action="/admin/delete/${m.id}" method="POST" style="display:inline;" onsubmit="return confirm('Opravdu smazat zápas?');">
              <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
              <button type="submit" class="btn btn-sm btn-danger">🗑️</button>
            </form>
            <a href="/admin/togglePostponed/${m.id}" 
                class="btn btn-sm ${m.postponed ? 'btn-warning' : 'btn-secondary'}">
                ${m.postponed ? '⏰' : '⏸️'}
            </a>
          </div>
        </td>
      </tr>
    `;
    }

    html += `
          </tbody>
        </table>
      </div>
    </div>
    
    <!-- Hotové zápasy -->
    <div class="section-card"">
      <div class="section-header">
        <h2>✅ Vyhodnocené zápasy <span class="badge">${finishedMatches.length}</span></h2>
        <button type="button" class="btn btn-sm btn-secondary toggle-details" onclick="this.closest('.section-card').classList.toggle('expanded')">
          📊 Zobrazit/Skrýt
        </button>
      </div>
      <div class="table-container" style="display: none;">
        <table class="modern-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Domácí</th>
              <th>Hosté</th>
              <th>Datum a čas</th>
              <th>Výsledek</th>
              <th>Akce</th>
            </tr>
          </thead>
          <tbody>
    `;

    for (const m of finishedMatches) {
        const homeTeam = teamsFromCurrentSeason.find(t => t.id === m.homeTeamId)?.name || '???';
        const awayTeam = teamsFromCurrentSeason.find(t => t.id === m.awayTeamId)?.name || '???';
        const result = formatMatchScore(m.result);
        const dateObj = new Date(m.datetime);
        const formattedDate = dateObj.toLocaleString('cs-CZ', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
        });

        html += `
        <tr id="match-${m.id}" class="${m.isPlayoff ? 'playoff-row' : ''}">
          <td><span class="id-badge">${m.id}</span></td>
          <td><span class="team-name">${homeTeam}</span></td>
          <td><span class="team-name">${awayTeam}</span></td>
          <td><span class="date-time">${formattedDate}</span></td>
          <td><span class="result finished">${result}</span></td>
          <td>
            <div class="action-buttons">
              <a href="/admin/edit/${m.id}" class="btn btn-sm btn-primary">✏️</a>
              <form action="/admin/delete/${m.id}" method="POST" style="display:inline;" onsubmit="return confirm('Opravdu smazat zápas?');">
                <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                <button type="submit" class="btn btn-sm btn-danger">🗑️</button>
              </form>
            </div>
          </td>
        </tr>
      `;
    }

    html += `
        </tbody>
      </table>
    </details>
    </div>
  </div>
    <div class="section-card">
      <div class="card-header">
        <h3>👥 Správa týmů</h3>
      </div>
      <div class="card-body-teams">
        <div class="teams-grid">
          ${leaguesFromLeagues.map(liga => {
            const leagueTeams = teamsByLeague[liga] || [];
            const activeTeams = leagueTeams.filter(team => team.active);
            const inactiveTeams = leagueTeams.filter(team => !team.active);
            const leagueObj = leagues.find(l => l.name === liga);

            const sortTeams = arr => arr.sort((a, b) => {
                if (a.group !== b.group) return a.group - b.group;
                return a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' });
            });

            sortTeams(activeTeams);
            sortTeams(inactiveTeams);

            return `
                <div class="league-column">
                    <h4>${liga}</h4>
                    <div class="teams-list">
                        ${activeTeams.length > 0 ? `
                            <strong style="color: #28a745;">Aktivní</strong>
                            ${activeTeams.map(team => `
                                <a href="/admin/teams/edit/${team.id}" class="team-link">
                                    ${leagueObj?.isMultigroup === true ? `${String.fromCharCode(team.group+64)} - ${team.name}` : team.name}
                                </a>
                            `).join('')}
                        ` : ''}
                        ${inactiveTeams.length > 0 ? `
                            <strong style="color: #dc3545;">Neaktivní</strong>
                            ${inactiveTeams.map(team => `
                                <a href="/admin/teams/edit/${team.id}" class="team-link inactive">
                                    ${leagueObj?.isMultigroup === true ? `${String.fromCharCode(team.group+64)} - ${team.name}` : team.name}
                                </a>
                            `).join('')}
                        ` : ''}
                    </div>
                </div>
            `;
          }).join('')}
        </div>
      </div>
    </div>
  </div>
  
  <p><a href="/" style="margin-top: 20px; display: inline-block;" class="btn btn-secondary">← Zpět na hlavní stránku</a></p>
</main>
</body>
<script>
document.getElementById('backupBtn').addEventListener('click', async () => {
  const csrfToken = document.querySelector('input[name="_csrf"]')?.value || '';
  const res = await fetch('/admin/backup', { 
    method: 'POST',
    headers: { 
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfToken
    }
  });
  const data = await res.json();
  alert(data.message);
});

// Funkce pro přepínání registrací
async function toggleRegistrations() {
    const btn = document.getElementById('toggleRegistrations');
    const status = document.getElementById('registrationStatus');
    
    btn.disabled = true;
    btn.textContent = 'Pracuji...';
    
    try {
        const csrfToken = document.querySelector('input[name="_csrf"]')?.value || '';
        const response = await fetch('/admin/toggle-registrations', { 
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: '_csrf=' + encodeURIComponent(csrfToken)
        });
        const result = await response.json();
        
        if (result.success) {
            if (result.blocked) {
                btn.className = 'btn btn-danger btn-lg';
                btn.textContent = '🔒 BLOKOVÁNY';
                status.textContent = 'Noví uživatelé se nemohou registrovat';
            } else {
                btn.className = 'btn btn-success btn-lg';
                btn.textContent = '🔓 POVOLENY';
                status.textContent = 'Noví uživatelé se mohou registrovat';
            }
            alert(result.message);
        } else {
            alert('Chyba: ' + result.message);
        }
    } catch (error) {
        alert('Chyba při komunikaci se serverem: ' + error.message);
    }
    
    btn.disabled = false;
}

// Funkce pro kontrolu a opravu statistik
async function verifyStats() {
    const btn = document.getElementById('verifyStatsBtn');
    const selectedLiga = document.querySelector('select[name="liga"]').value;
    const selectedSeason = document.querySelector('select[name="season"]').value;
    
    if (!selectedLiga || !selectedSeason) {
        alert('Prosím vyberte ligu a sezónu pro kontrolu statistik.');
        return;
    }
    
    if (!confirm(\`Opravdu chcete spustit kontrolu a opravu statistik pro \${selectedLiga} - \${selectedSeason}?\\n\\nTato akce přepočítá všechny statistiky uživatelů pro vybranou ligu a sezónu.\`)) {
        return;
    }
    
    btn.disabled = true;
    btn.textContent = '🔄 Kontroluji...';
    
    try {
        // NOVÉ: Získání CSRF tokenu z hidden inputu
        const csrfToken = document.querySelector('input[name="_csrf"]')?.value || '';
        
        const response = await fetch('/admin/verify-stats', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: \`season=\${encodeURIComponent(selectedSeason)}&liga=\${encodeURIComponent(selectedLiga)}&_csrf=\${encodeURIComponent(csrfToken)}\`
        });
        
        const result = await response.json();
        
        if (result.success) {
            btn.className = 'btn btn-success';
            btn.textContent = '✅ Hotovo';
            alert(result.message);
            
            // Obnovit stránku po 2 sekundách
            setTimeout(() => {
                window.location.reload();
            }, 2000);
        } else {
            btn.className = 'btn btn-danger';
            btn.textContent = '❌ Chyba';
            alert('Chyba: ' + result.message);
        }
    } catch (error) {
        btn.className = 'btn btn-danger';
        btn.textContent = '❌ Chyba';
        alert('Chyba při komunikaci se serverem: ' + error.message);
    }
    
    // Obnovit původní stav tlačítka po 5 sekundách
    setTimeout(() => {
        btn.disabled = false;
        btn.className = 'btn btn-danger';
        btn.textContent = '🔍 Kontrola statistik';
    }, 5000);
}

// Přidání event listeneru
document.addEventListener('DOMContentLoaded', () => {
    const matchAnchor = location.hash ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null;
    if (matchAnchor) {
        const sectionCard = matchAnchor.closest('.section-card');
        if (sectionCard) sectionCard.classList.add('expanded');
        requestAnimationFrame(() => matchAnchor.scrollIntoView({ block: 'center' }));
    }

    const toggleBtn = document.getElementById('toggleRegistrations');
    if (toggleBtn) {
        toggleBtn.addEventListener('click', toggleRegistrations);
    }
    
    // Přidání event listeneru pro kontrolu statistik
    const verifyStatsBtn = document.getElementById('verifyStatsBtn');
    if (verifyStatsBtn) {
        verifyStatsBtn.addEventListener('click', verifyStats);
    }
    
    // Přidání animací pro tlačítka
    document.querySelectorAll('.btn').forEach(btn => {
        btn.addEventListener('mouseenter', function() {
            this.style.transform = 'translateY(-2px)';
        });
        btn.addEventListener('mouseleave', function() {
            this.style.transform = 'translateY(0)';
        });
    });
});

// Funkce pro hromadný unlock/lock tabulky
async function toggleBulkLock() {
    const btn = document.getElementById('bulkLockBtn');
    const selectedLiga = document.querySelector('select[name="liga"]').value;
    const selectedSeason = document.querySelector('select[name="season"]').value;
    
    if (!selectedLiga || !selectedSeason) {
        alert('Prosím vyberte ligu a sezónu.');
        return;
    }
    
    const confirmMsg = 'Opravdu chcete změnit stav zamčení tabulky pro ' + selectedLiga + ' - ' + selectedSeason + '?\\n\\nToto zamkne nebo odemkne tipování tabulky pro všechny skupiny v této lize.';
    if (!confirm(confirmMsg)) {
        return;
    }
    
    btn.disabled = true;
    btn.textContent = '🔄 Pracuji...';
    
    try {
        const csrfToken = document.querySelector('input[name="_csrf"]').value;
        const bodyParams = 'season=' + encodeURIComponent(selectedSeason) + '&liga=' + encodeURIComponent(selectedLiga) + '&_csrf=' + encodeURIComponent(csrfToken);
        const response = await fetch('/admin/toggle-bulk-lock', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: bodyParams
        });
        
        const result = await response.json();
        
        if (result.success) {
            btn.textContent = '✅ Hotovo';
            alert(result.message);
            setTimeout(function() {
                window.location.reload();
            }, 1000);
        } else {
            btn.className = 'btn btn-danger';
            btn.textContent = '❌ Chyba';
            alert('Chyba: ' + result.message);
            btn.disabled = false;
            btn.className = 'btn btn-warning';
            btn.textContent = '🔄 Hromadně zamknout/odemknout';
        }
    } catch (error) {
        btn.className = 'btn btn-danger';
        btn.textContent = '❌ Chyba';
        alert('Chyba při komunikaci se serverem: ' + error.message);
        btn.disabled = false;
        btn.className = 'btn btn-warning';
        btn.textContent = '🔄 Hromadně zamknout/odemknout';
    }
}
</script>
</html>
`;

    res.send(html);
});

// Endpoint pro přepínání registrací
router.post('/toggle-registrations', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    try {
        // CSRF kontrola
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).json({ 
                success: false, 
                message: 'Neplatný CSRF token' 
            });
        }
        
        // Načtení aktuálních nastavení
        let settings = await Settings.findAll();
        
        // Ošetření případu kdy settings neexistuje nebo je null
        if (!settings) {
            settings = {};
        }
        
        // Přepnutí stavu - pokud registrationsBlocked není definováno, použijeme false (povoleno)
        const currentBlockedState = settings.registrationsBlocked === true;
        const newBlockedState = !currentBlockedState;
        
        // Aktualizace v MongoDB
        await Settings.updateOne({}, { registrationsBlocked: newBlockedState }, { upsert: true });
        
        // Logování akce
        await logAdminAction(req.session.user, "TOGGLE_REGISTRATIONS",
            `Registrace ${newBlockedState ? 'BLOKOVÁNY' : 'POVOLENY'}`, 'admin', null, req);
        
        res.json({ 
            success: true, 
            blocked: newBlockedState,
            message: `Registrace byly úspěšně ${newBlockedState ? 'blokovány' : 'povoleny'}!`
        });
    } catch (error) {
        console.error('Chyba při přepínání registrací:', error);
        res.status(500).json({ 
            success: false, 
            message: 'Chyba serveru při změně nastavení: ' + (error.message || 'Neznámá chyba')
        });
    }
});

// Endpoint pro hromadný lock/unlock tabulky
router.post('/toggle-bulk-lock', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    try {
        // CSRF kontrola
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).json({ 
                success: false, 
                message: 'Neplatný CSRF token' 
            });
        }
        
        const { season, liga } = req.body;
        
        if (!season || !liga) {
            return res.status(400).json({
                success: false,
                message: 'Chybí sezóna nebo liga.'
            });
        }
        
        // Načtení aktuálního stavu
        const statusData = await LeagueStatus.findAll();
        const currentSeasonData = statusData?.[season] || {};
        const currentLigaData = currentSeasonData?.[liga] || {};
        const currentLockStatus = currentLigaData?.tableTipsLocked || false;
        
        // Přepnutí stavu - true (zamčeno) ↔ false (odemčeno)
        const newLockStatus = currentLockStatus !== true;
        
        // Aktualizace v MongoDB
        const updateObj = {};
        updateObj[`${season}.${liga}.tableTipsLocked`] = newLockStatus;
        
        const { getDatabase } = require('../config/database');
        const db = await getDatabase();
        const collection = db.collection('leagueStatus');
        
        await collection.updateOne(
            {},
            { $set: updateObj },
            { upsert: true }
        );
        
        // Logování akce
        await logAdminAction(req.session.user, "BULK_LOCK_TOGGLE",
            `Tabulka ${liga} - ${season}: ${newLockStatus ? 'ZAMČENO' : 'ODEMČENO'}`, 'admin', null, req);
        
        res.json({
            success: true,
            locked: newLockStatus,
            message: `Tipování tabulky pro ${liga} - ${season} bylo ${newLockStatus ? 'ZAMČENO' : 'ODEMČENO'}.`
        });
        
    } catch (error) {
        console.error('Chyba při hromadném zamykání:', error);
        res.status(500).json({
            success: false,
            message: 'Chyba serveru: ' + (error.message || 'Neznámá chyba')
        });
    }
});

router.post('/leagues', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const ligaName = req.body.name?.trim();
    if (!ligaName) return renderErrorHtml(res, "Bez názvu ligy soutěž nerozjedeš. Napiš tam něco, ty hlavo.", 400);

    // Načtení z MongoDB
    const [chosenSeason, allSeasonData] = await Promise.all([
        ChosenSeason.findAll(),
        Leagues.findAll()
    ]);
    
    const selectedSeason = chosenSeason;
    const leagues = (allSeasonData[selectedSeason] && allSeasonData[selectedSeason].leagues)
        ? allSeasonData[selectedSeason].leagues
        : [];

    const exists = leagues.some(l => l.name.toLowerCase() === ligaName.toLowerCase());
    if (exists) return renderErrorHtml(res, `Liga ${ligaName} už v rozpisu dávno je, nevymýšlej duplicity.`, 400);

    const multiGroup = req.body.multiGroup === 'on';
    const groupCount = multiGroup ? parseInt(req.body.groupCount) || 1 : 1;

    const newLeague = {
        name: ligaName,
        isMultigroup: multiGroup,
        groupCount: groupCount
    };

    leagues.push(newLeague);
    
    // Uložení do MongoDB
    allSeasonData[selectedSeason].leagues = leagues;
    await Leagues.replaceAll(allSeasonData);

    await logAdminAction(req.session.user, "NOVÁ_LIGA", `Vytvořena nová liga: ${ligaName} (multigroup: ${multiGroup}, skupiny: ${groupCount})`, 'league', null, req);

    res.redirect('/admin/leagues/manage');
});

router.post('/leagues/visibility', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }

    const chosenSeason = await ChosenSeason.findAll();
    const selectedSeason = req.session.adminSeason || chosenSeason;

    let ligaNames = req.body.allowedLeagues || [];
    if (!Array.isArray(ligaNames)) ligaNames = [ligaNames];
    ligaNames = ensureFriendlyLeagueEnabled(ligaNames);

    // Načtení existujících dat
    const existingData = await AllowedLeagues.findAll() || {};

    // MIGRACE: Pokud stará data jsou ve formátu { values: [...] }, převedeme je
    if (existingData.values && Array.isArray(existingData.values)) {
        const oldLeagues = existingData.values;
        const migratedData = {};
        migratedData[chosenSeason] = oldLeagues; // Staré ligy přiřadíme k aktuální sezóně
        await AllowedLeagues.replaceAll(migratedData);
        // Použijeme nová data
        const newData = await AllowedLeagues.findAll() || {};
        newData[selectedSeason] = ligaNames;
        await AllowedLeagues.replaceAll(newData);
    } else {
        // Aktualizace pouze pro vybranou sezónu
        existingData[selectedSeason] = ligaNames;
        await AllowedLeagues.replaceAll(existingData);
    }

    await logAdminAction(req.session.user, "ZVEŘEJNĚNÍ_LIG", `Zveřejněny ligy pro sezónu ${selectedSeason}: ${ligaNames.join(', ')}`, 'admin', null, req);
    res.redirect('/admin');
})

router.get('/teams/edit/:id', requireAdmin, async (req, res) => {
    const teamId = parseInt(req.params.id);
    const teams = await Teams.findAll();
    
    const [chosenSeason, allSeasonData] = await Promise.all([
        ChosenSeason.findAll(),
        Leagues.findAll()
    ]);
    
    // NOVÉ: Použij admin sezónu pokud je nastavena, jinak chosenSeason
    const selectedSeason = req.session.adminSeason || chosenSeason;
    
    // OPRAVA: Najdi tým s daným ID v rámci aktuální sezóny
    const team = teams.find(t => t.id === teamId && t.season === selectedSeason);
    if (!team) return renderErrorHtml(res, "Tenhle tým v aktuální sezóně vůbec nehraje, asi sestoupil do pralesa.", 404);
    const leagues = (allSeasonData[selectedSeason] && allSeasonData[selectedSeason].leagues)
        ? allSeasonData[selectedSeason].leagues
        : [];

    const leaguesFromLeagues = [... new Set(leagues.map(t => t.name))];

    const teamLeagueObj = leagues.find(l => l.name === team.liga);
    const groupCount = teamLeagueObj?.isMultigroup ? teamLeagueObj.groupCount : 1;

    const groupOptions = [...Array(groupCount).keys()]
        .map(i => `<option value="${i+1}" ${team.group === i+1 ? 'selected' : ''}>Skupina ${String.fromCharCode(65+i)}</option>`)
        .join('');

    const html = `
<!DOCTYPE html>
<html lang="cs">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>Upravit tým ID ${team.id} ${team.name}</title>
  <link rel="stylesheet" href="/css/styles.css" />
  <link rel="icon" href="/images/logo.png" />
</head>
<body>
<header class="header">
  <div class="header-main">
    <div class="logo_title">
      <img height="50" src="/images/logo.png" alt="Logo" />
      <h1 id="title">Tipovačka</h1>
    </div>
    <div class="header-user">
      <a href="/" class="history-btn">← Zpět na hlavní stránku</a>
    </div>
  </div>
</header>
  </div>
</header>
<main>
  <h1>Upravit tým ${team.name} ID ${team.id}</h1>
  <img height="50" src="${team.logo ? `/logoteamu/${team.logo}` : '/images/logo.png'}" alt="Logo" />
  <form style="display: flex; flex-direction: row; gap: 10px; margin-bottom: 10px" action="/admin/teams/edit/${team.id}?_csrf=${req.session.csrfToken || ''}" method="POST" enctype="multipart/form-data">
    <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
    <label style="display: flex; flex-direction: column" for="name">Název týmu
      <input autocomplete="off" style="width: 220px" class="league-select" type="text" id="name" name="name" value="${team.name}" required />
    </label>
    <label style="display: flex; flex-direction: column" for="logo">Logo týmu
      <div style="display: flex; flex-direction: column; gap: 8px;">
        <input style="width: 220px" class="league-select" type="file" id="logo" name="logo" accept="image/*" />
        <input type="hidden" name="selectedLogo" id="selectedLogo" value="">
        <button type="button" class="btn btn-secondary" style="padding: 5px 10px; font-size: 0.85em;" onclick="openImageSelector('selectedLogo', 'logoPreview')">🖼️ Vybrat z galerie</button>
      </div>
      ${team.logo ? `<small style="color: gray;">Aktuální: ${team.logo}</small>` : ''}
      <img id="logoPreview" src="${team.logo ? `/logoteamu/${team.logo}` : ''}" style="width: 60px; height: 60px; object-fit: contain; margin-top: 5px; ${team.logo ? '' : 'display: none;'}"  alt=""/>
    </label>
    <label style="display: flex; flex-direction: column" for="liga">Liga
      <select class="league-select" id="liga" name="liga" required>
        ${leaguesFromLeagues.map(l => `<option value="${l}" ${l === team.liga ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
    </label>
    ${teamLeagueObj?.isMultigroup ? `
    <label style="display: flex; flex-direction: column" for="group">Skupina
      <select class="league-select" id="group" name="group" required>
        ${groupOptions}
      </select>
    </label>` : ''}
    <label style="display: flex; flex-direction: column" for="aliases">Alternativní názvy (pro import z Livesport)
      <input autocomplete="off" style="width: 220px" class="league-select" type="text" id="aliases" name="aliases" value="${team.aliases || ''}" placeholder="např. Vítkovice, HC Vítkovice" />
      <small style="color: gray; font-size: 0.8em;">Oddělte čárkou</small>
    </label>
    <label style="display: flex; flex-direction: row; align-items: center" for="active">
        Aktivní tým
      <input type="checkbox" id="active" name="active" ${team.active ? 'checked' : ''} />
    </label>
    <button class="action-btn edit-btn" type="submit">Uložit změny</button>
  </form>
  <form action="/admin/teams/delete/${team.id}" method="POST" style="display:inline;" onsubmit="return confirm('Opravdu smazat tým?');">
    <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
            <button type="submit" class="action-btn delete-btn">Smazat tým</button>
  </form>
  <a href="/admin" class="back-link">← Zpět na seznam týmů</a>
</main>
<script>
// Otevře popup pro výběr obrázku
function openImageSelector(hiddenInputId, previewId) {
    const popup = window.open(
        '/admin/images/selector?callback=' + hiddenInputId + '&preview=' + previewId,
        'imageSelector',
        'width=900,height=700,scrollbars=yes,resizable=yes,top=100,left=100'
    );
    
    if (!popup || popup.closed || typeof popup.closed === 'undefined') {
        alert('Popup byl zablokován. Povolte popup okna pro tento web.');
    }
}

// Posluchač pro zprávu z popup okna
window.addEventListener('message', function(event) {
    if (event.data && event.data.type === 'imageSelected') {
        const { filename, path, callbackField, previewId } = event.data;
        
        // Nastavit hidden input
        const hiddenInput = document.getElementById(callbackField);
        if (hiddenInput) {
            hiddenInput.value = filename;
        }
        
        // Zobrazit náhled
        const preview = document.getElementById(previewId);
        if (preview) {
            preview.src = path;
            preview.style.display = 'block';
        }
        
        // Vyčistit file input (pokud je vybrán existující, nový soubor se nepoužije)
        const fileInput = document.querySelector('input[type="file"][name="logo"]');
        if (fileInput) {
            fileInput.value = '';
        }
    }
});
</script>
</body>
</html>
    `;

    res.send(html);
});

router.post('/edit/:id', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const matchId = parseInt(req.params.id);
    const matches = await Matches.findAll();

    const {homeTeamId, awayTeamId, datetime, season, scoreHome, scoreAway} = req.body;


    const matchIndex = matches.findIndex(m => m.id === matchId);
    if (matchIndex === -1) return renderErrorHtml(res, "Tenhle zápas v rozpisu neexistuje – asi ho odpískali od stolu.", 404);

    const match = matches[matchIndex];
    const shouldFocusMatch = hasExistingMatchResult(match);
    const liga = match.liga;

    // 1. Zjistíme staré hodnoty PŘED úpravou
    const oldDatetime = match.datetime;
    const oldPostponed = match.postponed === true;

    // 2. Aktualizace na nové hodnoty
    match.homeTeamId = parseInt(homeTeamId);
    match.awayTeamId = parseInt(awayTeamId);
    match.datetime = datetime;
    match.season = season;
    match.isFriendly = req.body.isFriendly === 'on';
    match.isBaraz = !match.isFriendly && req.body.isBaraz === 'on';
    if (match.isBaraz && req.body.matchLiga) {
        match.liga = req.body.matchLiga;
    }
    match.isPlayoff = !match.isFriendly && req.body.isPlayoff === 'on';
    match.postponed = req.body.postponed === 'on';
    match.locked = req.body.locked === 'on';

    if (match.isFriendly) {
        delete match.bo;
    }

    if (match.isPlayoff) {
        const requestedBo = req.body.bo === undefined || req.body.bo === '' ? 1 : Number(req.body.bo);
        const currentBo = Number(match.bo);
        const standardOptions = [1, 3, 5, 7, 9];
        const isExistingLegacyOption = Number.isInteger(currentBo) && currentBo >= 1 && currentBo <= 9 && requestedBo === currentBo;
        if (!standardOptions.includes(requestedBo) && !isExistingLegacyOption) {
            return res.status(400).send('Vyberte platný formát playoff: samostatný zápas nebo BO3, BO5, BO7 či BO9.');
        }
        match.bo = requestedBo;
    } else {
        delete match.bo;
    }

    const isSeries = match.isPlayoff && match.bo > 1;

    if (isSeries) {
        for (let i = 0; i < match.bo; i++) {
            const oldGame = match.playedMatches?.[i] || {};
            const hasDecisionField = Object.prototype.hasOwnProperty.call(req.body, `match_${i}_decidedIn`);
            const selectedDecision = hasDecisionField
                ? String(req.body[`match_${i}_decidedIn`] || '')
                : (req.body[`match_${i}_ot`] === 'on' || oldGame.ot === true ? '' : DECIDED_IN.REG);
            const validationError = validateMatchResultInput({
                scoreHome: req.body[`match_${i}_home`],
                scoreAway: req.body[`match_${i}_away`],
                decidedIn: selectedDecision,
                shootoutScoreHome: req.body[`match_${i}_shootoutHome`],
                shootoutScoreAway: req.body[`match_${i}_shootoutAway`]
            }, {
                allowUndetermined: Object.keys(oldGame).length > 0 && getMatchDecision(oldGame).overtimeSplitUnavailable,
                allowTiedShootoutFinalScore: getMatchDecision(oldGame).decidedIn === DECIDED_IN.SO && oldGame.scoreHome != null && oldGame.scoreAway != null && Number(oldGame.scoreHome) === Number(oldGame.scoreAway)
            });
            if (validationError) return res.status(400).send(`Zápas série ${i + 1}: ${validationError}`);
        }
    } else {
        const hasDecisionField = Object.prototype.hasOwnProperty.call(req.body, 'decidedIn');
        const selectedDecision = hasDecisionField
            ? String(req.body.decidedIn || '')
            : (req.body.overtime === 'on' ? '' : DECIDED_IN.REG);
        const validationError = validateMatchResultInput({
            scoreHome,
            scoreAway,
            decidedIn: selectedDecision,
            shootoutScoreHome: req.body.shootoutScoreHome,
            shootoutScoreAway: req.body.shootoutScoreAway
        }, {
            allowUndetermined: !!match.result && getMatchDecision(match).overtimeSplitUnavailable,
            allowTiedShootoutFinalScore: !!match.result && getMatchDecision(match).decidedIn === DECIDED_IN.SO && match.result.scoreHome != null && match.result.scoreAway != null && Number(match.result.scoreHome) === Number(match.result.scoreAway)
        });
        if (validationError) return res.status(400).send(validationError);
    }

    if (match.locked) {
        await removeTipsForDeletedMatch(matchId);
    }

    // --- ULOŽÍME SI STARÝ POČET ODEHRANÝCH ZÁPASŮ ---
    const oldPlayedCount = (match.isPlayoff && match.playedMatches) ? match.playedMatches.length : 0;
    const oldPlayedMatches = Array.isArray(match.playedMatches) ? match.playedMatches : [];

    if (isSeries) {
        match.playedMatches = [];
        let seriesHomeWins = 0;
        let seriesAwayWins = 0;
        const requiredWins = Math.ceil(match.bo / 2);

        for (let i = 0; i < match.bo; i++) {
            const h = req.body[`match_${i}_home`];
            const a = req.body[`match_${i}_away`];
            const swap = req.body[`match_${i}_swap`] === 'true';

            if (h !== '' && a !== '' && h !== undefined && a !== undefined) {
                const sH = Number(h);
                const sA = Number(a);
                if (!Number.isInteger(sH) || sH < 0 || !Number.isInteger(sA) || sA < 0) {
                    return res.status(400).send('Skóre zápasů série musí být nezáporná celá čísla.');
                }
                const oldGame = oldPlayedMatches[i] || {};
                const hasDecisionField = Object.prototype.hasOwnProperty.call(req.body, `match_${i}_decidedIn`);
                const selectedDecision = hasDecisionField
                    ? String(req.body[`match_${i}_decidedIn`] || '')
                    : (req.body[`match_${i}_ot`] === 'on' || oldGame.ot === true ? '' : DECIDED_IN.REG);
                const gameResult = { scoreHome: sH, scoreAway: sA, sideSwap: swap };
                let playedMatch;
                if (selectedDecision) {
                    try {
                        playedMatch = {
                            ...normalizeResultForStorage({
                                ...gameResult,
                                decidedIn: selectedDecision,
                                shootoutScoreHome: req.body[`match_${i}_shootoutHome`],
                                shootoutScoreAway: req.body[`match_${i}_shootoutAway`]
                            }),
                            sideSwap: swap
                        };
                    } catch (error) {
                        return res.status(400).send(`Zápas série ${i + 1}: ${error.message}`);
                    }
                } else {
                    playedMatch = {
                        ...gameResult,
                        decidedIn: null,
                        overtimeSplitUnavailable: true
                    };
                    if (typeof oldGame.ot === 'boolean') playedMatch.ot = oldGame.ot;
                    else if (req.body[`match_${i}_ot`] === 'on') playedMatch.ot = true;
                }
                match.playedMatches.push(playedMatch);

                const winner = getWinnerSide(playedMatch, sH, sA);
                if (winner === 'home') seriesHomeWins++;
                else if (winner === 'away') seriesAwayWins++;
            }
        }

        // Vyhodnocení série pouze v případě dosažení potřebného počtu výher
        if (seriesHomeWins >= requiredWins || seriesAwayWins >= requiredWins) {
            const oldResult = match.result;
            match.result = {
                scoreHome: seriesHomeWins,
                scoreAway: seriesAwayWins,
                winner: seriesHomeWins > seriesAwayWins ? 'home' : 'away'
            };
            // Logování přidání výsledku playoff série
            if (!oldResult) {
                await logAdminAction(req.session.user, "VÝSLEDEK_PLAYOFF_SÉRIE", `Přidán výsledek playoff série ID ${matchId}: ${seriesHomeWins}:${seriesAwayWins} (${match.liga})`, 'match', matchId, req, 'info', true);
            }
        } else {
            delete match.result; // Série ještě neskončila

            // --- ODESLÁNÍ PRŮBĚŽNÉHO STAVU SÉRIE ---
            if (match.playedMatches.length > oldPlayedCount) {
                const lastM = match.playedMatches[match.playedMatches.length - 1];
                await notif.notifySeriesProgress(match, match.playedMatches.length, lastM.scoreHome, lastM.scoreAway, lastM.decidedIn || lastM.ot, seriesHomeWins, seriesAwayWins, match.playedMatches);
            }
        }
    } else {
        // --- OPRAVA: ZDE CHYBĚLO ULOŽENÍ VÝSLEDKU BĚŽNÉHO ZÁPASU ---
        if (scoreHome !== '' && scoreAway !== '' && scoreHome !== undefined && scoreAway !== undefined) {
            // PŘIDÁNO: Načtení sideSwap pro BO1 zápasy (pro správné vyhodnocení tipů)
            const sideSwap = req.body.sideSwap === 'true' || req.body.sideSwap === 'on';
            const scoreH = Number(scoreHome);
            const scoreA = Number(scoreAway);
            if (!Number.isInteger(scoreH) || scoreH < 0 || !Number.isInteger(scoreA) || scoreA < 0) {
                return res.status(400).send('Skóre musí být nezáporná celá čísla.');
            }
            const oldResult = match.result;
            const hasDecisionField = Object.prototype.hasOwnProperty.call(req.body, 'decidedIn');
            const selectedDecision = hasDecisionField
                ? String(req.body.decidedIn || '')
                : (req.body.overtime === 'on' ? '' : DECIDED_IN.REG);
            const shootoutScoreHome = Number(req.body.shootoutScoreHome);
            const shootoutScoreAway = Number(req.body.shootoutScoreAway);
            const winner = scoreH > scoreA
                ? 'home'
                : scoreA > scoreH
                    ? 'away'
                    : selectedDecision === DECIDED_IN.SO && Number.isInteger(shootoutScoreHome) && Number.isInteger(shootoutScoreAway) && shootoutScoreHome !== shootoutScoreAway
                        ? (shootoutScoreHome > shootoutScoreAway ? 'home' : 'away')
                        : oldResult?.winner;
            const result = {
                ...(oldResult || {}),
                scoreHome: scoreH,
                scoreAway: scoreA,
                sideSwap: sideSwap,
                ...(winner ? { winner } : {})
            };
            if (selectedDecision) {
                try {
                    match.result = normalizeResultForStorage({
                        ...result,
                        decidedIn: selectedDecision,
                        shootoutScoreHome: req.body.shootoutScoreHome,
                        shootoutScoreAway: req.body.shootoutScoreAway
                    });
                } catch (error) {
                    return res.status(400).send(error.message);
                }
            } else {
                match.result = {
                    ...result,
                    decidedIn: null,
                    overtimeSplitUnavailable: true
                };
                if (typeof oldResult?.ot === 'boolean') match.result.ot = oldResult.ot;
                else if (req.body.overtime === 'on') match.result.ot = true;
                else delete match.result.ot;
            }
            // Logování přidání výsledku běžného zápasu
            if (!oldResult) {
                const decisionLabel = match.result.decidedIn === DECIDED_IN.OT
                    ? ' (prodloužení)'
                    : match.result.decidedIn === DECIDED_IN.SO
                        ? ' (nájezdy)'
                        : '';
                await logAdminAction(req.session.user, "VÝSLEDEK_ZÁPASU", `Přidán výsledek zápasu ID ${matchId}: ${scoreH}:${scoreA} (${match.liga})${decisionLabel}`, 'match', matchId, req, 'info', true);
            }
        } else {
            delete match.result;
        }
    }

    // Uložení do MongoDB
    await Matches.replaceAll(matches);

    // Automatická kontrola playoff podle locked pozic
    await checkAndCreatePlayoffMatches(match.season, match.liga);
    await checkAndPropagateWinners(match.season, match.liga);

    // 3. NOTIFIKAČNÍ DETEKTIV - Kontrola změn (Pokud NENÍ zadaný výsledek)
    if (!match.result) {
        let changes = [];

        if (oldDatetime !== match.datetime) {
            const [datePart, timePart] = match.datetime.split('T');
            const [year, month, day] = datePart.split('-');
            const hezkyCas = `${day}. ${month}. ${year} v ${timePart}`;
            changes.push(`Nový čas: ${hezkyCas}`);
        }

        if (!oldPostponed && match.postponed) {
            changes.push('Zápas byl odložen');
        } else if (oldPostponed && !match.postponed) {
            changes.push('Zápas již není odložen');
        }

        if (changes.length > 0) {
            await notif.notifyMatchUpdate(match.id, changes.join(' | '));
        }
    }

    try {
        if (season && liga) {
            await updateTeamsPoints(matches);
            await evaluateAndAssignPoints(liga, matches[matchIndex].season);
            await evaluateRegularSeasonTable(season, liga);

            // 4. Odeslání výsledku (POUZE pokud má zápas výsledek)
            if (match.result) {
                // --- OPRAVA: POSÍLÁME ULOŽENÝ VÝSLEDEK, NIKOLIV SUROVÁ DATA Z FORMULÁŘE ---
                await notif.notifyResult(matchId, match.result.scoreHome, match.result.scoreAway);
            }
        }
    } catch (err) {
        console.error("Chyba při přepočtech, nebyla odeslána sezóna nebo liga", err);
    }

    await logAdminAction(req.session.user, "ÚPRAVA_ZÁPASU", `Upraven zápas ID: ${matchId} (Liga: ${match.liga})`, 'match', matchId, req);
    res.redirect(buildAdminMatchRedirect(match, shouldFocusMatch));
});

router.get('/new/match', requireAdmin, async (req, res) => {
    const chosenSeason = await ChosenSeason.findAll();
    const teams = (await Teams.findAll()).filter(t => t.active === true && t.season === chosenSeason);
    const matches = await Matches.findAll();
    const leagues = await Leagues.findAll();

    const seasonsFromTeams = teams.map(t => t.season).filter(Boolean);
    const seasonsFromMatches = matches.map(m => m.season).filter(Boolean);

    const knownSeasons = [...seasonsFromTeams, ...seasonsFromMatches];
    const currentYear = new Date().getFullYear();
    const futureSeasons = await generateSeasonRange(currentYear, 10);

    const allSeasons = [...new Set([...futureSeasons, ...knownSeasons])];
    allSeasons.sort((a, b) => {
        const [a1, a2] = a.split('/').map(Number);
        const [b1, b2] = b.split('/').map(Number);
        return b1 - a1 || b2 - a2; // Reverse chronological order (newest first)
    });

    // 1. Získáme unikátní ligy pro filtr
    const uniqueLeagues = [...new Set(teams.map(t => t.liga))].sort();

    // Get league multigroup info
    const leaguesForSeasonData = leagues[chosenSeason]?.leagues || [];
    const leaguesInfo = uniqueLeagues.map(liga => {
        const leagueObj = leaguesForSeasonData.find(l => l.name === liga);
        return {
            name: liga,
            isMultigroup: leagueObj?.isMultigroup || false,
            groupCount: leagueObj?.groupCount || 1
        };
    });

    const html = `
        <!DOCTYPE html>
    <html lang="cs">
        <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <title>Vytvořit nový zápas</title>
        <link rel="stylesheet" href="/css/styles.css" />
        <link rel="stylesheet" href="/css/modern-design.css" />
        <link rel="icon" href="/images/logo.png">
        <script>
            // 2. Předáme data týmů z backendu do JS proměnné
            const allTeams = ${JSON.stringify(teams)};
            const leaguesInfo = ${JSON.stringify(leaguesInfo)};

            function toggleBOOptions() {
                const checkbox = document.getElementById('isPlayoff');
                const boOptions = document.getElementById('boOptions');
                if (checkbox && boOptions) boOptions.style.display = checkbox.checked ? 'flex' : 'none';
            }

            function toggleFriendlyMatch() {
                const friendly = document.getElementById('isFriendly');
                const playoff = document.getElementById('isPlayoff');
                const baraz = document.getElementById('isBarazCb');
                if (!friendly || !playoff || !baraz) return;
                if (friendly.checked) {
                    playoff.checked = false;
                    baraz.checked = false;
                }
                playoff.disabled = friendly.checked;
                baraz.disabled = friendly.checked;
                toggleBOOptions();
                toggleBarazLiga();
            }

            // 3. Funkce pro filtrování
            function filterByLeague() {
                const selectedLeague = document.getElementById('leagueFilter').value;
                document.getElementById('homeTeamId');
                document.getElementById('awayTeamId');
                const groupSelect = document.getElementById('groupFilter');
                const groupContainer = document.getElementById('groupFilterContainer');

                // Show/hide group filter based on league
                const leagueInfo = leaguesInfo.find(l => l.name === selectedLeague);
                if (leagueInfo && leagueInfo.isMultigroup) {
                    groupContainer.style.display = 'flex';
                    // Update group options
                    groupSelect.innerHTML = '<option value="">Všechny skupiny</option>';
                    for (let i = 0; i < leagueInfo.groupCount; i++) {
                        const option = document.createElement('option');
                        option.value = i + 1;
                        option.text = 'Skupina ' + String.fromCharCode(65 + i);
                        groupSelect.appendChild(option);
                    }
                } else {
                    groupContainer.style.display = 'none';
                    groupSelect.value = '';
                }

                // Trigger group filter update
                filterByGroup();
            }

            function filterByGroup() {
                const selectedLeague = document.getElementById('leagueFilter').value;
                const selectedGroup = document.getElementById('groupFilter').value;
                const homeSelect = document.getElementById('homeTeamId');
                const awaySelect = document.getElementById('awayTeamId');

                // Vyfiltrujeme týmy
                let filteredTeams = selectedLeague === 'all'
                    ? allTeams
                    : allTeams.filter(t => t.liga === selectedLeague);

                // Filter by group if selected
                if (selectedGroup) {
                    filteredTeams = filteredTeams.filter(t => t.group === parseInt(selectedGroup));
                }

                // Sort teams alphabetically
                filteredTeams.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' }));

                // Funkce pro přegenerování <option> v selectu
                const updateSelect = (selectElement) => {
                    selectElement.innerHTML = ''; // Vyčistit současné
                    filteredTeams.forEach(t => {
                        const option = document.createElement('option');
                        option.value = t.id;
                        option.text = t.liga + ' - ' + t.name;
                        selectElement.appendChild(option);
                    });
                };

                updateSelect(homeSelect);
                updateSelect(awaySelect);
            }

            function toggleBarazLiga() {
                const cb = document.getElementById('isBarazCb');
                const field = document.getElementById('barazLigaField');
                if (cb && field) {
                    field.style.display = cb.checked ? 'flex' : 'none';
                }
            }
        </script>
        </head>
        <body class="admin-management-page admin-match-page">
        <header class="header">
            <div class="header-main">
                <div class="logo_title"><img height="50" src="/images/logo.png" alt="Logo"><h1 id="title">Tipovačka</h1></div>
                <div class="header-user">
                    <a href="/admin" class="history-btn">← Zpět do administrace</a>
                </div>
            </div>
        </header>
        <main class="admin-page-shell admin-page-shell--wide">
            <div class="admin-page-heading">
                <div>
                    <span class="admin-eyebrow">Zápasy · plánování</span>
                    <h1>Vytvořit nový zápas</h1>
                    <p>Vyberte týmy a termín utkání, potom nastavte sezónu a případné speciální parametry.</p>
                </div>
                <span class="admin-season-chip">Aktuální sezóna ${chosenSeason}</span>
            </div>
            
            <div class="admin-match-filters">
                <label for="leagueFilter">Filtrovat týmy podle ligy
                <select class="league-select" id="leagueFilter" onchange="filterByLeague()">
                    <option value="all">-- Všechny ligy --</option>
                    ${uniqueLeagues.map(l => `<option value="${l}">${l}</option>`).join('')}
                </select>
                </label>
                <div id="groupFilterContainer" style="display: none;">
                    <label for="groupFilter">Skupina
                    <select class="league-select" id="groupFilter" onchange="filterByGroup()">
                    </select>
                    </label>
                </div>
            </div>

            <form class="admin-form-card admin-match-form" action="/admin/new/match" method="POST">
                <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                <label style="display: flex; flex-direction: column" for="homeTeamId">Domácí tým
                    <select class="league-select" style="width: 220px" id="homeTeamId" name="homeTeamId" required>
                        ${teams.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => `<option value="${t.id}">${t.liga} - ${t.name}</option>`).join('')}
                    </select>
                </label>
                <label style="display: flex; flex-direction: column" for="awayTeamId">Hostující tým
                    <select class="league-select" style="width: 220px" id="awayTeamId" name="awayTeamId" required>
                        ${teams.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => `<option value="${t.id}">${t.liga} - ${t.name}</option>`).join('')}
                    </select>
                </label>
                <label style="display: flex; flex-direction: column" for="datetime">Datum a čas
                    <input class="league-select" style="width: 150px" type="datetime-local" id="datetime" name="datetime" required />
                </label>
                <div class="admin-checkbox-field" style="border-left: 2px solid orangered;">
                    <label>
                        Zápas je BARÁŽ
                        <input type="checkbox" name="isBaraz" id="isBarazCb" onchange="toggleBarazLiga()" />
                    </label>
                </div>

                <div class="admin-checkbox-field">
                    <label>
                        Přátelský zápas (nezapočítá se do tabulky ani bodů týmů)
                        <input type="checkbox" name="isFriendly" id="isFriendly" onchange="toggleFriendlyMatch()" />
                    </label>
                </div>

                <div id="barazLigaField" style="display: none; flex-direction: column; align-items: center; gap: 10px;">
                    <label>Liga (Kde se baráž zobrazí)
                        <select class="league-select" name="matchLiga">
                            ${uniqueLeagues.map(l => `<option value="${l}">${l}</option>`).join('')}
                        </select>
                    </label>
                </div>
                <label style="display: flex; flex-direction: column">Sezóna
                    <select class="league-select" name="season" id="seasonSelect" required>
                        ${allSeasons.map(s => `<option value="${s}" ${s === chosenSeason ? 'selected' : ''}>${s}</option>`).join('')}
                    </select>
                </label>
                <div class="admin-checkbox-field">
                    <label>
                        Playoff zápas
                        <input type="checkbox" name="isPlayoff" id="isPlayoff" onchange="toggleBOOptions()" />
                    </label>
                    <div style="display: none; flex-direction: column; align-items: center" id="boOptions">
                            <label for="bo">Formát playoff zápasu</label>
                            <select class="league-select" name="bo" id="bo">
                                <option value="1">1 zápas · samostatné utkání (nejde o sérii)</option>
                                <option value="3">Série BO3 · nejvýše 3 zápasy, do 2 výher</option>
                                <option value="5">Série BO5 · nejvýše 5 zápasů, do 3 výher</option>
                                <option value="7">Série BO7 · nejvýše 7 zápasů, do 4 výher</option>
                                <option value="9">Série BO9 · nejvýše 9 zápasů, do 5 výher</option>
                            </select>
                            <small>Samostatný zápas se zadává jako jeden výsledek; série skládá výsledky jednotlivých utkání.</small>
                    </div>
                    <label class="admin-checkbox-field">
                    Manuálně uzamčeno pro tipování
                    <input type="checkbox" name="locked" id="locked" />
                    </label>
                </div>
                <button class="action-btn btn" type="submit">Vytvořit zápas</button>

            </form>
            <a href="/admin" class="admin-bottom-link">← Zpět na přehled administrace</a>
        </main>
    </body>
</html>
    `;

    res.send(html);
});

router.post('/new/match', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { homeTeamId, awayTeamId, datetime, season, isPlayoff, bo, locked, matchLiga, isBaraz, isFriendly } = req.body;

    let matches = await Matches.findAll();
    const teams = (await Teams.findAll()).filter(t => t.active === true && t.season === season);
    const homeTeam = teams.find(t => t.id === parseInt(homeTeamId));
    const awayTeam = teams.find(t => t.id === parseInt(awayTeamId));

    // Pokud to NENÍ baráž, automaticky zjistíme ligu podle týmů
    let defaultLiga = 'Přátelský zápas';
    if (homeTeam && awayTeam && homeTeam.liga === awayTeam.liga) {
        defaultLiga = homeTeam.liga;
    }

    // Pokud to JE baráž a admin vybral ligu, použijeme ji, jinak použijeme default
    const isFriendlyBool = isFriendly === 'on';
    const isBarazBool = !isFriendlyBool && isBaraz === 'on';
    const finalLiga = (isBarazBool && matchLiga) ? matchLiga : defaultLiga;
    const isPlayoffMatch = !isFriendlyBool && isPlayoff === 'on';
    const playoffBO = bo === undefined || bo === '' ? 1 : Number(bo);
    if (isPlayoffMatch && ![1, 3, 5, 7, 9].includes(playoffBO)) {
        return res.status(400).send('Vyberte platný formát playoff: samostatný zápas nebo BO3, BO5, BO7 či BO9.');
    }

    const maxId = matches.reduce((max, m) => Math.max(max, m.id), 0);
    const newMatch = {
        id: maxId + 1,
        homeTeamId: parseInt(homeTeamId),
        awayTeamId: parseInt(awayTeamId),
        datetime,
        liga: finalLiga,
        season,
        isFriendly: isFriendlyBool,
        isPlayoff: isPlayoffMatch,
        isBaraz: isBarazBool,
        locked: locked === 'on'
    };
    // ... zbytek kódu zůstává stejný ...

    if (newMatch.isPlayoff) newMatch.bo = playoffBO;

    matches.push(newMatch);
    await notif.notifyNewMatches();
    
    // Uložení do MongoDB
    await Matches.replaceAll(matches);

    // Automatická kontrola playoff podle locked pozic
    if (!isFriendlyBool) {
        await checkAndCreatePlayoffMatches(season, finalLiga);
        await checkAndPropagateWinners(season, finalLiga);
    }
    
    await logAdminAction(req.session.user, "NOVÝ_ZÁPAS", `Vytvořen nový zápas: ${homeTeam.name} vs ${awayTeam.name} (${finalLiga}, ${season}) - Přátelský: ${isFriendlyBool}, Playoff: ${newMatch.isPlayoff}, BO: ${bo || 'N/A'}, Locked: ${locked === 'on'}, Baráž: ${isBarazBool}`, 'match', newMatch.id, req, 'info', true);
    res.redirect(`/admin?liga=${encodeURIComponent(finalLiga)}&season=${encodeURIComponent(season)}`);
});


router.get('/new/team', requireAdmin, async (req, res) => {
    const selectedSeason = await ChosenSeason.findAll();
    // pre-action-league-update: Záchranný snapshot před úpravou ligy
    try {
        await createLocalSnapshot('pre-action', 'league_update_' + (selectedSeason || 'league'), req.session.user);
    } catch (e) { console.error('Chyba při tvorbě pre-action snapshotu:', e.message); }

    const allSeasonData = await Leagues.findAll();
    const leagues = (allSeasonData[selectedSeason] && allSeasonData[selectedSeason].leagues)
        ? allSeasonData[selectedSeason].leagues
        : [];
    const leagueOptions = leagues.map(l => `<option value="${l.name}">${l.name}</option>`).join('');

    const groupOptions = '';

    res.send(`
    <!DOCTYPE html>
    <html lang="cs">
    <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <title>Vytvořit nový tým</title>
        <link rel="stylesheet" href="/css/styles.css" />
        <link rel="stylesheet" href="/css/modern-design.css" />
        <link rel="icon" href="/images/logo.png">
    </head>
    <body class="admin-management-page admin-team-page">
    <header class="header">
        <div class="header-main">
            <div class="logo_title"><img class="image_logo" src="/images/logo.png" alt="Logo"><h1 id="title">Tipovačka</h1></div>
            <div class="header-user">
                <a href="/admin" class="history-btn">← Zpět do administrace</a>
            </div>
        </div>
    </header>
    <main class="admin-page-shell">
    <div class="admin-page-heading">
      <div>
        <span class="admin-eyebrow">Soupiska · nový záznam</span>
        <h1>Vytvořit nový tým</h1>
        <p>Doplňte název, ligu a skupinu. Logo můžete nahrát ze zařízení nebo vybrat z galerie.</p>
      </div>
      <span class="admin-season-chip">Sezóna ${selectedSeason}</span>
    </div>
    <form class="admin-form-card admin-team-form" method="POST" action="/admin/new/team?_csrf=${req.session.csrfToken || ''}" enctype="multipart/form-data">
      <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
      <label style="display: flex; flex-direction: column;">Název týmu: <input style="width: 220px" class="league-select" autocomplete="off" type="text" name="name" required></label>
      <label style="display: flex; flex-direction: column;">Logo týmu:
        <div style="display: flex; flex-direction: column; gap: 8px;">
          <input style="width: 220px" class="league-select" type="file" name="logo" accept="image/*" id="logoFile">
          <input type="hidden" name="selectedLogo" id="selectedLogoNew" value="">
          <button type="button" class="btn" style="background: #666; padding: 5px 10px; font-size: 0.85em; width: 220px;" onclick="openImageSelector('selectedLogoNew', 'logoPreviewNew')">🖼️ Vybrat z galerie</button>
        </div>
        <img id="logoPreviewNew" src="" style="width: 60px; height: 60px; object-fit: contain; margin-top: 5px; display: none;"  alt=""/>
      </label>
      <label style="display: flex; flex-direction: column;">Liga:
        <select class="league-select" style="width: 220px" name="liga" id="ligaSelect" required>
            ${leagueOptions}
        </select>
     </label>
     <label style="display: flex; flex-direction: column;">Skupina:
        <select class="league-select" style="width: 220px" name="group" id="groupSelect">
            ${groupOptions}
        </select>
    </label>
    <label style="display: flex; flex-direction: column;">Alternativní názvy (pro import z Livesport):
      <input style="width: 220px" class="league-select" autocomplete="off" type="text" name="aliases" placeholder="např. Vítkovice, HC Vítkovice">
      <small style="color: gray; font-size: 0.8em;">Oddělte čárkou</small>
    </label>
    <label class="admin-checkbox-field">Aktivní tým <input type="checkbox" name="active" checked></label>
    <button class="action-btn btn" type="submit">Vytvořit tým</button>
    </form>
    <a href="/admin" class="admin-bottom-link">← Zpět na přehled administrace</a>
    </main>
    </body>
    <script>
    const leagues = ${JSON.stringify(leagues)};
    const ligaSelect = document.getElementById('ligaSelect');
    const groupSelect = document.getElementById('groupSelect');

    function updateGroups() {
        const selectedName = ligaSelect.value;
        const selectedLeague = leagues.find(l => l.name === selectedName);
        const count = selectedLeague?.groupCount || 1;

        groupSelect.innerHTML = '';
        for (let i = 0; i < count; i++) {
            const option = document.createElement('option');
            option.value = String(i + 1);
            option.textContent = 'Skupina ' + String.fromCharCode(65 + i);
            groupSelect.appendChild(option);
        }
    }
    updateGroups();
    ligaSelect.addEventListener('change', updateGroups);
    
    // Otevře popup pro výběr obrázku
    function openImageSelector(hiddenInputId, previewId) {
        const popup = window.open(
            '/admin/images/selector?callback=' + hiddenInputId + '&preview=' + previewId,
            'imageSelector',
            'width=900,height=700,scrollbars=yes,resizable=yes,top=100,left=100'
        );
        
        if (!popup || popup.closed || typeof popup.closed === 'undefined') {
            alert('Popup byl zablokován. Povolte popup okna pro tento web.');
        }
    }
    
    // Posluchač pro zprávu z popup okna
    window.addEventListener('message', function(event) {
        if (event.data && event.data.type === 'imageSelected') {
            const { filename, path, callbackField, previewId } = event.data;
            
            // Nastavit hidden input
            const hiddenInput = document.getElementById(callbackField);
            if (hiddenInput) {
                hiddenInput.value = filename;
            }
            
            // Zobrazit náhled
            const preview = document.getElementById(previewId);
            if (preview) {
                preview.src = path;
                preview.style.display = 'block';
            }
            
            // Vyčistit file input (pokud je vybrán existující, nový soubor se nepoužije)
            const fileInput = document.getElementById('logoFile');
            if (fileInput) {
                fileInput.value = '';
            }
        }
    });
    </script>
    </html>
  `);
});

router.post('/new/team', express.urlencoded({ extended: true }), requireAdmin, upload.single('logo'), async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const teams = await Teams.findAll();
    let {name, liga, active, aliases} = req.body;
    active = active === 'on';

    const inputName = name.trim().toLowerCase();
    const inputLiga = liga.trim().toLowerCase();
    const logoFilename = req.file ? req.file.filename : (req.body.selectedLogo || '');

    const exists = teams.some(team =>
        team.name.trim().toLowerCase() === inputName &&
        team.liga.trim().toLowerCase() === inputLiga
    );

    if (exists) {
        return renderErrorHtml(res, `Tým <strong>${name}</strong> už na soupisce ligy <strong>${liga}</strong> dávno je.`, 400);
    }

    // NOVÉ: Použij admin sezónu pokud je nastavena, jinak chosenSeason
    const chosenSeason = await ChosenSeason.findAll();
    const selectedSeason = req.session.adminSeason || chosenSeason;

    // Zpracování aliasů - rozdělení podle čárky a očištění
    const aliasesArray = aliases
        ? aliases.split(',').map(a => a.trim()).filter(a => a.length > 0)
        : [];

    const newTeam = {
        id: teams.length > 0 ? Math.max(...teams.map(t => t.id)) + 1 : 1,
        name: name.trim(),
        liga: liga.trim(),
        active,
        season: selectedSeason,
        group: parseInt(req.body.group),
        stats: {},
        logo: logoFilename, // Uložíme název souboru do JSONu
        aliases: aliasesArray // Uložíme pole alternativních názvů
    };

    teams.push(newTeam);

    // Uložení do MongoDB
    await Teams.replaceAll(teams);
    
    await logAdminAction(req.session.user, "NOVÝ_TÝM", `Vytvořen nový tým: ${name} (${liga})`, 'team', null, req);
    res.redirect('/admin');
});

router.get('/edit/:id', requireAdmin, async (req, res) => {
    const matchId = parseInt(req.params.id);
    const [matches, storedTeams] = await Promise.all([Matches.findAll(), Teams.findAll()]);
    const match = matches.find(m => m.id === matchId);
    if (!match) return renderErrorHtml(res, "Tenhle zápas v rozpisu neexistuje – asi ho odpískali od stolu.", 404);

    const seasonsFromTeams = storedTeams.map(t => t.season).filter(Boolean);
    const seasonsFromMatches = matches.map(m => m.season).filter(Boolean);
    const allSeasons = [...new Set([...seasonsFromTeams, ...seasonsFromMatches])];
    let selectedSeason = match.season ?? '';
    const uniqueLeagues = [...new Set(storedTeams.map(t => t.liga).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'cs', { sensitivity: 'base' }));
    if (match.liga && !uniqueLeagues.includes(match.liga)) uniqueLeagues.push(match.liga);
    allSeasons.sort((a, b) => {
        const [a1, a2] = a.split('/').map(Number);
        const [b1, b2] = b.split('/').map(Number);
        return b1 - a1 || b2 - a2; // Reverse chronological order (newest first)
    });
    if (!selectedSeason && allSeasons[0]) selectedSeason = allSeasons[0];
    if (selectedSeason && !allSeasons.includes(selectedSeason)) allSeasons.unshift(selectedSeason);
    const teamsForMatchSeason = getMatchEditTeamOptions(storedTeams, match, selectedSeason);

    const resultHome = match.result?.scoreHome ?? '';
    const resultAway = match.result?.scoreAway ?? '';
    const storedDecision = match.result ? getMatchDecision(match).decidedIn : DECIDED_IN.REG;
    const selectedDecision = storedDecision || '';
    const allowUndeterminedResult = !!match.result && getMatchDecision(match).overtimeSplitUnavailable;
    const editDateTime = String(match.datetime || '').slice(0, 16);
    const editTeamData = JSON.stringify(storedTeams.map(team => ({
        id: team.id,
        name: team.name,
        liga: team.liga,
        season: team.season,
        active: team.active === true
    }))).replace(/</g, '\\u003c');
    const buildInitialTeamOptions = selectedTeamId => teamsForMatchSeason
        .filter(team => match.isBaraz || team.liga === match.liga || String(team.id) === String(selectedTeamId))
        .sort((a, b) => String(a.name).localeCompare(String(b.name), 'cs', { sensitivity: 'base' }))
        .map(team => `<option value="${escapeHtml(String(team.id))}" ${String(team.id) === String(selectedTeamId) ? 'selected' : ''}>${escapeHtml(String(team.name ?? ''))}${String(team.season ?? '') !== String(selectedSeason) ? ` (${escapeHtml(String(team.season ?? ''))})` : ''}</option>`)
        .join('');
    const adminListHref = `/admin?liga=${encodeURIComponent(match.liga || '')}&season=${encodeURIComponent(match.season || '')}#match-${match.id}`;

    const playoffBoChoices = [
        { value: 1, label: '1 zápas · samostatné utkání (nejde o sérii)' },
        { value: 3, label: 'Série BO3 · nejvýše 3 zápasy, do 2 výher' },
        { value: 5, label: 'Série BO5 · nejvýše 5 zápasů, do 3 výher' },
        { value: 7, label: 'Série BO7 · nejvýše 7 zápasů, do 4 výher' },
        { value: 9, label: 'Série BO9 · nejvýše 9 zápasů, do 5 výher' }
    ];
    const currentBo = Number(match.bo);
    const selectedBo = Number.isInteger(currentBo) && currentBo >= 1 && currentBo <= 9 ? currentBo : 1;
    const currentBoIsLegacy = Number.isInteger(currentBo) && currentBo >= 1 && currentBo <= 9 &&
        !playoffBoChoices.some(choice => choice.value === currentBo);
    const legacyBoOption = currentBoIsLegacy
        ? `<option value="${selectedBo}" selected>Dosavadní délka série BO${selectedBo} (nestandardní)</option>`
        : '';
    const isSeries = match.isPlayoff && match.bo > 1;
    const matchInputs = `<section id="series-score-fields" class="match-edit-card" ${isSeries ? '' : 'hidden'} aria-labelledby="series-heading">
      <div class="match-edit-card-heading"><div><h2 id="series-heading">Jednotlivá utkání série</h2><p>Výsledek celé série se po uložení dopočítá automaticky.</p></div></div>
      <div class="match-edit-help">U nájezdů zadejte konečné skóre zápasu a počet proměněných nájezdů zvlášť, například 4:3 a nájezdy 2:1.</div>
      <nav class="series-game-nav" aria-label="Vybrat utkání série">${Array.from({ length: 9 }, (_, i) => `<button type="button" class="match-edit-button series-game-tab" data-series-game="${i}" aria-label="Utkání série ${i + 1}" aria-pressed="${i === 0}" ${i < (match.bo || 1) ? '' : 'hidden'}>${i + 1}</button>`).join('')}</nav>
      <div class="series-match-list">${Array.from({ length: 9 }, (_, i) => {
        const mResult = match.playedMatches && match.playedMatches[i] ? match.playedMatches[i] : {};
        const isSwapped = mResult.sideSwap === true;
        const gameDecision = Object.prototype.hasOwnProperty.call(mResult, 'decidedIn')
            ? (mResult.decidedIn || '')
            : (mResult.ot === true ? '' : DECIDED_IN.REG);
        const showMatch = i < (match.bo || 1);
        const allowTiedShootout = getMatchDecision(mResult).decidedIn === DECIDED_IN.SO && mResult.scoreHome != null && mResult.scoreAway != null && Number(mResult.scoreHome) === Number(mResult.scoreAway);
        return `
        <article id="match_row_${i}" class="series-game-card" data-allow-undetermined="${Object.keys(mResult).length > 0 && getMatchDecision(mResult).overtimeSplitUnavailable}" data-allow-tied-shootout="${allowTiedShootout}" ${showMatch ? '' : 'hidden'}>
          <div class="series-game-header">
            <h3><span class="series-game-number">${i + 1}</span>Utkání ${i + 1}</h3>
            <button type="button" class="match-edit-button" data-swap-sides="${i}" aria-label="Prohodit označení domácích a hostů pro utkání ${i + 1}">⇄ Prohodit strany</button>
            <input type="hidden" name="match_${i}_swap" id="match_${i}_swap" value="${isSwapped}">
          </div>
          <div class="series-game-fields">
            <label class="match-edit-field"><span id="label_home_${i}">${isSwapped ? 'Hosté (venku)' : 'Domácí (doma)'}</span>
              <input class="match-edit-control" type="number" name="match_${i}_home" value="${escapeHtml(String(mResult.scoreHome ?? ''))}" min="0" step="1" inputmode="numeric" aria-label="Skóre domácí strany, utkání ${i + 1}">
            </label>
            <label class="match-edit-field"><span id="label_away_${i}">${isSwapped ? 'Domácí (doma)' : 'Hosté (venku)'}</span>
              <input class="match-edit-control" type="number" name="match_${i}_away" value="${escapeHtml(String(mResult.scoreAway ?? ''))}" min="0" step="1" inputmode="numeric" aria-label="Skóre hostující strany, utkání ${i + 1}">
            </label>
          </div>
          <div class="series-game-controls">
            <label class="match-edit-field">Rozhodnutí zápasu
              <select class="match-edit-control" id="match_${i}_decidedIn" name="match_${i}_decidedIn">
                <option value="" ${gameDecision === '' ? 'selected' : ''}>Nerozlišeno (starší záznam)</option>
                <option value="REG" ${gameDecision === DECIDED_IN.REG ? 'selected' : ''}>Základní doba (REG)</option>
                <option value="OT" ${gameDecision === DECIDED_IN.OT ? 'selected' : ''}>Prodloužení (OT)</option>
                <option value="SO" ${gameDecision === DECIDED_IN.SO ? 'selected' : ''}>Nájezdy (SO)</option>
              </select>
            </label>
            <div id="match_${i}_shootoutScores" class="series-shootout-scores" ${gameDecision === DECIDED_IN.SO ? '' : 'hidden'}>
              <label class="match-edit-field">Nájezdy domácích<input class="match-edit-control" type="number" name="match_${i}_shootoutHome" value="${escapeHtml(String(mResult.shootoutScoreHome ?? ''))}" min="0" step="1" inputmode="numeric"></label>
              <label class="match-edit-field">Nájezdy hostů<input class="match-edit-control" type="number" name="match_${i}_shootoutAway" value="${escapeHtml(String(mResult.shootoutScoreAway ?? ''))}" min="0" step="1" inputmode="numeric"></label>
            </div>
          </div>
          <div id="match_${i}_preview" class="series-game-preview" aria-live="polite"></div>
        </article>`;
      }).join('')}</div>
    </section>`;

    const html = `
<!DOCTYPE html>
<html lang="cs">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>Upravit zápas #${match.id}</title>
  <link rel="stylesheet" href="/css/styles.css" />
  <link rel="stylesheet" href="/css/modern-design.css" />
  <link rel="icon" href="/images/logo.png">
  <script>
    function toggleBOInput() {
        const checkbox = document.getElementById('isPlayoff');
        const boField = document.getElementById('boField');
        const boInput = document.getElementById('bo');
        
        const normalScore = document.getElementById('normal-score-fields');
        const seriesScore = document.getElementById('series-score-fields');
        const seriesInfo = document.getElementById('series-info');

        if (checkbox && boField) {
            const isPlayoff = checkbox.checked;
            boField.style.display = isPlayoff ? 'block' : 'none';
            
            const boValue = parseInt(boInput.value) || 1;
            if (isPlayoff && boValue > 1) {
                if (normalScore) normalScore.style.display = 'none';
                if (seriesInfo) seriesInfo.style.display = 'block';
                if (seriesScore) {
                    seriesScore.style.display = 'block';
                    for(let i = 0; i < 9; i++) {
                        const matchDiv = document.getElementById('match_row_' + i);
                        if (matchDiv) {
                            matchDiv.style.display = i < boValue ? 'block' : 'none';
                        }
                    }
                }
            } else {
                if (normalScore) normalScore.style.display = 'block';
                if (seriesInfo) seriesInfo.style.display = 'none';
                if (seriesScore) seriesScore.style.display = 'none';
            }
        }
    }
    function toggleShootoutScores() {
        const decision = document.getElementById('decidedIn');
        const scores = document.getElementById('shootout-score-fields');
        if (decision && scores) scores.style.display = decision.value === 'SO' ? 'flex' : 'none';
    }
    function toggleFriendlyMatchEdit() {
        const friendly = document.getElementById('isFriendlyEdit');
        const playoff = document.getElementById('isPlayoff');
        const baraz = document.getElementById('isBarazCbEdit');
        if (!friendly || !playoff || !baraz) return;
        if (friendly.checked) {
            playoff.checked = false;
            baraz.checked = false;
        }
        playoff.disabled = friendly.checked;
        baraz.disabled = friendly.checked;
        toggleBOInput();
        toggleBarazLigaEdit();
    }
    window.addEventListener('DOMContentLoaded', () => {
        const friendlyCheckbox = document.getElementById('isFriendlyEdit');
        if (friendlyCheckbox) {
            friendlyCheckbox.addEventListener('change', toggleFriendlyMatchEdit);
            toggleFriendlyMatchEdit();
        }
        if (document.body.classList.contains('match-edit-page')) return;
        toggleBOInput();
        toggleShootoutScores();
        const boInput = document.getElementById('bo');
        if (boInput) boInput.addEventListener('input', toggleBOInput);
        const isPlayoffCb = document.getElementById('isPlayoff');
        if (isPlayoffCb) isPlayoffCb.addEventListener('change', toggleBOInput);

        const form = document.getElementById('edit-match-form');
        const validationMessage = document.getElementById('result-validation-error');
        if (form) {
            form.addEventListener('submit', event => {
                const isSeries = document.getElementById('isPlayoff').checked && Number(document.getElementById('bo').value) > 1;
                let error = null;
                if (isSeries) {
                    const seriesLength = Math.min(Number(document.getElementById('bo').value), 9);
                    for (let i = 0; i < seriesLength; i++) {
                        const row = document.getElementById('match_row_' + i);
                        error = getResultValidationError(
                            form.elements.namedItem('match_' + i + '_home').value,
                            form.elements.namedItem('match_' + i + '_away').value,
                            document.getElementById('match_' + i + '_decidedIn').value,
                            form.elements.namedItem('match_' + i + '_shootoutHome').value,
                            form.elements.namedItem('match_' + i + '_shootoutAway').value,
                            row.dataset.allowUndetermined === 'true',
                            row.dataset.allowTiedShootout === 'true'
                        );
                        if (error) break;
                    }
                } else {
                    error = getResultValidationError(
                        document.getElementById('scoreHome').value,
                        document.getElementById('scoreAway').value,
                        document.getElementById('decidedIn').value,
                        document.getElementById('shootoutScoreHome').value,
                        document.getElementById('shootoutScoreAway').value,
                        form.dataset.allowUndetermined === 'true',
                        form.dataset.allowTiedShootout === 'true'
                    );
                }

                if (error) {
                    event.preventDefault();
                    validationMessage.textContent = error;
                    validationMessage.hidden = false;
                    validationMessage.scrollIntoView({ behavior: 'smooth', block: 'center' });
                } else {
                    validationMessage.hidden = true;
                    validationMessage.textContent = '';
                }
            });
        }
    });
    
    function toggleBarazLigaEdit() {
        const cb = document.getElementById('isBarazCbEdit');
        const field = document.getElementById('barazLigaFieldEdit');
        if (cb && field) {
            field.style.display = cb.checked ? 'flex' : 'none';
        }
    }
    // Hledej v admin.js funkci toggleBarazLigaEdit() a pod ni vlož toto:
    function swapSides(idx) {
        const swapInput = document.getElementById('match_' + idx + '_swap');
        const labelHome = document.getElementById('label_home_' + idx);
        const labelAway = document.getElementById('label_away_' + idx);

        const isSwapped = swapInput.value === 'true';
        if (isSwapped) {
            swapInput.value = 'false';
            labelHome.innerText = 'Domácí (doma):'; labelHome.style.color = '#00ff00';
            labelAway.innerText = 'Hosté (venku):'; labelAway.style.color = '#888';
        } else {
            swapInput.value = 'true';
            labelHome.innerText = 'Hosté (venku):'; labelHome.style.color = '#888';
            labelAway.innerText = 'Domácí (doma):'; labelAway.style.color = '#00ff00';
        }
    }
    function toggleSeriesShootout(idx) {
        const decision = document.getElementById('match_' + idx + '_decidedIn');
        const scores = document.getElementById('match_' + idx + '_shootoutScores');
        if (decision && scores) scores.style.display = decision.value === 'SO' ? 'flex' : 'none';
    }
    function getResultValidationError(scoreHomeValue, scoreAwayValue, decision, shootoutHomeValue, shootoutAwayValue, allowUndetermined, allowTiedShootoutFinalScore) {
        const homeProvided = scoreHomeValue !== '' && scoreHomeValue != null;
        const awayProvided = scoreAwayValue !== '' && scoreAwayValue != null;
        if (!homeProvided && !awayProvided) return null;
        if (!homeProvided || !awayProvided) return 'Vyplňte skóre domácích i hostů, nebo obě pole nechte prázdná.';

        const scoreHome = Number(scoreHomeValue);
        const scoreAway = Number(scoreAwayValue);
        if (!Number.isInteger(scoreHome) || scoreHome < 0 || !Number.isInteger(scoreAway) || scoreAway < 0) {
            return 'Skóre musí být nezáporná celá čísla.';
        }
        if (!decision) {
            return allowUndetermined ? null : 'Vyberte, zda bylo rozhodnuto v základní době, prodloužení nebo nájezdech.';
        }
        if (!['REG', 'OT', 'SO'].includes(decision)) return 'Rozhodnutí zápasu musí být REG, OT nebo SO.';
        if (decision === 'OT' && scoreHome === scoreAway) return 'Zápas rozhodnutý v prodloužení musí mít rozdílné konečné skóre.';
        if (decision === 'SO') {
            const shootoutHomeProvided = shootoutHomeValue !== '' && shootoutHomeValue != null;
            const shootoutAwayProvided = shootoutAwayValue !== '' && shootoutAwayValue != null;
            if (!shootoutHomeProvided || !shootoutAwayProvided) return 'U nájezdů vyplňte počet proměněných nájezdů obou týmů.';

            const shootoutHome = Number(shootoutHomeValue);
            const shootoutAway = Number(shootoutAwayValue);
            if (!Number.isInteger(shootoutHome) || shootoutHome < 0 || !Number.isInteger(shootoutAway) || shootoutAway < 0) {
                return 'Počet proměněných nájezdů musí být nezáporná celá čísla.';
            }
            if (shootoutHome === shootoutAway) return 'U nájezdů musí být počet proměněných nájezdů rozdílný.';
            if (scoreHome === scoreAway && !allowTiedShootoutFinalScore) return 'Konečné skóre po nájezdech musí být rozhodnuté (např. 4:3), nikoli nerozhodné.';
            if (scoreHome !== scoreAway) {
                const matchWinner = scoreHome > scoreAway ? 'home' : 'away';
                const shootoutWinner = shootoutHome > shootoutAway ? 'home' : 'away';
                if (matchWinner !== shootoutWinner) return 'Vítěz nájezdů musí odpovídat vítězi uvedenému v konečném skóre zápasu.';
            }
        }
        return null;
    }
    </script>
</head>
<body class="match-edit-page">
<header class="header match-edit-header">
  <div class="header-main">
    <div class="logo_title"><img height="50" src="/images/logo.png" alt="Logo"><h1 id="title">Tipovačka</h1></div>
    <div class="header-user">
      <a href="${adminListHref}" class="history-btn">← Správa zápasů</a>
    </div>
  </div>
</header>
<main class="match-edit-main">
  <div class="match-edit-intro">
    <div>
      <h1>Upravit zápas <span>#${match.id}</span></h1>
      <p>Změny výsledku, termínu a nastavení utkání.</p>
      <div class="match-edit-badges">
        <span class="match-edit-badge is-highlighted">${escapeHtml(match.liga || 'Bez ligy')}</span>
        <span class="match-edit-badge">Sezóna ${escapeHtml(selectedSeason || 'neurčena')}</span>
        <span class="match-edit-badge">${isFriendlyMatch(match) ? 'Přátelský zápas' : match.isPlayoff ? 'Playoff' : 'Základní část'}</span>
      </div>
    </div>
    <button class="match-edit-button" type="button" data-open-result-help>Nápověda k výsledku</button>
  </div>

  <form id="edit-match-form" class="match-edit-form" action="/admin/edit/${match.id}" method="POST" data-league="${escapeHtml(match.liga || '')}" data-allow-undetermined="${allowUndeterminedResult}" data-allow-tied-shootout="${!!match.result && getMatchDecision(match).decidedIn === DECIDED_IN.SO && match.result.scoreHome != null && match.result.scoreAway != null && Number(match.result.scoreHome) === Number(match.result.scoreAway)}">
    <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
    <section class="match-edit-card" aria-labelledby="match-details-heading">
      <div class="match-edit-card-heading"><div><h2 id="match-details-heading">Týmy a termín</h2><p>Výběr je omezený na ligu a sezónu zápasu; změna sezóny aktualizuje nabídku týmů.</p></div></div>
      <div class="match-edit-fields match-edit-fields--teams">
        <label class="match-edit-field" for="homeTeamId">Domácí tým
          <select class="match-edit-control" id="homeTeamId" name="homeTeamId" data-initial-value="${escapeHtml(String(match.homeTeamId ?? ''))}" required><option value="" ${match.homeTeamId == null ? 'selected' : ''}>Vyberte tým</option>${buildInitialTeamOptions(match.homeTeamId)}</select>
        </label>
        <span class="match-edit-vs" aria-hidden="true">VS</span>
        <label class="match-edit-field" for="awayTeamId">Hostující tým
          <select class="match-edit-control" id="awayTeamId" name="awayTeamId" data-initial-value="${escapeHtml(String(match.awayTeamId ?? ''))}" required><option value="" ${match.awayTeamId == null ? 'selected' : ''}>Vyberte tým</option>${buildInitialTeamOptions(match.awayTeamId)}</select>
        </label>
      </div>
      <div class="match-edit-fields match-edit-inline-field">
        <label class="match-edit-field" for="datetime">Datum a čas
          <input class="match-edit-control" type="datetime-local" id="datetime" name="datetime" value="${escapeHtml(editDateTime)}" required>
        </label>
        <label class="match-edit-field" for="season">Sezóna
          <select class="match-edit-control" id="season" name="season" required>
            ${allSeasons.map(season => `<option value="${escapeHtml(season)}" ${season === selectedSeason ? 'selected' : ''}>${escapeHtml(season)}</option>`).join('')}
          </select>
        </label>
      </div>
      <div class="match-edit-toggle-list">
        <label class="match-edit-toggle" for="isFriendlyEdit"><input type="checkbox" id="isFriendlyEdit" name="isFriendly" ${isFriendlyMatch(match) ? 'checked' : ''} ${match.isPlayoff ? 'disabled' : ''}><span><strong>Přátelský zápas</strong><small>Nezapočítá se do tabulky, týmových bodů ani playoff; zobrazí se jako přátelské utkání.</small></span></label>
        <label class="match-edit-toggle" for="isBarazCbEdit"><input type="checkbox" id="isBarazCbEdit" name="isBaraz" ${match.isBaraz ? 'checked' : ''}><span><strong>Baráž</strong><small>Utkání se zobrazí v kontextu vybrané ligy.</small></span></label>
        <label class="match-edit-toggle" for="isPlayoff"><input type="checkbox" id="isPlayoff" name="isPlayoff" ${match.isPlayoff ? 'checked' : ''}><span><strong>Playoff</strong><small>Umožní nastavit sérii a její jednotlivá utkání.</small></span></label>
        <label class="match-edit-toggle" for="postponed"><input type="checkbox" id="postponed" name="postponed" ${match.postponed ? 'checked' : ''}><span><strong>Odložený zápas</strong><small>Označí zápas jako odložený.</small></span></label>
        <label class="match-edit-toggle" for="locked"><input type="checkbox" id="locked" name="locked" ${match.locked ? 'checked' : ''}><span><strong>Uzamknout tipování</strong><small>Manuální uzamčení pro tipování.</small></span></label>
      </div>
      <div id="barazLigaFieldEdit" class="match-edit-inline-field" ${match.isBaraz ? '' : 'hidden'}>
        <label class="match-edit-field" for="matchLiga">Liga, ve které se baráž zobrazí
          <select class="match-edit-control" id="matchLiga" name="matchLiga">
            ${uniqueLeagues.map(league => `<option value="${escapeHtml(league)}" ${league === match.liga ? 'selected' : ''}>${escapeHtml(league)}</option>`).join('')}
          </select>
        </label>
      </div>
      <div id="boField" class="match-edit-inline-field" ${match.isPlayoff ? '' : 'hidden'}>
        <label class="match-edit-field" for="bo">Formát playoff zápasu
          <select class="match-edit-control" id="bo" name="bo" required>
            ${legacyBoOption}
            ${playoffBoChoices.map(choice => `<option value="${choice.value}" ${choice.value === selectedBo ? 'selected' : ''}>${choice.label}</option>`).join('')}
          </select>
          <small>1 = samostatný zápas bez série. BO3/5/7/9 ukládá jednotlivá utkání a sérii ukončí po potřebném počtu výher.</small>
        </label>
      </div>
    </section>

    <section class="match-edit-card" aria-labelledby="result-heading">
      <div class="match-edit-card-heading"><div><h2 id="result-heading">Výsledek zápasu</h2><p>Pokud zápas ještě není odehraný, ponechte obě skóre prázdná.</p></div></div>
      <div id="normal-score-fields" ${isSeries ? 'hidden' : ''}>
        <div class="match-edit-score-card">
          <label class="match-edit-field" for="scoreHome">Skóre domácích
            <input class="match-edit-control" type="number" id="scoreHome" name="scoreHome" value="${escapeHtml(String(resultHome))}" min="0" step="1" inputmode="numeric">
          </label>
          <span class="match-edit-score-separator" aria-hidden="true">:</span>
          <label class="match-edit-field" for="scoreAway">Skóre hostů
            <input class="match-edit-control" type="number" id="scoreAway" name="scoreAway" value="${escapeHtml(String(resultAway))}" min="0" step="1" inputmode="numeric">
          </label>
        </div>
        <div class="match-edit-score-meta">
          <label class="match-edit-field" for="decidedIn">Rozhodnuto v
            <select class="match-edit-control" id="decidedIn" name="decidedIn">
              <option value="" ${selectedDecision === '' ? 'selected' : ''}>Nerozlišeno (starší záznam)</option>
              <option value="REG" ${selectedDecision === DECIDED_IN.REG ? 'selected' : ''}>Základní době (REG)</option>
              <option value="OT" ${selectedDecision === DECIDED_IN.OT ? 'selected' : ''}>Prodloužení (OT)</option>
              <option value="SO" ${selectedDecision === DECIDED_IN.SO ? 'selected' : ''}>Nájezdech (SO)</option>
            </select>
          </label>
          <div id="shootout-score-fields" class="shootout-score-fields" ${selectedDecision === DECIDED_IN.SO ? '' : 'hidden'}>
            <label class="match-edit-field" for="shootoutScoreHome">Nájezdy domácích
              <input class="match-edit-control" type="number" id="shootoutScoreHome" name="shootoutScoreHome" value="${escapeHtml(String(match.result?.shootoutScoreHome ?? ''))}" min="0" step="1" inputmode="numeric">
            </label>
            <label class="match-edit-field" for="shootoutScoreAway">Nájezdy hostů
              <input class="match-edit-control" type="number" id="shootoutScoreAway" name="shootoutScoreAway" value="${escapeHtml(String(match.result?.shootoutScoreAway ?? ''))}" min="0" step="1" inputmode="numeric">
            </label>
          </div>
          <div id="main-score-preview" class="match-edit-result-preview" aria-live="polite"></div>
        </div>
        <label class="match-edit-toggle match-edit-inline-field" for="sideSwap"><input type="checkbox" id="sideSwap" name="sideSwap" ${match.result?.sideSwap ? 'checked' : ''}><span><strong>Prohozené strany</strong><small>Domácí a hosté jsou oproti původnímu nastavení prohozeni.</small></span></label>
      </div>
      <div class="match-edit-help">Při nájezdech zadejte konečné skóre zápasu, ne remízu po 60 minutách. Například 3:3 po základní době a nájezdy 2:1 znamenají konečné skóre 4:3 a rozhodnutí SO.</div>
    </section>

    ${matchInputs}

    <div id="result-validation-error" class="match-edit-error" role="alert" tabindex="-1" hidden></div>
    <div class="match-edit-actions">
      <span id="edit-save-status" class="match-edit-save-status" aria-live="polite">Změny se uloží po kliknutí na tlačítko.</span>
      <div class="match-edit-action-buttons">
        <button class="match-edit-button" type="button" data-open-result-help>Nápověda</button>
        <a class="match-edit-button" href="${adminListHref}">Zrušit</a>
        <button class="match-edit-button match-edit-button--primary" id="match-edit-submit" type="submit">Uložit změny</button>
      </div>
    </div>
  </form>
  <script id="match-edit-team-data" type="application/json">${editTeamData}</script>
  <dialog id="result-instructions-dialog" class="match-edit-dialog">
      <h2>Jak správně zadat výsledek</h2>
      <ul>
        <li>Do skóre zápasu zadejte konečný výsledek, ne remízu po základní době. Například pokud byl stav po 60 minutách <strong>3:3</strong> a domácí vyhráli nájezdy <strong>2:1</strong>, zadejte skóre zápasu <strong>4:3</strong> a jako rozhodnutí vyberte <strong>SO</strong>.</li>
        <li>Vyberte, zda se rozhodlo v základní době (<strong>REG</strong>), prodloužení (<strong>OT</strong>) nebo nájezdech (<strong>SO</strong>).</li>
        <li>Skóre nájezdů zadejte zvlášť do polí pro domácí a hosty, například <strong>2:1</strong>. Nerozhoduje tedy samotná remíza v hlavním skóre; vítěz nájezdů musí odpovídat vítězi zadaného konečného skóre.</li>
        <li>Starší výsledek lze ponechat jako nerozlišený, pokud už nelze spolehlivě zjistit, zda šlo o prodloužení nebo nájezdy.</li>
        <li>U playoff série vyplňte každé utkání zvlášť; celkové skóre série se dopočítá automaticky.</li>
      </ul>
      <button class="match-edit-button" type="button" data-close-result-help>Zavřít</button>
  </dialog>
</main>
<script src="/js/admin-match-edit.js" defer></script>
</body>
</html>
    `;
    res.send(html);
});

router.post('/edit/:id', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const matchId = parseInt(req.params.id);
    const matches = await Matches.findAll();

    const {homeTeamId, awayTeamId, datetime, season, scoreHome, scoreAway} = req.body;


    const matchIndex = matches.findIndex(m => m.id === matchId);
    if (matchIndex === -1) return renderErrorHtml(res, "Tenhle zápas v rozpisu neexistuje – asi ho odpískali od stolu.", 404);

    const match = matches[matchIndex];
    const shouldFocusMatch = hasExistingMatchResult(match);
    const liga = match.liga;

    // 1. Zjistíme staré hodnoty PŘED úpravou
    const oldDatetime = match.datetime;
    const oldPostponed = match.postponed === true;

    // 2. Aktualizace na nové hodnoty
    match.homeTeamId = parseInt(homeTeamId);
    match.awayTeamId = parseInt(awayTeamId);
    match.datetime = datetime;
    match.season = season;
    match.isBaraz = req.body.isBaraz === 'on';
    if (match.isBaraz && req.body.matchLiga) {
        match.liga = req.body.matchLiga;
    }
    match.isPlayoff = req.body.isPlayoff === 'on';
    match.postponed = req.body.postponed === 'on';
    match.locked = req.body.locked === 'on';

    if (match.locked) {
        await removeTipsForDeletedMatch(matchId);
    }

    if (match.isPlayoff && req.body.bo && !isNaN(parseInt(req.body.bo))) {
        match.bo = parseInt(req.body.bo);
    } else {
        delete match.bo;
    }

    const isSeries = match.isPlayoff && match.bo > 1;

    // --- ULOŽÍME SI STARÝ POČET ODEHRANÝCH ZÁPASŮ ---
    const oldPlayedCount = (match.isPlayoff && match.playedMatches) ? match.playedMatches.length : 0;
    const oldPlayedMatches = Array.isArray(match.playedMatches) ? match.playedMatches : [];

    if (isSeries) {
        match.playedMatches = [];
        let seriesHomeWins = 0;
        let seriesAwayWins = 0;
        const requiredWins = Math.ceil(match.bo / 2);

        for (let i = 0; i < match.bo; i++) {
            const h = req.body[`match_${i}_home`];
            const a = req.body[`match_${i}_away`];
            const swap = req.body[`match_${i}_swap`] === 'true'; // PŘIDÁNO: Načtení stavu swapu

            if (h !== '' && a !== '' && h !== undefined && a !== undefined) {
                const sH = Number(h);
                const sA = Number(a);
                if (!Number.isInteger(sH) || sH < 0 || !Number.isInteger(sA) || sA < 0) {
                    return res.status(400).send('Skóre zápasů série musí být nezáporná celá čísla.');
                }
                const oldGame = oldPlayedMatches[i] || {};
                const hasDecisionField = Object.prototype.hasOwnProperty.call(req.body, `match_${i}_decidedIn`);
                const selectedDecision = hasDecisionField
                    ? String(req.body[`match_${i}_decidedIn`] || '')
                    : (req.body[`match_${i}_ot`] === 'on' || oldGame.ot === true ? '' : DECIDED_IN.REG);
                const gameResult = { scoreHome: sH, scoreAway: sA, sideSwap: swap };
                let playedMatch;
                if (selectedDecision) {
                    try {
                        playedMatch = {
                            ...normalizeResultForStorage({
                                ...gameResult,
                                decidedIn: selectedDecision,
                                shootoutScoreHome: req.body[`match_${i}_shootoutHome`],
                                shootoutScoreAway: req.body[`match_${i}_shootoutAway`]
                            }),
                            sideSwap: swap
                        };
                    } catch (error) {
                        return res.status(400).send(`Zápas série ${i + 1}: ${error.message}`);
                    }
                } else {
                    playedMatch = {
                        ...gameResult,
                        decidedIn: null,
                        overtimeSplitUnavailable: true
                    };
                    if (typeof oldGame.ot === 'boolean') playedMatch.ot = oldGame.ot;
                    else if (req.body[`match_${i}_ot`] === 'on') playedMatch.ot = true;
                }
                match.playedMatches.push(playedMatch);

                const winner = getWinnerSide(playedMatch, sH, sA);
                if (winner === 'home') seriesHomeWins++;
                else if (winner === 'away') seriesAwayWins++;
            }
        }

        // Vyhodnocení série pouze v případě dosažení potřebného počtu výher
        if (seriesHomeWins >= requiredWins || seriesAwayWins >= requiredWins) {
            const oldResult = match.result;
            match.result = {
                scoreHome: seriesHomeWins,
                scoreAway: seriesAwayWins,
                winner: seriesHomeWins > seriesAwayWins ? 'home' : 'away'
            };
            // Logování přidání výsledku playoff série
            if (!oldResult) {
                await logAdminAction(req.session.user, "VÝSLEDEK_PLAYOFF_SÉRIE", `Přidán výsledek playoff série ID ${matchId}: ${seriesHomeWins}:${seriesAwayWins} (${match.liga})`, 'match', matchId, req, 'info', true);
            }
        } else {
            delete match.result; // Série ještě neskončila

            // --- ODESLÁNÍ PRŮBĚŽNÉHO STAVU SÉRIE ---
            if (match.playedMatches.length > oldPlayedCount) {
                const lastM = match.playedMatches[match.playedMatches.length - 1];
                await notif.notifySeriesProgress(match, match.playedMatches.length, lastM.scoreHome, lastM.scoreAway, lastM.decidedIn || lastM.ot, seriesHomeWins, seriesAwayWins, match.playedMatches);
            }
        }
    } else {
        // --- ULOŽENÍ VÝSLEDKU BO1 ZÁPASU ---
        if (scoreHome !== '' && scoreAway !== '' && scoreHome !== undefined && scoreAway !== undefined) {
            const sideSwap = req.body.sideSwap === 'true' || req.body.sideSwap === 'on';
            const scoreH = Number(scoreHome);
            const scoreA = Number(scoreAway);
            if (!Number.isInteger(scoreH) || scoreH < 0 || !Number.isInteger(scoreA) || scoreA < 0) {
                return res.status(400).send('Skóre musí být nezáporná celá čísla.');
            }
            const oldResult = match.result;
            const hasDecisionField = Object.prototype.hasOwnProperty.call(req.body, 'decidedIn');
            const selectedDecision = hasDecisionField
                ? String(req.body.decidedIn || '')
                : (req.body.overtime === 'on' ? '' : DECIDED_IN.REG);
            const result = {
                ...(oldResult || {}),
                scoreHome: scoreH,
                scoreAway: scoreA,
                sideSwap: sideSwap,
                ...(scoreH === scoreA && oldResult?.winner
                    ? { winner: oldResult.winner }
                    : scoreH === scoreA ? {} : { winner: scoreH > scoreA ? 'home' : 'away' })
            };
            if (selectedDecision) {
                try {
                    match.result = normalizeResultForStorage({
                        ...result,
                        decidedIn: selectedDecision,
                        shootoutScoreHome: req.body.shootoutScoreHome,
                        shootoutScoreAway: req.body.shootoutScoreAway
                    });
                } catch (error) {
                    return res.status(400).send(error.message);
                }
            } else {
                match.result = {
                    ...result,
                    decidedIn: null,
                    overtimeSplitUnavailable: true
                };
                if (typeof oldResult?.ot === 'boolean') match.result.ot = oldResult.ot;
                else if (req.body.overtime === 'on') match.result.ot = true;
                else delete match.result.ot;
            }
            // Logování přidání výsledku běžného zápasu
            if (!oldResult) {
                const decisionLabel = match.result.decidedIn === DECIDED_IN.OT
                    ? ' (prodloužení)'
                    : match.result.decidedIn === DECIDED_IN.SO
                        ? ' (nájezdy)'
                        : '';
                await logAdminAction(req.session.user, "VÝSLEDEK_ZÁPASU", `Přidán výsledek zápasu ID ${matchId}: ${scoreH}:${scoreA} (${match.liga})${decisionLabel}`, 'match', matchId, req, 'info', true);
            }
        } else {
            delete match.result;
        }
    }

    try {
        await Matches.replaceAll(matches);
        console.log(`✅ Zápas ID ${matchId} upraven.`);

        // Automatická kontrola playoff podle locked pozic
        await checkAndCreatePlayoffMatches(match.season, match.liga);
        await checkAndPropagateWinners(match.season, match.liga);
    } catch (err) {
        console.error("Chyba při zápisu do MongoDB:", err);
        return renderErrorHtml(res, "Zápis do tabulky se nepodařilo uložit, server dostal bodyček.", 500);
    }

    // 3. NOTIFIKAČNÍ DETEKTIV - Kontrola změn (Pokud NENÍ zadaný výsledek)
    if (!match.result) {
        let changes = [];

        // Kontrola změny času
        if (oldDatetime !== match.datetime) {
            const [datePart, timePart] = match.datetime.split('T');
            const [year, month, day] = datePart.split('-');
            const hezkyCas = `${day}. ${month}. ${year} v ${timePart}`;
            changes.push(`Nový čas: ${hezkyCas}`);
        }

        // Kontrola odložení
        if (!oldPostponed && match.postponed) {
            changes.push('Zápas byl odložen');
        } else if (oldPostponed && !match.postponed) {
            changes.push('Zápas již není odložen');
        }

        // Pokud se něco změnilo, odešleme naši novou notifikaci
        if (changes.length > 0) {
            await notif.notifyMatchUpdate(match.id, changes.join(' | '));
        }
    }

    try {
        if (season && liga) {
            await updateTeamsPoints(matches);
            await evaluateAndAssignPoints(liga, matches[matchIndex].season);
            await evaluateRegularSeasonTable(season, liga);

            // 4. Odeslání výsledku (POUZE pokud má zápas výsledek, dřív to tu posílalo pořád)
            if (match.result) {
                await notif.notifyResult(matchId, match.result.scoreHome, match.result.scoreAway);
            }
        }
    } catch (err) {
        console.error("Chyba při přepočtech, nebyla odeslána sezóna nebo liga", err);
    }
    await logAdminAction(req.session.user, "ÚPRAVA_ZÁPASU", `Upraven zápas ID: ${matchId} (Liga: ${match.liga})`, 'match', matchId, req);
    res.redirect(buildAdminMatchRedirect(match, shouldFocusMatch));
});

router.post('/teams/edit/:id', express.urlencoded({ extended: true }), requireAdmin, upload.single('logo'), async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const teamId = parseInt(req.params.id);
    const teams = await Teams.findAll();
    
    // NOVÉ: Získej aktuální sezónu (admin nebo chosen)
    await ChosenSeason.findAll();
    if (teamIndex === -1) return renderErrorHtml(res, "Tenhle tým v aktuální sezóně vůbec nehraje, asi sestoupil do pralesa.", 404);
    
    const team = teams[teamIndex];
    const { name, liga, active, aliases } = req.body;

    // Zpracování aliasů - rozdělení podle čárky a očištění
    const aliasesArray = aliases
        ? aliases.split(',').map(a => a.trim()).filter(a => a.length > 0)
        : [];

    // Aktualizace dat týmu
    team.name = name.trim();
    team.liga = liga.trim();
    team.active = active === 'on';
    team.group = parseInt(req.body.group);
    team.aliases = aliasesArray;
    
    // Pokud bylo nahráno nové logo nebo vybrán existující, aktualizujeme ho
    if (req.file) {
        team.logo = req.file.filename;
    } else if (req.body.selectedLogo) {
        team.logo = req.body.selectedLogo;
    }
    
    // Uložení do MongoDB
    await Teams.replaceAll(teams);
    
    await logAdminAction(req.session.user, "ÚPRAVA_TÝMU", `Upraven tým: ${team.name} (${team.liga})`, 'team', teamId, req);
    res.redirect('/admin');
});

router.post('/teams/delete/:id', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const teamsId = parseInt(req.params.id);
    let teams = await Teams.findAll();
    
    // NOVÉ: Získej aktuální sezónu (admin nebo chosen)
    const chosenSeason = await ChosenSeason.findAll();
    const selectedSeason = req.session.adminSeason || chosenSeason;
    
    // OPRAVA: Smaž pouze tým s daným ID z aktuální sezóny
    const teamToDelete = teams.find(t => t.id === teamsId && t.season === selectedSeason);
    if (!teamToDelete) {
        return renderErrorHtml(res, "Tenhle tým v aktuální sezóně vůbec nehraje, asi sestoupil do pralesa.", 404);
    }
    
    teams = teams.filter(t => !(t.id === teamsId && t.season === selectedSeason));

    // Uložení do MongoDB
    await Teams.replaceAll(teams);
    
    await logAdminAction(req.session.user, "SMAZÁNÍ_TÝMU", `Smazán tým ${teamToDelete.name} (ID: ${teamsId}, sezóna: ${selectedSeason})`, 'team', teamsId, req);
    res.redirect('/admin');
});

router.post('/delete/:id', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const matchId = parseInt(req.params.id);
    let matches = await Matches.findAll();

    // 1. NAJÍT ZÁPAS PŘEDTÍM, NEŽ HO SMAŽEME
    const matchToDelete = matches.find(m => m.id === matchId);

    // Pojistka: Pokud už zápas neexistuje (např. dvojklik), rovnou přesměruj
    if (!matchToDelete) {
        return res.redirect('/admin');
    }

    // 2. ULOŽIT SI LIGU A SEZÓNU (pro pozdější přepočet)
    const matchLiga = matchToDelete.liga;
    const matchSeason = matchToDelete.season;

    // 3. SMAZÁNÍ A ULOŽENÍ
    matches = matches.filter(m => m.id !== matchId);
    await updateTeamsPoints(matches);
    
    // Uložení do MongoDB
    await Matches.replaceAll(matches);

    await removeTipsForDeletedMatch(matchId);

    await evaluateAndAssignPoints(matchLiga, matchSeason);

    await evaluateAndAssignPoints(matchLiga, matchSeason);
    await logAdminAction(req.session.user, "SMAZÁNÍ_ZÁPASU", `Smazán zápas ID: ${matchId} (Liga: ${matchLiga})`, 'match', matchId, req);
    res.redirect(`/admin?liga=${encodeURIComponent(matchLiga)}&season=${encodeURIComponent(matchSeason)}`);
});

const {getAllSeasons} = require('../utils/fileUtils');
const {backupJsonFilesToGitHub} = require("../utils/githubBackup");

router.get('/api/seasons', requireAdmin, (req, res) => {
    const seasons = getAllSeasons();
    res.json(seasons);
});

router.post('/season', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const selectedSeason = req.body.season || 'Neurčeno';
    const previousSeason = await ChosenSeason.findAll();
    
    // Uložení nové sezóny do MongoDB
    await ChosenSeason.replaceAll(selectedSeason);
    
    // ŽÁDNÉ MAZÁNÍ DAT - pouze změna aktivní sezóny
    await logAdminAction(req.session.user, "ZMENA_SEZONY", 
        `Změna sezóny z "${previousSeason}" na "${selectedSeason}" (data zachována)`, 'admin', null, req);
    
    res.redirect('/admin');
});

// NOVÁ ROUTA: Nastavení admin sezóny (pouze pro prohlížení, neovlivní uživatele)
router.post('/admin-season', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const adminSeason = req.body.adminSeason || '';
    const previousAdminSeason = req.session.adminSeason || '(vybraná sezóna)';
    
    if (adminSeason) {
        req.session.adminSeason = adminSeason;
        await logAdminAction(req.session.user, "ADMIN_SEZONA", 
            `Nastavena admin sezóna pro prohlížení: "${adminSeason}" (předtím: "${previousAdminSeason}")`, 'admin', null, req);
    } else {
        delete req.session.adminSeason;
        await logAdminAction(req.session.user, "ADMIN_SEZONA", 
            `Smazána vlastní admin sezóna, nyní se používá vybraná sezóna`, 'admin', null, req);
    }
    
    res.redirect('/admin');
});

router.get('/playoff', requireAdmin, async (req, res) => {
    const chosenSeason = await ChosenSeason.findAll();
    const selectedSeason = req.session.adminSeason || chosenSeason;
    
    // Načtení clinchMode z nastavení
    const settingsData = await Settings.findAll();
    let clinchMode = 'strict';
    if (settingsData && settingsData.clinchMode) clinchMode = settingsData.clinchMode;
    
    const allSeasonData = await Leagues.findAll();
    const leagues = (allSeasonData[selectedSeason] && allSeasonData[selectedSeason].leagues) ? allSeasonData[selectedSeason].leagues : [];
    const allLeagues = leagues.map(l => l.name);
    // Admin vidí VŠECHNY ligy - žádné filtrování
    const selectedLeague = req.query.league || allLeagues[0] || "Neurčeno";

    // Zjistíme formát vybrané ligy
    const leagueObj = leagues.find(l => l.name === selectedLeague);
    const playoffFormat = leagueObj?.playoffFormat || 'none';
    const allTemplates = await PlayoffTemplates.findAll() || {};
    const currentTemplate = await upgradeAndPersistPlayoffTemplate(allTemplates, playoffFormat);

    const [matches, teams, teamBonusData] = await Promise.all([
        Matches.findAll(),
        Teams.findAll(),
        TeamBonuses.findAll()
    ]);

    // Filter teams by selectedSeason - admin should only see active teams from current season
    const teamsFromCurrentSeason = refreshStandingsStats(
        teams.filter(t => t.active === true && t.season === selectedSeason),
        matches,
        selectedSeason,
        teamBonusData || {}
    );

    const playoffMatches = matches.filter(m => m.season === selectedSeason && m.liga === selectedLeague && m.isPlayoff);

    const playoffData = await Playoff.findAll() || {};
    let savedSlots = {};
    try {
        if (playoffData[selectedSeason] && playoffData[selectedSeason][selectedLeague]) {
            savedSlots = playoffData[selectedSeason][selectedLeague];
        }
    } catch (e) {
        console.error('Chyba při načítání playoff dat:', e);
    }

    const teamsInLeague = teamsFromCurrentSeason.filter(team => team.liga === selectedLeague);
    const resolvedNames = resolveNameIds(savedSlots, teamsInLeague);
    if (resolvedNames.changed) {
        savedSlots = resolvedNames.slots;
        try {
            if (!playoffData[selectedSeason]) playoffData[selectedSeason] = {};
            playoffData[selectedSeason][selectedLeague] = savedSlots;
            await Playoff.replaceAll(playoffData);
        } catch (error) {
            console.error('Chyba při převodu jmen playoff týmů na id:', error);
        }
    }

    const storedPlayoffSlots = playoffData[selectedSeason]?.[selectedLeague] || {};
    const hasRankedAssignments = currentTemplate &&
        Object.entries(currentTemplate.rules || {}).some(([slotId, sides]) =>
            ['home', 'away'].some(side => {
                if (!['place', 'fromEnd', 'seed', 'seedLoser'].includes(sides?.[side]?.type)) return false;
                const suffix = side === 'home' ? 't1' : 't2';
                return String(storedPlayoffSlots[slotId] || '').startsWith('series-') ||
                    Boolean(storedPlayoffSlots[`${slotId}_${suffix}id`] || storedPlayoffSlots[`${slotId}_${suffix}`]);
            })
        );
    if (hasRankedAssignments && selectedSeason === chosenSeason) {
        try {
            const preview = await applyPlayoffRules(selectedSeason, selectedLeague, { dryRun: true });
            const staleSlots = (preview.lines || []).filter(line =>
                line.action === 'clear-stale' || line.replaceStale || (line.clearSides || []).length
            );
            if (staleSlots.length) {
                for (const line of staleSlots) {
                    await applyPlayoffRules(selectedSeason, selectedLeague, {
                        dryRun: false,
                        onlySlot: line.slotId
                    });
                }
                return res.redirect(`/admin/playoff?league=${encodeURIComponent(selectedLeague)}&ok=${encodeURIComponent('Opraveno zastaralé přiřazení playoff; uvidíš jen přesné uzamčené pozice.')}`);
            }
        } catch (error) {
            console.error('Chyba při kontrole starých přiřazení playoff:', error);
        }
    }
    let positionConfig = '';
    try {
        const statusData = await LeagueStatus.findAll();
        positionConfig = statusData?.[selectedSeason]?.[selectedLeague]?.playoffPositionConfig || '';
    } catch (e) {
        console.error('Chyba při načítání konfigurace pozic:', e);
    }

    let formatUsers = 0;
    if (playoffFormat && playoffFormat !== 'none') {
        Object.values(allSeasonData || {}).forEach(seasonObj => {
            (seasonObj?.leagues || []).forEach(item => {
                if (item.playoffFormat === playoffFormat) formatUsers += 1;
            });
        });
    }

    const groups = leagueObj?.isMultigroup
        ? [...new Set(teamsInLeague.map(team => team.group ? String.fromCharCode(Number(team.group) + 64) : '').filter(letter => /^[A-Z]$/.test(letter)))].sort()
        : [];
    const standing = buildLeagueTable(
        teamsInLeague,
        leagueObj,
        selectedSeason,
        matches,
        selectedLeague,
        calculateClinchStatusesForGroup,
        clinchMode
    );
    const ranks = {};
    Object.values(standing.teamsByGroup).forEach(groupTeams => {
        groupTeams.forEach((team, index) => {
            ranks[team.id] = index + 1;
        });
    });
    const scores = {};
    teamsInLeague.forEach(team => {
        const stats = team.stats?.[selectedSeason] || {};
        scores[team.id] = { gf: stats.gf || 0, ga: stats.ga || 0, points: stats.points || 0 };
    });
    const playoffMatchOptions = playoffMatches.map(match => {
        const home = teamsFromCurrentSeason.find(team => team.id === match.homeTeamId)?.name || 'Neznámý';
        const away = teamsFromCurrentSeason.find(team => team.id === match.awayTeamId)?.name || 'Neznámý';
        return { id: match.id, label: `${home} vs ${away} (Série ${match.id})` };
    });

    let plan = null;
    if (req.query.plan === '1' && currentTemplate) {
        try {
            const outcome = await applyPlayoffRules(selectedSeason, selectedLeague, { dryRun: true });
            plan = outcome.lines || [];
        } catch (error) {
            console.error('Chyba při náhledu doplnění playoff:', error);
            plan = [{ message: 'Náhled doplnění se nepodařilo spočítat.' }];
        }
    }

    let zoneFaces = null;
    if (currentTemplate && currentTemplate.rules && Object.keys(currentTemplate.rules).length > 0) {
        try {
            zoneFaces = collectZonePreview({
                season: selectedSeason,
                league: selectedLeague,
                template: currentTemplate,
                positionConfig,
                savedSlots,
                teamsInLeague,
                seasonTeams: teamsFromCurrentSeason,
                leagues,
                templates: allTemplates,
                playoffData,
                matches,
                calculateClinchStatusesForGroup,
                teamsByGroup: standing.teamsByGroup,
                lockedIds: standing.lockedIds
            });
        } catch (e) {
            console.error('Chyba při výpočtu zónového náhledu playoff:', e);
        }
    }

    const leagueOptions = allLeagues.map(liga => `<option value="${liga}" ${liga === selectedLeague ? 'selected' : ''}>${liga}</option>`).join('\n');
    const pageBody = renderPlayoffAdminPage({
        csrf: req.session.csrfToken || '',
        season: selectedSeason,
        league: selectedLeague,
        leagueObj,
        template: currentTemplate,
        formatKey: playoffFormat !== 'none' ? playoffFormat : '',
        savedSlots,
        matches,
        teams: teamsFromCurrentSeason,
        ranks,
        scores,
        historical: selectedSeason !== chosenSeason,
        groups,
        plan,
        zoneFaces,
        selectedSlot: String(req.query.slot || ''),
        notice: String(req.query.ok || '').slice(0, 300),
        leagueNames: allLeagues.filter(name => name !== selectedLeague),
        formatUsers,
        playoffMatches: playoffMatchOptions,
        positionConfig,
        unresolved: resolvedNames.unresolved
    });

    const html = `
<!DOCTYPE html>
<html lang="cs">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Správa Playoff</title>
  <link rel="stylesheet" href="/css/styles.css?v=playoff-zone-fix-20261118" />
  <link rel="icon" href="/images/logo.png"/>
</head>
<body class="admin_site">
<header class="header">
  <div class="header-main">
    <div class="logo_title"><img class="image_logo" src="/images/logo.png" alt="Logo"><h1 id="title">Pavouk (${selectedSeason})</h1></div>
    <div class="header-user">
      <a href="/admin" class="history-btn">← Zpět na admin</a>
    </div>
  </div>
  <div class="header-controls">
    <form id="leagueForm" method="GET" action="/admin/playoff" style="padding: 10px;">
    <select name="league" class="league-select" onchange="this.form.submit()">
      ${leagueOptions}
    </select>
    </form>
  </div>
</header>
<main style="padding: 20px; max-width: 1200px; margin: 0 auto;">
    ${pageBody}
</main>
</body>
</html>`;

    res.send(html);
});

router.post('/playoff/editor', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (rejectBadCsrf(req, res)) return;
    const season = req.body.season;
    const league = req.body.league;
    const action = String(req.body.action || '');
    if (!season || !league) return renderErrorHtml(res, 'Chybí sezóna nebo liga – poslal jsi prázdný zápis o utkání.', 400);

    try {
        const bundle = await loadLeaguePlayoffBundle(season, league);
        const fail = (message) => redirectPlayoff(res, league, { ok: message, slot: req.body.slotId || req.query.slot });
        const saveTemplate = async (formatKey, template) => {
            bundle.templates[formatKey] = template;
            await PlayoffTemplates.replaceAll(bundle.templates);
        };

        if (action === 'preset') {
            const presetId = String(req.body.preset || 'final');
            const catalog = presetCatalog().find(item => item.id === presetId);
            const nice = catalog?.label || (presetId === 'relegation-groups' ? 'Baráž skupin' : 'Playoff');
            const next = presetTemplate(presetId, bundle.template?.label || `${league} · ${nice}`);
            let formatKey = bundle.formatKey;
            if (!formatKey) {
                formatKey = nextFormatKey(bundle.templates, league, presetId);
                next.label = `${league} · ${nice}`;
                await saveTemplate(formatKey, next);
                await assignLeagueFormat(season, league, formatKey);
            } else {
                next.label = bundle.template?.label || next.label;
                await saveTemplate(formatKey, next);
            }
            await logAdminAction(req.session.user, 'PLAYOFF_PREDLOHA', `Předloha ${presetId} pro ${league} (${season})`, 'playoff', league, req);
            return redirectPlayoff(res, league, { ok: `Vložena předloha ${nice}.` });
        }

        if (action === 'duplicate') {
            if (!bundle.template || !bundle.formatKey) return fail('Není co duplikovat.');
            const formatKey = nextFormatKey(bundle.templates, league, 'kopie');
            const copy = prepareTemplate(bundle.template, bundle.positionConfig);
            copy.label = `${bundle.template.label || bundle.formatKey} · ${league}`;
            await saveTemplate(formatKey, copy);
            await assignLeagueFormat(season, league, formatKey);
            await logAdminAction(req.session.user, 'PLAYOFF_KOPIE', `Formát ${bundle.formatKey} zkopírován na ${formatKey} pro ${league}`, 'playoff', league, req);
            return redirectPlayoff(res, league, { ok: 'Formát je teď jen pro tuhle ligu.' });
        }

        if (action === 'import') {
            let imported;
            try {
                imported = importTemplate(req.body.structure, bundle.template?.label || league);
            } catch (error) {
                return fail(error.message || 'JSON se nepodařilo přečíst.');
            }
            let formatKey = bundle.formatKey;
            if (!formatKey) {
                formatKey = nextFormatKey(bundle.templates, league, 'import');
                await assignLeagueFormat(season, league, formatKey);
            }
            await saveTemplate(formatKey, imported);
            await logAdminAction(req.session.user, 'PLAYOFF_IMPORT', `Import JSON formátu pro ${league} (${season})`, 'playoff', league, req);
            return redirectPlayoff(res, league, { ok: 'JSON formátu je uložený.' });
        }

        if (!bundle.template || !bundle.formatKey) return fail('Tahle liga ještě nemá formát pavouka.');

        if (action === 'add-round') {
            const next = addRound(bundle.template, req.body.title);
            await saveTemplate(bundle.formatKey, next);
            return redirectPlayoff(res, league, { ok: 'Kolo je přidané.' });
        }
        if (action === 'add-slot') {
            const before = new Set(listSlots(bundle.template).map(slot => slot.id));
            const next = addSlot(bundle.template, req.body.roundIndex);
            const created = listSlots(next).find(slot => !before.has(slot.id));
            await saveTemplate(bundle.formatKey, next);
            return redirectPlayoff(res, league, { ok: 'Zápas je přidaný.', slot: created?.id || '' });
        }
        if (action === 'density') {
            await saveTemplate(bundle.formatKey, setDensity(bundle.template, req.body.density));
            return redirectPlayoff(res, league, { ok: 'Hustota je uložená.', slot: req.body.slotId || '' });
        }
        if (action === 'delete-slot') {
            const slotId = String(req.body.slotId || '');
            await saveTemplate(bundle.formatKey, deleteSlot(bundle.template, slotId));
            const slots = { ...bundle.savedSlots };
            ['', '_t1', '_t2', '_t1id', '_t2id', '_t1league', '_t2league'].forEach(suffix => { delete slots[`${slotId}${suffix}`]; });
            await writePlayoffSlots(bundle.playoffData, season, league, slots);
            await logAdminAction(req.session.user, 'PLAYOFF_SLOT', `Odebrán slot ${slotId} z pavouka ${league}`, 'playoff', league, req);
            return redirectPlayoff(res, league, { ok: 'Zápas je z pavouka pryč. Série v zápasech zůstala.' });
        }
        if (action === 'clear-slot') {
            const slotId = String(req.body.slotId || '');
            if (!listSlots(bundle.template).some(slot => slot.id === slotId)) return fail('Zápas v pavoukovi nebyl nalezen.');
            const slots = { ...bundle.savedSlots };
            const seriesId = String(slots[slotId] || '');
            ['', '_t1', '_t2', '_t1id', '_t2id', '_t1league', '_t2league'].forEach(suffix => { delete slots[`${slotId}${suffix}`]; });

            let removedMatch = false;
            const matchId = Number(seriesId.replace(/^series-/, ''));
            const match = Number.isFinite(matchId) && matchId > 0
                ? bundle.matches.find(item => Number(item.id) === matchId)
                : null;
            const referencedByAnotherSlot = seriesId && Object.entries(slots).some(([key, value]) =>
                !/_t[12](?:id|league)?$/.test(key) && String(value) === seriesId
            );
            const referencedByAnotherRule = Object.entries(bundle.template.rules || {}).some(([otherSlotId, sides]) =>
                otherSlotId !== slotId && ['home', 'away'].some(side => sides?.[side]?.of === slotId)
            );
            if (match &&
                match.season === season &&
                match.liga === league &&
                match.isPlayoff &&
                !match.result &&
                !(Array.isArray(match.playedMatches) && match.playedMatches.length) &&
                !match.locked &&
                !match.datetime &&
                !referencedByAnotherSlot &&
                !referencedByAnotherRule) {
                bundle.matches = bundle.matches.filter(item => Number(item.id) !== matchId);
                await Matches.replaceAll(bundle.matches);
                removedMatch = true;
            }

            await writePlayoffSlots(bundle.playoffData, season, league, slots);
            await logAdminAction(req.session.user, 'PLAYOFF_SLOT_CLEAR', `Vyčištěn slot ${slotId} v pavoukovi ${league}`, 'playoff', league, req);
            return redirectPlayoff(res, league, {
                ok: removedMatch
                    ? 'Týmy byly vymazány a neodehraná série odstraněna.'
                    : 'Týmy a přiřazení série byly vymazány. Zápas zůstal zachován v zápasech.',
                slot: slotId
            });
        }
        if (action === 'save-slot' || action === 'create-series') {
            const slotId = String(req.body.slotId || '');
            const updated = updateSlot(bundle.template, {
                ...req.body,
                homeTeamName: teamNameById(bundle.teams, req.body.homeTeam),
                awayTeamName: teamNameById(bundle.teams, req.body.awayTeam)
            });
            await saveTemplate(bundle.formatKey, updated.template);
            const slots = mergeSlotPatch(bundle.savedSlots, updated.patch);
            await writePlayoffSlots(bundle.playoffData, season, league, slots);
            if (action === 'create-series') {
                const outcome = await applyPlayoffRules(season, league, { dryRun: false, onlySlot: slotId });
                const line = (outcome.lines || []).find(item => item.slotId === slotId);
                await logAdminAction(req.session.user, 'PLAYOFF_SERIE', line?.message || `Série pro ${slotId} v ${league}`, 'playoff', league, req);
                return redirectPlayoff(res, league, { ok: line?.message || 'Série se nezaložila.', slot: slotId });
            }
            await logAdminAction(req.session.user, 'PLAYOFF_SLOT', `Uložen zápas ${slotId} v pavoukovi ${league}`, 'playoff', league, req);
            return redirectPlayoff(res, league, { ok: 'Zápas je uložený.', slot: slotId });
        }

        return fail('Neznámá akce – tohle pravidla ledního hokeje neznají.');
    } catch (error) {
        console.error('Chyba editoru playoff:', error);
        return renderErrorHtml(res, 'Pavouk play-off se rozpadl pod rukama: ' + error.message, 500);
    }
});

router.post('/playoff/fill', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (rejectBadCsrf(req, res)) return;
    const season = req.body.season;
    const league = req.body.league;
    if (!season || !league) return renderErrorHtml(res, 'Chybí sezóna nebo liga – poslal jsi prázdný zápis o utkání.', 400);
    try {
        const bundle = await loadLeaguePlayoffBundle(season, league);
        if (!bundle.template || !bundle.formatKey) {
            return redirectPlayoff(res, league, { ok: 'Nejdřív vyber formát pavouka.' });
        }
        const outcome = await applyPlayoffRules(season, league, { dryRun: false });
        const created = outcome.created || 0;
        const filled = outcome.filled || 0;
        const reassigned = outcome.reassigned || 0;
        const conflicts = outcome.conflicts || 0;
        await logAdminAction(req.session.user, 'PLAYOFF_DOPLNENI', `Doplnění playoff ${league} (${season}): sérií ${created}, stran ${filled}`, 'playoff', league, req);
        const warning = conflicts ? ` ${conflicts} odehraných nebo uzamčených sérií čeká na ruční vyřešení.` : '';
        return redirectPlayoff(res, league, { ok: `Doplněno. Nových nebo připojených sérií: ${created}. Přepojených starých sérií: ${reassigned}. Doplněných stran: ${filled}.${warning}` });
    } catch (error) {
        console.error('Chyba při doplnění playoff:', error);
        return renderErrorHtml(res, 'Doplnění do tabulky selhalo: ' + error.message, 500);
    }
});

router.post('/playoff/save', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { league, season, ...slots } = req.body;

    if (!league || !season) return renderErrorHtml(res, "Chybí data k uložení – poslal jsi prázdný zápis o utkání.", 400);

    // Načtení z MongoDB
    let playoffData = await Playoff.findAll();
    if (!playoffData || Object.keys(playoffData).length === 0) playoffData = {};

    if (!playoffData[season]) playoffData[season] = {};

    // Uložíme jednoduše slovník: { "qf1": "series-468", "sf1": "series-500", ... }
    playoffData[season][league] = slots;

    // Uložení do MongoDB
    await Playoff.replaceAll(playoffData);
    
    await logAdminAction(req.session.user, "PLAYOFF_ULOŽENÍ", `Aktualizovány sloty playoff pro ${league} (${season})`, 'playoff', null, req);
    res.redirect(`/admin/playoff?league=${encodeURIComponent(league)}`);
});

router.post('/playoff/delete', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { season, league } = req.body;

    if (!season || !league) {
        return res.status(400).send('Chybí sezóna nebo liga k vymazání.');
    }

    try {
        let playoffData = await Playoff.findAll() || {};
        
        if (playoffData[season] && playoffData[season][league]) {
            delete playoffData[season][league];

            if (Object.keys(playoffData[season]).length === 0) {
                delete playoffData[season];
            }

            await Playoff.replaceAll(playoffData);
        }
        
        await logAdminAction(req.session.user, "PLAYOFF_RESET", `KOMPLETNĚ SMAZÁNA playoff mřížka pro ${league} (${season})`, 'playoff', null, req);
        res.redirect('/admin/playoff');
    } catch (error) {
        console.error('Chyba při mazání playoff:', error);
        return res.status(500).send('Nepodařilo se smazat data');
    }
});

// ==========================================
// AUTOMATICKÉ GENEROVÁNÍ PLAYOFF
// ==========================================
router.post('/playoff/auto-generate', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { season, league, scenario } = req.body;

    if (!season || !league || !scenario) {
        return res.status(400).send('Chybí sezóna, liga nebo scénář.');
    }

    try {
        // Načtení dat
        const [allSeasonData, allTemplates, allMatches, allTeams] = await Promise.all([
            Leagues.findAll(),
            PlayoffTemplates.findAll(),
            Matches.findAll(),
            Teams.findAll()
        ]);

        const selectedSeasonData = allSeasonData[season];
        if (!selectedSeasonData || !selectedSeasonData.leagues) {
            return res.status(400).send('Neplatná sezóna.');
        }

        const leagueObj = selectedSeasonData.leagues.find(l => l.name === league);
        if (!leagueObj) {
            return res.status(400).send('Liga nebyla nalezena v této sezóně.');
        }

        const playoffFormat = leagueObj.playoffFormat || 'none';
        const template = await upgradeAndPersistPlayoffTemplate(allTemplates, playoffFormat);
        if (!template) {
            return res.status(400).send('Liga nemá definovaný formát playoff.');
        }

        // Načtení tabulky ligy (seřazené týmy)
        const teamsInLeague = allTeams.filter(t => t.active === true && t.season === season && t.liga === league);
        
        // Seřazení týmů podle IIHF pravidel (stejně jako v prepareDashboardData)
        const teamsByGroup = {};
        teamsInLeague.forEach((team) => {
            const groupLetter = leagueObj.isMultigroup && team.group ? String.fromCharCode(team.group + 64) : 'X';
            if (!teamsByGroup[groupLetter]) teamsByGroup[groupLetter] = [];
            teamsByGroup[groupLetter].push(team);
        });

        // Seřazení každé skupiny
        for (const group of Object.keys(teamsByGroup)) {
            teamsByGroup[group] = rankTeams(teamsByGroup[group], {
                season,
                matches,
                liga: league,
                scores,
                criteria: getStandingsCriteria(leagueObj, 'group')
            });
        }

        // Definice scénářů přiřazení týmů
        const scenarios = {
            'standard': {
                description: 'Standardní playoff (1vs8, 2vs7, 3vs6, 4vs5)',
                getMatchups: (teams) => {
                    const n = teams.length;
                    const matchups = [];
                    for (let i = 0; i < n / 2; i++) {
                        matchups.push([teams[i], teams[n - 1 - i]]);
                    }
                    return matchups;
                }
            },
            'playin': {
                description: 'Play-in (7vs10, 8vs9, vítězové vs 1vs4, 2vs3)',
                getMatchups: (teams) => {
                    const n = teams.length;
                    if (n < 10) return null; // Play-in vyžaduje alespoň 10 týmů
                    return [
                        [teams[6], teams[9]], // 7vs10
                        [teams[7], teams[8]], // 8vs9
                        [teams[0], teams[3]], // 1vs4 (čeká na vítěze play-in)
                        [teams[1], teams[2]], // 2vs3 (čeká na vítěze play-in)
                    ];
                }
            },
            'top4': {
                description: 'Top 4 playoff (1vs4, 2vs3)',
                getMatchups: (teams) => {
                    if (teams.length < 4) return null;
                    return [
                        [teams[0], teams[3]],
                        [teams[1], teams[2]]
                    ];
                }
            },
            'top6': {
                description: 'Top 6 playoff (1vs6, 2vs5, 3vs4)',
                getMatchups: (teams) => {
                    if (teams.length < 6) return null;
                    return [
                        [teams[0], teams[5]],
                        [teams[1], teams[4]],
                        [teams[2], teams[3]]
                    ];
                }
            },
            'cross_group': {
                description: 'Křížové zápasy mezi skupinami (1.A vs 2.B, 2.A vs 1.B, atd.)',
                getMatchups: (teams, teamsByGroup) => {
                    const groups = Object.keys(teamsByGroup).sort();
                    if (groups.length < 2) return null; // Vyžaduje alespoň 2 skupiny
                    
                    const matchups = [];
                    const groupA = teamsByGroup[groups[0]];
                    const groupB = teamsByGroup[groups[1]];
                    
                    const n = Math.min(groupA.length, groupB.length);
                    for (let i = 0; i < n; i++) {
                        // Křížové přiřazení: 1.A vs 2.B, 2.A vs 1.B, 3.A vs 4.B, 4.A vs 3.B...
                        const teamA = groupA[i];
                        const teamB = groupB[n - 1 - i];
                        matchups.push([teamA, teamB]);
                    }
                    return matchups;
                },
                requiresGroups: true
            },
            'cross_group_top4': {
                description: 'Křížové Top 4 mezi skupinami (1.A vs 2.B, 2.A vs 1.B)',
                getMatchups: (teams, teamsByGroup) => {
                    const groups = Object.keys(teamsByGroup).sort();
                    if (groups.length < 2) return null;
                    
                    const groupA = teamsByGroup[groups[0]];
                    const groupB = teamsByGroup[groups[1]];
                    
                    if (groupA.length < 2 || groupB.length < 2) return null;
                    
                    return [
                        [groupA[0], groupB[1]], // 1.A vs 2.B
                        [groupA[1], groupB[0]]  // 2.A vs 1.B
                    ];
                },
                requiresGroups: true
            },
            'cross_group_top8': {
                description: 'Křížové Top 8 mezi skupinami (1.A vs 4.B, 2.A vs 3.B, 3.A vs 2.B, 4.A vs 1.B)',
                getMatchups: (teams, teamsByGroup) => {
                    const groups = Object.keys(teamsByGroup).sort();
                    if (groups.length < 2) return null;
                    
                    const groupA = teamsByGroup[groups[0]];
                    const groupB = teamsByGroup[groups[1]];
                    
                    if (groupA.length < 4 || groupB.length < 4) return null;
                    
                    return [
                        [groupA[0], groupB[3]], // 1.A vs 4.B
                        [groupA[1], groupB[2]], // 2.A vs 3.B
                        [groupA[2], groupB[1]], // 3.A vs 2.B
                        [groupA[3], groupB[0]]  // 4.A vs 1.B
                    ];
                },
                requiresGroups: true
            },
            'separate_groups': {
                description: 'Playoff zvlášť pro každou skupinu (jen pro 2 skupiny)',
                getMatchups: (teams, teamsByGroup) => {
                    const groups = Object.keys(teamsByGroup).sort();
                    if (groups.length !== 2) return null; // P přesně 2 skupiny
                    
                    const matchups = [];
                    
                    // Pro každou skupinu vygenerujeme standardní playoff
                    for (const group of groups) {
                        const groupTeams = teamsByGroup[group];
                        const n = groupTeams.length;
                        for (let i = 0; i < n / 2; i++) {
                            matchups.push([groupTeams[i], groupTeams[n - 1 - i]]);
                        }
                    }
                    return matchups;
                },
                requiresGroups: true
            }
        };

        const selectedScenario = scenarios[scenario];
        if (!selectedScenario) {
            return res.status(400).send('Neplatný scénář.');
        }

        // Kontrola, zda scénář vyžaduje skupiny
        if (selectedScenario.requiresGroups && Object.keys(teamsByGroup).length < 2) {
            return res.status(400).send('Tento scénář vyžaduje alespoň 2 skupiny (tabulky).');
        }

        // Získání všech týmů ze všech skupin do jednoho pole (pro scénáře, které nepoužívají skupiny)
        const allSortedTeams = [];
        for (const group of Object.keys(teamsByGroup).sort()) {
            allSortedTeams.push(...teamsByGroup[group]);
        }

        // Volání scénáře - předáme teamsByGroup pokud scénář vyžaduje
        const matchups = selectedScenario.requiresGroups 
            ? selectedScenario.getMatchups(allSortedTeams, teamsByGroup)
            : selectedScenario.getMatchups(allSortedTeams);
        
        if (!matchups) {
            return res.status(400).send('Nedostatek týmů pro vybraný scénář.');
        }

        // Generování playoff zápasů
        const slotAssignments = {};
        let slotIndex = 0;

        for (const column of template.columns) {
            for (const slotId of column.slots) {
                if (slotIndex < matchups.length) {
                    const [teamA, teamB] = matchups[slotIndex];
                    
                    // Vytvoření nového zápasu
                    const maxId = allMatches.length > 0 ? Math.max(...allMatches.map(m => m.id || 0)) : 0;
                    const newMatch = {
                        id: maxId + 1,
                        homeTeamId: teamA.id,
                        awayTeamId: teamB.id,
                        datetime: '', // Prázdné datum
                        season: season,
                        liga: league,
                        isPlayoff: true,
                        bo: null, // Prázdné BO - admin doplní později
                        locked: false,
                        postponed: false,
                        result: null
                    };
                    
                    allMatches.push(newMatch);

                    // Přiřazení do slotu
                    slotAssignments[slotId] = `series-${newMatch.id}`;
                    slotAssignments[`${slotId}_t1`] = teamA.name;
                    slotAssignments[`${slotId}_t2`] = teamB.name;

                    slotIndex++;
                }
            }
        }

        // Uložení zápasů
        await Matches.replaceAll(allMatches);

        // Uložení přiřazení slotů
        let playoffData = await Playoff.findAll() || {};
        if (!playoffData[season]) playoffData[season] = {};
        playoffData[season][league] = slotAssignments;
        await Playoff.replaceAll(playoffData);

        await logAdminAction(req.session.user, "PLAYOFF_AUTO_GENERATE", `Automaticky generováno playoff pro ${league} (${season}) scénář: ${scenario}`, 'playoff', null, req);
        
        res.redirect(`/admin/playoff?league=${encodeURIComponent(league)}`);
    } catch (error) {
        console.error('Chyba při automatickém generování playoff:', error);
        return res.status(500).send('Nepodařilo se vygenerovat playoff: ' + escapeHtml(error.message));
    }
});

// ==========================================
// POMOCNÁ FUNKCE PRO AUTOMATICKOU GENERACI Z LOCKED POZIC
// ==========================================
async function autoGenerateMatchesFromLockedPositions(season, league, positionMode, positionAssignments) {
    try {
        // Načtení dat
        const [allSeasonData, allTemplates, allMatches, allTeams, allPlayoffData] = await Promise.all([
            Leagues.findAll(),
            PlayoffTemplates.findAll(),
            Matches.findAll(),
            Teams.findAll(),
            Playoff.findAll()
        ]);

        const selectedSeasonData = allSeasonData[season];
        if (!selectedSeasonData || !selectedSeasonData.leagues) {
            return { success: false, message: 'Neplatná sezóna.' };
        }

        const leagueObj = selectedSeasonData.leagues.find(l => l.name === league);
        if (!leagueObj) {
            return { success: false, message: 'Liga nebyla nalezena v této sezóně.' };
        }

        const playoffFormat = leagueObj.playoffFormat || 'none';
        const template = allTemplates[playoffFormat];
        if (!template) {
            return { success: false, message: 'Liga nemá definovaný formát playoff.' };
        }

        // Načtení tabulky ligy s clinch status
        const teamsInLeague = allTeams.filter(t => t.active === true && t.season === season && t.liga === league);
        
        // Seřazení týmů podle IIHF pravidel a výpočet clinch status
        const { calculateClinchStatusesForGroup } = require('../utils/fileUtils');
        const teamsByGroup = {};
        teamsInLeague.forEach((team) => {
            const groupLetter = leagueObj.isMultigroup && team.group ? String.fromCharCode(team.group + 64) : 'X';
            if (!teamsByGroup[groupLetter]) teamsByGroup[groupLetter] = [];
            teamsByGroup[groupLetter].push(team);
        });

        // Seřazení každé skupiny a výpočet clinch status
        const scores = {};
        teamsInLeague.forEach(team => {
            const stats = team.stats?.[season] || {};
            scores[team.id] = {};
            if (stats.gf != null) scores[team.id].gf = Number(stats.gf) || 0;
            if (stats.ga != null) scores[team.id].ga = Number(stats.ga) || 0;
        });
        for (const group of Object.keys(teamsByGroup)) {
            teamsByGroup[group] = rankTeams(teamsByGroup[group], {
                season,
                matches: allMatches,
                liga: league,
                scores,
                criteria: getStandingsCriteria(leagueObj, 'group')
            });
            teamsByGroup[group] = calculateClinchStatusesForGroup(
                teamsByGroup[group],
                leagueObj,
                season,
                'cascade',
                scores,
                allMatches,
                league
            );
        }

        // Funkce pro získání týmu na pozici ve skupině
        const getTeamAtPosition = (position, group) => {
            const groupLetter = group === 'X' ? 'X' : String.fromCharCode(group + 64);
            const groupTeams = teamsByGroup[groupLetter];
            if (!groupTeams || position < 1 || position > groupTeams.length) return null;
            return groupTeams[position - 1];
        };

        // Funkce pro kontrolu, zda je tým locked
        const isTeamLocked = (team) => {
            if (!team || !team._clinchStatus) return false;
            return team._clinchStatus.locked === true;
        };

        // Funkce pro získání týmu na základě inteligentního výběru z předchozího kola
        const getTeamByIntelligentSelection = (selectionType, playoffData) => {
            // Slot-based výběr: winner_qf1, winner_qf2, atd.
            const slotMatch = selectionType.match(/^winner_(.+)$/);
            if (slotMatch) {
                const slotId = slotMatch[1];
                const leaguePlayoff = playoffData[season]?.[league] || {};
                const seriesId = leaguePlayoff[slotId];

                if (!seriesId) return null;

                // Najdeme zápas podle series ID
                const match = allMatches.find(m => m.id === parseInt(seriesId.replace('series-', '')));
                if (!match || !match.result) return null;

                // Vrátíme vítěze
                const scoreHome = match.result.scoreHome ?? 0;
                const scoreAway = match.result.scoreAway ?? 0;

                if (scoreHome > scoreAway) {
                    return teamsInLeague.find(t => t.id === match.homeTeamId) ?? null;
                } else if (scoreAway > scoreHome) {
                    return teamsInLeague.find(t => t.id === match.awayTeamId) ?? null;
                }
                return null;
            }

            // Seed-based výběr: seed_highest_1, seed_lowest_2, atd.
            const seedMatch = selectionType.match(/^(seed_(highest|lowest))_(\d+)$/);
            if (seedMatch) {
                const type = seedMatch[2]; // 'highest' nebo 'lowest'
                const index = parseInt(seedMatch[3]) - 1; // převod na 0-based index

                // Seed-based výběr bere týmy z předchozí fáze playoff
                // Najdeme všechny sloty v předchozích sloupcích šablony
                const previousRoundSlots = [];
                for (let i = 0; i < template.columns.length; i++) {
                    // Přidáme všechny sloty z předchozích sloupců (kromě aktuálního)
                    // Pro zjednodušení bereme všechny sloty ze všech sloupců kromě toho, ve kterém se aktuálně nacházíme
                    // To znamená, že seed-based bude brát týmy ze všech předchozích kol
                    previousRoundSlots.push(...template.columns[i].slots);
                }

                // Najdeme vítěze zápasů v těchto slotech
                const leaguePlayoff = playoffData[season]?.[league] || {};
                const teamsFromPreviousRound = [];

                for (const slotId of previousRoundSlots) {
                    const seriesId = leaguePlayoff[slotId];
                    if (!seriesId) continue;

                    const match = allMatches.find(m => m.id === parseInt(seriesId.replace('series-', '')));
                    if (!match || !match.result) continue; // Pouze dokončené zápasy

                    const scoreHome = match.result.scoreHome ?? 0;
                    const scoreAway = match.result.scoreAway ?? 0;

                    let winnerId;
                    if (scoreHome > scoreAway) {
                        winnerId = match.homeTeamId;
                    } else if (scoreAway > scoreHome) {
                        winnerId = match.awayTeamId;
                    } else {
                        continue;
                    }

                    const winner = teamsInLeague.find(t => t.id === winnerId);
                    if (winner) {
                        // Uložíme tým i s indexem slotu (pozice v předchozí fázi playoff)
                        teamsFromPreviousRound.push({
                            team: winner,
                            slotIndex: previousRoundSlots.indexOf(slotId)
                        });
                    }
                }

                if (teamsFromPreviousRound.length === 0) return null;

                // Seřadíme týmy podle jejich pozice v předchozí fázi playoff (podle slotu)
                // Tím zajistíme, že 1. seed z předchozí fáze zůstane 1. seed v další fázi
                const sortedBySeed = teamsFromPreviousRound.sort((a, b) => a.slotIndex - b.slotIndex);

                if (type === 'highest') {
                    // Nejvyšší seed (od začátku)
                    return sortedBySeed[index]?.team ?? null;
                } else if (type === 'lowest') {
                    // Nejnižší seed (od konce)
                    return sortedBySeed[sortedBySeed.length - 1 - index]?.team ?? null;
                }
            }

            // Clinch-based výběr: clinch_highest_1, clinch_lowest_2, atd.
            const clinchMatch = selectionType.match(/^(clinch_(highest|lowest))_(\d+)$/);
            if (clinchMatch) {
                const type = clinchMatch[2]; // 'highest' nebo 'lowest'
                const index = parseInt(clinchMatch[3]) - 1; // převod na 0-based index

                // Clinch-based výběr bere týmy, které jsou matematicky jisté v dané fázi
                // podle clinch status
                const clinchedTeams = teamsInLeague.filter(t => isTeamLocked(t));

                if (clinchedTeams.length === 0) return null;

                // Seřadíme týmy podle jejich původní pozice v tabulce (seed)
                const sortedBySeed = clinchedTeams.sort((a, b) => {
                    const aPos = teamsByGroup['X']?.findIndex(t => t.id === a.id) ?? 999;
                    const bPos = teamsByGroup['X']?.findIndex(t => t.id === b.id) ?? 999;
                    return aPos - bPos; // nižší index = vyšší seed
                });

                if (type === 'highest') {
                    // Nejvyšší seed (od začátku)
                    return sortedBySeed[index] ?? null;
                } else if (type === 'lowest') {
                    // Nejnižší seed (od konce)
                    return sortedBySeed[sortedBySeed.length - 1 - index] ?? null;
                }
            }

            // Clinch-seed výběr: clinch_seed_1, clinch_seed_2, atd.
            // Vybere tým na konkrétní seed pozici z předchozí fáze playoff, ale jen pokud je matematicky jistý
            const clinchSeedMatch = selectionType.match(/^clinch_seed_(\d+)$/);
            if (clinchSeedMatch) {
                const seedPosition = parseInt(clinchSeedMatch[1]) - 1; // převod na 0-based index

                // Najdeme všechny sloty v předchozích sloupcích šablony
                const previousRoundSlots = [];
                for (let i = 0; i < template.columns.length; i++) {
                    previousRoundSlots.push(...template.columns[i].slots);
                }

                // Najdeme vítěze zápasů v těchto slotech
                const leaguePlayoff = playoffData[season]?.[league] || {};
                const teamsFromPreviousRound = [];

                for (const slotId of previousRoundSlots) {
                    const seriesId = leaguePlayoff[slotId];
                    if (!seriesId) continue;

                    const match = allMatches.find(m => m.id === parseInt(seriesId.replace('series-', '')));
                    if (!match || !match.result) continue; // Pouze dokončené zápasy

                    const scoreHome = match.result.scoreHome ?? 0;
                    const scoreAway = match.result.scoreAway ?? 0;

                    let winnerId;
                    if (scoreHome > scoreAway) {
                        winnerId = match.homeTeamId;
                    } else if (scoreAway > scoreHome) {
                        winnerId = match.awayTeamId;
                    } else {
                        continue;
                    }

                    const winner = teamsInLeague.find(t => t.id === winnerId);
                    if (winner) {
                        teamsFromPreviousRound.push({
                            team: winner,
                            slotIndex: previousRoundSlots.indexOf(slotId)
                        });
                    }
                }

                if (teamsFromPreviousRound.length === 0) return null;

                // Seřadíme týmy podle jejich pozice v předchozí fázi playoff (podle slotu)
                const sortedByPreviousRound = teamsFromPreviousRound.sort((a, b) => a.slotIndex - b.slotIndex);

                // Získáme tým na dané pozici
                const teamAtPosition = sortedByPreviousRound[seedPosition]?.team;
                if (!teamAtPosition) return null;

                // Zkontrolujeme, zda je tento tým matematicky jistý
                if (isTeamLocked(teamAtPosition)) {
                    return teamAtPosition;
                }

                // Tým není matematicky jistý, vracíme null (zůstane prázdné)
                return null;
            }

            // Projected výběr: proj_highest_1, proj_lowest_2, atd.
            const projMatch = selectionType.match(/^(proj_(highest|lowest))_(\d+)$/);
            if (projMatch) {
                const type = projMatch[2]; // 'highest' nebo 'lowest'
                const index = parseInt(projMatch[3]) - 1; // převod na 0-based index

                // Projected výběr bere týmy na základě seedu a struktury playoff
                // bez čekání na dokončené zápasy nebo locked status
                // Vezme sloty z předchozího kola a vypočítá, které týmy by tam měly být

                // Najdeme všechny sloty v šabloně
                const allSlots = [];
                for (const col of template.columns) {
                    allSlots.push(...col.slots);
                }

                // Vypočítáme počet týmů v předchozím kole (polovina počtu slotů)
                // Každý slot má 2 týmy, takže počet týmů = počet slotů
                // Ale pro zjednodušení bereme všechny týmy v lize a seřadíme je podle seedu
                const allTeamsSorted = teamsInLeague.sort((a, b) => {
                    const aPos = teamsByGroup['X']?.findIndex(t => t.id === a.id) ?? 999;
                    const bPos = teamsByGroup['X']?.findIndex(t => t.id === b.id) ?? 999;
                    return aPos - bPos; // nižší index = vyšší seed
                });

                // Vezme top N týmů podle počtu slotů v předchozím kole
                // Pokud máme 8 slotů, vezmeme top 8 týmů
                const teamCount = Math.min(allSlots.length, allTeamsSorted.length);
                const projectedTeams = allTeamsSorted.slice(0, teamCount);

                if (type === 'highest') {
                    // Nejvyšší seed (od začátku)
                    return projectedTeams[index] ?? null;
                } else if (type === 'lowest') {
                    // Nejnižší seed (od konce)
                    return projectedTeams[projectedTeams.length - 1 - index] ?? null;
                }
            }

            // Původní logika pro prev_* výběry
            // Najdeme playoff zápasy z předchozích kol a jejich sloty
            const leaguePlayoff = playoffData[season]?.[league] || {};
            const allSlots = [];
            for (const col of template.columns) {
                allSlots.push(...col.slots);
            }

            // Získáme vítěze z předchozích slotů s jejich pozicí
            const teamsFromPreviousRound = [];
            for (const slotId of allSlots) {
                const seriesId = leaguePlayoff[slotId];
                if (!seriesId) continue;

                const match = allMatches.find(m => m.id === parseInt(seriesId.replace('series-', '')));
                if (!match || !match.result) continue;

                const scoreHome = match.result.scoreHome ?? 0;
                const scoreAway = match.result.scoreAway ?? 0;

                let winnerId;
                if (scoreHome > scoreAway) {
                    winnerId = match.homeTeamId;
                } else if (scoreAway > scoreHome) {
                    winnerId = match.awayTeamId;
                } else {
                    continue;
                }

                const winner = teamsInLeague.find(t => t.id === winnerId);
                if (winner) {
                    teamsFromPreviousRound.push({
                        team: winner,
                        slotIndex: allSlots.indexOf(slotId)
                    });
                }
            }

            if (teamsFromPreviousRound.length === 0) return null;

            // Seřadíme týmy podle jejich pozice v předchozí fázi playoff (podle slotu)
            const sortedBySeed = teamsFromPreviousRound.sort((a, b) => a.slotIndex - b.slotIndex);

            // Parsování dynamického formátu: prev_highest_1, prev_lowest_2, atd.
            const match = selectionType.match(/^(prev_(highest|lowest))_(\d+)$/);
            if (match) {
                const type = match[2]; // 'highest' nebo 'lowest'
                const index = parseInt(match[3]) - 1; // převod na 0-based index

                if (type === 'highest') {
                    // Nejvyšší seed (od začátku)
                    return sortedBySeed[index]?.team ?? null;
                } else if (type === 'lowest') {
                    // Nejnižší seed (od konce)
                    return sortedBySeed[sortedBySeed.length - 1 - index]?.team ?? null;
                }
            }

            // Fallback pro starý formát (pro kompatibilitu)
            switch (selectionType) {
                case 'prev_lowest':
                    return sortedBySeed[sortedBySeed.length - 1]?.team ?? null;
                case 'prev_2nd_lowest':
                    return sortedBySeed[sortedBySeed.length - 2]?.team ?? null;
                case 'prev_highest':
                    return sortedBySeed[0]?.team ?? null;
                case 'prev_2nd_highest':
                    return sortedBySeed[1]?.team ?? null;
                default:
                    return null;
            }
        };

        // Parsování přiřazení pozic
        let positionMap = {};
        if (positionMode === 'manual' && positionAssignments) {
            const assignments = positionAssignments.split(',').map(a => a.trim());
            for (const assignment of assignments) {
                const [slotKey, positionStr] = assignment.split(':');
                if (!slotKey || !positionStr) continue;
                
                // Inteligentní výběr z předchozího kola
                if (positionStr.startsWith('prev_')) {
                    positionMap[slotKey] = { intelligent: positionStr };
                    continue;
                }
                
                // Parsování pozice: "1_A" -> pozice 1, skupina A
                const match = positionStr.match(/^(\d+)_([A-Z])$/);
                if (match) {
                    const position = parseInt(match[1]);
                    const groupChar = match[2];
                    const groupNum = groupChar === 'X' ? 0 : groupChar.charCodeAt(0) - 64;
                    positionMap[slotKey] = { position, group: groupNum };
                }
            }
        } else if (positionMode === 'auto_qf') {
            // Automaticky pro top 8 (1vs8, 2vs7, 3vs6, 4vs5)
            const allTeams = [];
            for (const group of Object.keys(teamsByGroup).sort()) {
                allTeams.push(...teamsByGroup[group]);
            }
            
            let slotIndex = 0;
            for (const column of template.columns) {
                for (const slotId of column.slots) {
                    if (slotIndex < allTeams.length / 2) {
                        positionMap[slotId] = { 
                            position: slotIndex + 1, 
                            group: 'X' 
                        };
                        slotIndex++;
                    }
                }
            }
        } else if (positionMode === 'auto_qf_cross') {
            // Křížově pro čtvrtfinále (4.A vs 4.B, atd.)
            const groups = Object.keys(teamsByGroup).sort();
            if (groups.length >= 2) {
                const groupA = teamsByGroup[groups[0]];
                const groupB = teamsByGroup[groups[1]];
                
                let slotIndex = 0;
                for (const column of template.columns) {
                    for (const slotId of column.slots) {
                        if (slotIndex < Math.min(groupA.length, groupB.length)) {
                            // Křížové přiřazení
                            if (slotIndex % 2 === 0) {
                                positionMap[slotId] = { position: slotIndex / 2 + 1, group: groups[0] === 'X' ? 0 : groups[0].charCodeAt(0) - 64 };
                            } else {
                                positionMap[slotId] = { position: Math.floor(slotIndex / 2) + 1, group: groups[1] === 'X' ? 0 : groups[1].charCodeAt(0) - 64 };
                            }
                            slotIndex++;
                        }
                    }
                }
            }
        } else if (positionMode === 'baraz') {
            // Načtení typu baráže z konfigurace
            const statusData = await LeagueStatus.findAll();
            const barazType = statusData?.[season]?.[league]?.barazType || 'manual';

            // Pokud je manuální režim, neděláme nic automaticky
            if (barazType === 'manual') {
                return { success: true, generated: 0, message: 'Baráž v manuálním režimu - použijte konfiguraci pozic' };
            }

            // Najdeme slot pro baráž
            let barazSlot = null;
            for (const column of template.columns) {
                for (const slotId of column.slots) {
                    if (slotId.toLowerCase().includes('bar') || slotId.toLowerCase().includes('relegation')) {
                        barazSlot = slotId;
                        break;
                    }
                }
                if (barazSlot) break;
            }

            if (!barazSlot) {
                return { success: true, generated: 0, message: 'Nenalezen slot pro baráž' };
            }

            let teamsForBaraz = [];

            if (barazType === 'auto_last2') {
                // Automaticky z posledních 2 míst
                const allTeams = [];
                for (const group of Object.keys(teamsByGroup).sort()) {
                    allTeams.push(...teamsByGroup[group]);
                }
                if (allTeams.length >= 2) {
                    teamsForBaraz = [allTeams[allTeams.length - 2], allTeams[allTeams.length - 1]];
                }
            } else if (barazType === 'auto_last_per_group') {
                // Automaticky z posledního každé skupiny
                const groups = Object.keys(teamsByGroup).sort();
                for (const group of groups) {
                    const groupTeams = teamsByGroup[group];
                    if (groupTeams.length > 0) {
                        teamsForBaraz.push(groupTeams[groupTeams.length - 1]);
                    }
                }
            }

            if (teamsForBaraz.length < 2) {
                return { success: true, generated: 0, message: 'Nedostatek týmů pro baráž' };
            }

            const teamA = teamsForBaraz[0];
            const teamB = teamsForBaraz[1];

            // Používáme tvou definici isTeamLocked
            const teamALocked = isTeamLocked(teamA);
            const teamBLocked = isTeamLocked(teamB);

            // Generujeme zápas POUZE když jsou oba týmy locked
            if (teamALocked && teamBLocked) {
                // Kontrola duplicity
                const matchExists = allMatches.some(m =>
                    m.season === season &&
                    m.liga === league &&
                    ((m.homeTeamId === teamA.id && m.awayTeamId === teamB.id) ||
                        (m.homeTeamId === teamB.id && m.awayTeamId === teamA.id))
                );

                if (!matchExists) {
                    const maxId = allMatches.length > 0 ? Math.max(...allMatches.map(m => m.id || 0)) : 0;
                    const newMatch = {
                        id: maxId + 1,
                        homeTeamId: teamA.id,
                        awayTeamId: teamB.id,
                        datetime: '',
                        season: season,
                        liga: league,
                        isPlayoff: true,
                        bo: null,
                        locked: false,
                        postponed: false,
                        result: null
                    };

                    allMatches.push(newMatch);
                    await Matches.replaceAll(allMatches);

                    let playoffData = await Playoff.findAll() || {};
                    if (!playoffData[season]) playoffData[season] = {};

                    const existingAssignments = playoffData[season][league] || {};
                    playoffData[season][league] = {
                        ...existingAssignments,
                        [barazSlot]: `series-${newMatch.id}`,
                        [`${barazSlot}_t1`]: teamA.name,
                        [`${barazSlot}_t2`]: teamB.name
                    };

                    await Playoff.replaceAll(playoffData);
                    return { success: true, generated: 1 };
                }
            } else if (teamALocked || teamBLocked) {
                // Čekající týmy - uložíme jen když je alespoň jeden locked
                let playoffData = await Playoff.findAll() || {};
                if (!playoffData[season]) playoffData[season] = {};
                const existingAssignments = playoffData[season][league] || {};

                if (teamALocked) existingAssignments[`${barazSlot}_t1`] = teamA.name;
                if (teamBLocked) existingAssignments[`${barazSlot}_t2`] = teamB.name;

                playoffData[season][league] = existingAssignments;
                await Playoff.replaceAll(playoffData);
                return { success: true, generated: 0 };
            } else {
                // Žádný tým není locked - neděláme nic
                return { success: true, generated: 0, message: 'Žádný tým není locked pro baráž' };
            }
        }

        // Generování playoff zápasů pro locked týmy
        const newMatches = [];
        const slotAssignments = {};
        let slotIndex = 0;

        // Mapování slotů na jejich "děti" (další fáze)
        const slotToChildren = {};
        for (let i = 0; i < template.columns.length - 1; i++) {
            const currentColumn = template.columns[i];
            const nextColumn = template.columns[i + 1];
            
            // Předpoklad: sloty jsou párovány (0->0, 1->1, atd.)
            for (let j = 0; j < Math.min(currentColumn.slots.length, nextColumn.slots.length); j += 2) {
                const parentSlot1 = currentColumn.slots[j];
                const parentSlot2 = currentColumn.slots[j + 1];
                const childSlot = nextColumn.slots[Math.floor(j / 2)];
                
                if (parentSlot1 && parentSlot2 && childSlot) {
                    slotToChildren[childSlot] = [parentSlot1, parentSlot2];
                }
            }
        }

        for (const column of template.columns) {
            for (const slotId of column.slots) {
                const t1Key = `${slotId}_t1`;
                const t2Key = `${slotId}_t2`;
                const posInfo1 = positionMap[t1Key];
                const posInfo2 = positionMap[t2Key];

                if (!posInfo1 && !posInfo2) {
                    slotIndex++;
                    continue;
                }

                // Získání týmu 1
                let teamA = null;
                if (posInfo1) {
                    if (posInfo1.intelligent) {
                        teamA = getTeamByIntelligentSelection(posInfo1.intelligent, allPlayoffData);
                    } else if (posInfo1.position) {
                        teamA = getTeamAtPosition(posInfo1.position, posInfo1.group);
                    }
                }

                // Získání týmu 2
                let teamB = null;
                if (posInfo2) {
                    if (posInfo2.intelligent) {
                        teamB = getTeamByIntelligentSelection(posInfo2.intelligent, allPlayoffData);
                    } else if (posInfo2.position) {
                        teamB = getTeamAtPosition(posInfo2.position, posInfo2.group);
                    }
                }

                const teamALocked = teamA && isTeamLocked(teamA);
                const teamBLocked = teamB && isTeamLocked(teamB);

                if (teamA && teamB && teamALocked && teamBLocked) {
                    // KONTROLA DUPLICITY:
                    const matchExists = allMatches.some(m =>
                        m.season === season &&
                        m.liga === league &&
                        ((m.homeTeamId === teamA.id && m.awayTeamId === teamB.id) ||
                            (m.homeTeamId === teamB.id && m.awayTeamId === teamA.id))
                    );

                    if (!matchExists) {
                        const maxId = allMatches.length > 0 ? Math.max(...allMatches.map(m => m.id || 0)) : 0;
                        const newMatch = {
                            id: maxId + 1,
                            homeTeamId: teamA.id,
                            awayTeamId: teamB.id,
                            datetime: '',
                            season: season,
                            liga: league,
                            isPlayoff: true,
                            bo: null,
                            locked: false,
                            postponed: false,
                            result: null
                        };

                        newMatches.push(newMatch);
                        allMatches.push(newMatch);

                        slotAssignments[slotId] = `series-${newMatch.id}`;
                        slotAssignments[`${slotId}_t1`] = teamA.name;
                        slotAssignments[`${slotId}_t2`] = teamB.name;
                    }

                    // Kontrola, zda můžeme automaticky vytvořit zápas v další fázi
                    const parentSlots = slotToChildren[slotId];
                    if (parentSlots) {
                        const parent1Locked = slotAssignments[parentSlots[0]] !== undefined;
                        const parent2Locked = slotAssignments[parentSlots[1]] !== undefined;
                        
                        if (parent1Locked && parent2Locked) {
                            slotAssignments[`${slotId}_readyForNext`] = true;
                        }
                    }
                } else if (teamALocked || teamBLocked) {
                    // Pokud je locked jen jeden, uložíme ho jako čekající tým
                    if (teamALocked && teamA) {
                        slotAssignments[`${slotId}_t1`] = teamA.name;
                    }
                    if (teamBLocked && teamB) {
                        slotAssignments[`${slotId}_t2`] = teamB.name;
                    }
                }

                slotIndex++;
            }
        }

        // Uložení zápasů a přiřazení slotů
        if (newMatches.length > 0 || Object.keys(slotAssignments).length > 0) {
            if (newMatches.length > 0) {
                await Matches.replaceAll(allMatches);
            }

            // Uložení přiřazení slotů (i když nebyly vytvořeny zápasy, ale jsou čekající týmy)
            let playoffData = await Playoff.findAll() || {};
            if (!playoffData[season]) playoffData[season] = {};
            
            const existingAssignments = playoffData[season][league] || {};
            playoffData[season][league] = { ...existingAssignments, ...slotAssignments };
            
            await Playoff.replaceAll(playoffData);

            return { success: true, generated: newMatches.length };
        }

        return { success: true, generated: 0 };
    } catch (error) {
        console.error('Chyba při automatickém generování playoff podle locked pozic:', error);
        return { success: false, message: error.message };
    }
}

// ==========================================
// AUTOMATICKÉ GENEROVÁNÍ PLAYOFF PODLE LOCKED POZIC
// ==========================================
router.post('/playoff/auto-generate-locked', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { season, league, positionMode, positionAssignments } = req.body;

    if (!season || !league || !positionMode) {
        return res.status(400).send('Chybí sezóna, liga nebo režim pozic.');
    }

    const result = await autoGenerateMatchesFromLockedPositions(season, league, positionMode, positionAssignments);
    
    if (result.success) {
        await logAdminAction(req.session.user, "PLAYOFF_AUTO_GENERATE_LOCKED", `Automaticky generováno ${result.generated} playoff zápasů pro ${league} (${season}) podle locked pozic`, 'playoff', null, req);
        res.redirect(`/admin/playoff?league=${encodeURIComponent(league)}`);
    } else {
        return res.status(500).send('Nepodařilo se vygenerovat playoff: ' + escapeHtml(result.message));
    }
});

// ==========================================
// ULOŽENÍ KONFIGURACE POZIC PRO AUTOMATICKÉ PLAYOFF
// ==========================================
router.post('/playoff/save-position-config', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { season, league, barazType } = req.body;

    if (!season || !league) {
        return res.status(400).send('Chybí sezóna nebo liga.');
    }

    try {
        // Zpracování dynamických formulářů
        const configParts = [];
        
        // Najdeme všechny parametry ve formátu slotId_t1_pos, slotId_t1_group, atd.
        for (const key in req.body) {
            if (key.endsWith('_pos')) {
                const slotId = key.replace('_pos', '');
                const teamSide = slotId.slice(-2); // 't1' nebo 't2'
                const slotBase = slotId.slice(0, -3); // např. 'qf1'
                
                const pos = req.body[key];
                const group = req.body[`${slotBase}_${teamSide}_group`] || '';
                
                if (pos && pos !== '') {
                    // Pro inteligentní výběr (prev_*) nepřidáváme skupinu
                    if (pos.startsWith('prev_')) {
                        configParts.push(`${slotId}:${pos}`);
                    } else {
                        const positionStr = group ? `${pos}_${group}` : `${pos}_X`;
                        configParts.push(`${slotId}:${positionStr}`);
                    }
                }
            }
        }

        const positionAssignments = configParts.join(',');

        // Uložení konfigurace do LeagueStatus
        let statusData = await LeagueStatus.findAll();
        if (!statusData || Object.keys(statusData).length === 0) statusData = {};

        if (!statusData[season]) statusData[season] = {};
        if (!statusData[season][league]) statusData[season][league] = {};

        statusData[season][league].playoffPositionConfig = positionAssignments;
        statusData[season][league].barazType = barazType || 'manual';

        await LeagueStatus.replaceAll(statusData);

        await logAdminAction(req.session.user, "PLAYOFF_POSITION_CONFIG", `Uložena konfigurace pozic pro ${league} (${season}) - Typ baráže: ${barazType || 'manual'}, počet přiřazení: ${configParts.length}`, 'playoff', null, req, 'info', true);
        
        res.redirect(`/admin/playoff?league=${encodeURIComponent(league)}`);
    } catch (error) {
        console.error('Chyba při ukládání konfigurace pozic:', error);
        return res.status(500).send('Nepodařilo se uložit konfiguraci: ' + escapeHtml(error.message));
    }
});

function playoffFormatKey(leagueObj) {
    const key = leagueObj?.playoffFormat;
    return key && key !== 'none' ? key : '';
}

function nextFormatKey(templates, league, suffix) {
    const base = String(league || 'liga')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 24) || 'liga';
    const tail = String(suffix || 'playoff').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'playoff';
    let key = `${base}_${tail}`;
    let number = 2;
    while (templates[key]) {
        key = `${base}_${tail}_${number}`;
        number += 1;
    }
    return key;
}

function templateReferencesLeague(template, leagueName) {
    return Object.values(template?.rules || {}).some(sides =>
        ['home', 'away'].some(side => sides?.[side]?.league === leagueName)
    );
}

function standingsForLeague(teams, leagueObj, season, matches, leagueName, calculateClinchStatusesForGroup, clinchMode) {
    return buildLeagueTable(teams, leagueObj, season, matches, leagueName, calculateClinchStatusesForGroup, clinchMode);
}

function teamNameById(teams, id) {
    const team = (teams || []).find(item => String(item.id) === String(id));
    return team ? team.name : '';
}

function redirectPlayoff(res, league, query) {
    const params = new URLSearchParams();
    params.set('league', league);
    Object.entries(query || {}).forEach(([key, value]) => {
        if (value) params.set(key, String(value));
    });
    res.redirect(`/admin/playoff?${params.toString()}`);
}

function rejectBadCsrf(req, res) {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        res.status(403).send('Neplatný CSRF token');
        return true;
    }
    return false;
}

async function loadLeaguePlayoffBundle(season, league) {
    const [allSeasonData, allTemplates, allMatches, allTeams, playoffData, statusData, teamBonusData] = await Promise.all([
        Leagues.findAll(),
        PlayoffTemplates.findAll(),
        Matches.findAll(),
        Teams.findAll(),
        Playoff.findAll(),
        LeagueStatus.findAll(),
        TeamBonuses.findAll()
    ]);
    const leagues = allSeasonData?.[season]?.leagues || [];
    const leagueObj = leagues.find(item => item.name === league) || null;
    const formatKey = playoffFormatKey(leagueObj);
    const templates = allTemplates || {};
    const template = await upgradeAndPersistPlayoffTemplate(templates, formatKey);
    const seasonTeams = refreshStandingsStats(
        (allTeams || []).filter(team => team.active === true && team.season === season),
        allMatches || [],
        season,
        teamBonusData || {}
    );
    return {
        allSeasonData: allSeasonData || {},
        templates,
        template,
        formatKey,
        leagueObj,
        matches: allMatches || [],
        teams: seasonTeams.filter(team => team.liga === league),
        seasonTeams,
        leagues,
        playoffData: playoffData || {},
        savedSlots: playoffData?.[season]?.[league] || {},
        positionConfig: statusData?.[season]?.[league]?.playoffPositionConfig || ''
    };
}

async function upgradeAndPersistPlayoffTemplate(templates, formatKey) {
    if (!formatKey || formatKey === 'none') return null;
    const result = upgradeLegacySemifinalSeedingWithStatus(
        templates[formatKey] || null
    );
    if (result.template) templates[formatKey] = result.template;
    if (result.upgraded) {
        const saved = await PlayoffTemplates.updateOne({}, { [formatKey]: result.template }, { upsert: true });
        if (!saved) console.error(`Chyba při uložení modernizované šablony playoff ${formatKey}.`);
    }
    return result.template;
}

async function assignLeagueFormat(season, league, formatKey) {
    const allSeasonData = await Leagues.findAll();
    const leagueObj = (allSeasonData?.[season]?.leagues || []).find(item => item.name === league);
    if (!leagueObj) return false;
    leagueObj.playoffFormat = formatKey;
    await Leagues.replaceAll(allSeasonData);
    return true;
}

async function writePlayoffSlots(playoffData, season, league, slots) {
    if (!playoffData[season]) playoffData[season] = {};
    playoffData[season][league] = slots;
    await Playoff.replaceAll(playoffData);
}

function mergeSlotPatch(slots, patch) {
    const next = { ...slots };
    Object.entries(patch || {}).forEach(([key, value]) => {
        if (value === '' || value === undefined || value === null) delete next[key];
        else next[key] = value;
    });
    return next;
}

async function applyPlayoffRules(season, league, options = {}) {
    const bundle = await loadLeaguePlayoffBundle(season, league);
    const hasRules = bundle.template && bundle.template.rules && Object.keys(bundle.template.rules).length > 0;
    if (!hasRules) return { handled: false, lines: [], created: 0, filled: 0 };

    const { calculateClinchStatusesForGroup } = require('../utils/fileUtils');
    const seasonMatches = bundle.matches.filter(match => match.season === season);
    const standing = standingsForLeague(
        bundle.teams,
        bundle.leagueObj,
        season,
        seasonMatches,
        league,
        calculateClinchStatusesForGroup
    );
    const teamsByGroup = standing.teamsByGroup;
    const lockedIds = [...standing.lockedIds];
    const needed = new Set([league]);
    Object.values(bundle.template.rules || {}).forEach(sides => {
        ['home', 'away'].forEach(side => {
            const rule = sides?.[side];
            if (!rule) return;
            if (rule.league) needed.add(rule.league);
            if (rule.phase === 'playoff') needed.add(rule.league || league);
        });
    });
    const tables = {};
    const playoffRanks = {};
    needed.forEach(name => {
        if (name === league) {
            tables[name] = standing;
            playoffRanks[name] = playoffRanking(
                bundle.template,
                bundle.savedSlots,
                seasonMatches,
                bundle.teams,
                season,
                league
            );
            return;
        }
        const leagueObj = (bundle.leagues || []).find(item => item.name === name) || null;
        const foreignTeams = (bundle.seasonTeams || []).filter(team => team.liga === name);
        tables[name] = standingsForLeague(
            foreignTeams,
            leagueObj,
            season,
            seasonMatches,
            name,
            calculateClinchStatusesForGroup
        );
        const format = leagueObj?.playoffFormat;
        const foreignTemplate = format && bundle.templates ? bundle.templates[format] : null;
        playoffRanks[name] = playoffRanking(
            foreignTemplate,
            bundle.playoffData?.[season]?.[name] || {},
            seasonMatches,
            foreignTeams,
            season,
            name
        );
    });

    const savedSlots = { ...bundle.savedSlots };
    const lines = planPlayoffFill({
        template: bundle.template,
        positionConfig: bundle.positionConfig,
        season,
        savedSlots,
        teams: bundle.teams,
        teamsByGroup,
        tables,
        playoffRanks,
        leagueName: league,
        lockedIds,
        matches: seasonMatches,
        onlySlot: options.onlySlot || ''
    });
    if (options.dryRun) {
        return {
            handled: true,
            lines,
            created: 0,
            filled: 0,
            reassigned: 0,
            conflicts: lines.filter(line => line.action === 'conflict').length
        };
    }

    const allMatches = bundle.matches;
    let maxId = allMatches.reduce((max, match) => Math.max(max, Number(match.id) || 0), 0);
    let matchesChanged = false;
    let slotsChanged = false;
    let created = 0;
    let filled = 0;
    let reassigned = 0;
    let conflicts = 0;
    const clearSideAssignments = line => {
        (line.clearSides || []).forEach(side => {
            const suffix = side === 'home' ? 't1' : 't2';
            [suffix, `${suffix}id`, `${suffix}league`].forEach(part => {
                delete savedSlots[`${line.slotId}_${part}`];
            });
            slotsChanged = true;
        });
    };
    const writeSide = (slotId, suffix, id, name, teamLeague) => {
        savedSlots[`${slotId}_${suffix}id`] = String(id);
        savedSlots[`${slotId}_${suffix}`] = name || '';
        if (teamLeague) savedSlots[`${slotId}_${suffix}league`] = teamLeague;
        else delete savedSlots[`${slotId}_${suffix}league`];
        slotsChanged = true;
    };

    for (const line of lines) {
        if (line.action === 'conflict') {
            conflicts += 1;
            continue;
        }
        if (line.action !== 'reassign') clearSideAssignments(line);
        if (line.action === 'clear-stale') {
            delete savedSlots[line.slotId];
            slotsChanged = true;
            continue;
        }
        if (line.action === 'fill' && Array.isArray(line.fills)) {
            line.fills.forEach(side => writeSide(line.slotId, side.side === 'home' ? 't1' : 't2', side.id, side.name, side.league));
            if (line.fills.length) filled += 1;
            continue;
        }
        if (line.action === 'reassign') {
            const homeId = Number(line.homeId);
            const awayId = Number(line.awayId);
            const matchId = Number(line.matchId);
            const linkedMatch = allMatches.find(match =>
                Number(match.id) === matchId &&
                match.season === season &&
                match.liga === league &&
                match.isPlayoff
            );
            if (!linkedMatch || linkedMatch.locked === true || hasExistingMatchResult(linkedMatch)) {
                conflicts += 1;
                continue;
            }
            const updated = await Matches.updateOne({
                id: linkedMatch.id,
                result: null,
                locked: { $ne: true },
                $nor: [{
                    playedMatches: {
                        $elemMatch: {
                            scoreHome: { $ne: null },
                            scoreAway: { $ne: null }
                        }
                    }
                }]
            }, { homeTeamId: homeId, awayTeamId: awayId });
            if (!updated) {
                conflicts += 1;
                continue;
            }
            clearSideAssignments(line);
            linkedMatch.homeTeamId = homeId;
            linkedMatch.awayTeamId = awayId;
            savedSlots[line.slotId] = `series-${linkedMatch.id}`;
            writeSide(line.slotId, 't1', homeId, line.homeName, line.homeLeague);
            writeSide(line.slotId, 't2', awayId, line.awayName, line.awayLeague);
            reassigned += 1;
            continue;
        }
        if (line.action !== 'create') continue;
        const homeId = Number(line.homeId);
        const awayId = Number(line.awayId);
        if (!homeId || !awayId || homeId === awayId) continue;
        const existing = allMatches.find(match =>
            match.season === season &&
            match.liga === league &&
            match.isPlayoff &&
            ((Number(match.homeTeamId) === homeId && Number(match.awayTeamId) === awayId) ||
                (Number(match.homeTeamId) === awayId && Number(match.awayTeamId) === homeId))
        );
        let matchId = existing ? existing.id : null;
        if (!existing) {
            maxId += 1;
            matchId = maxId;
            const foreignTeam = (line.homeLeague && line.homeLeague !== league) || (line.awayLeague && line.awayLeague !== league);
            allMatches.push({
                id: matchId,
                homeTeamId: homeId,
                awayTeamId: awayId,
                datetime: '',
                season,
                liga: league,
                isPlayoff: true,
                isBaraz: Boolean(foreignTeam),
                bo: null,
                locked: false,
                postponed: false,
                result: null
            });
            matchesChanged = true;
        }
        savedSlots[line.slotId] = `series-${matchId}`;
        writeSide(line.slotId, 't1', homeId, line.homeName, line.homeLeague);
        writeSide(line.slotId, 't2', awayId, line.awayName, line.awayLeague);
        created += 1;
    }

    if (matchesChanged) await Matches.replaceAll(allMatches);
    if (slotsChanged) await writePlayoffSlots(bundle.playoffData, season, league, savedSlots);
    return { handled: true, lines, created, filled, reassigned, conflicts };
}

// ==========================================
// AUTOMATICKÁ KONTROLA A VYTVOŘENÍ PLAYOFF ZÁPASŮ
// ==========================================
async function refreshDependentPlayoffs(season, sourceLeague) {
    const [allSeasonData, templates] = await Promise.all([
        Leagues.findAll(),
        PlayoffTemplates.findAll()
    ]);
    const leagues = allSeasonData?.[season]?.leagues || [];
    for (const leagueObj of leagues) {
        if (!leagueObj?.name || leagueObj.name === sourceLeague) continue;
        const template = templates?.[leagueObj.playoffFormat];
        if (!templateReferencesLeague(template, sourceLeague)) continue;
        await applyPlayoffRules(season, leagueObj.name, { dryRun: false });
    }
}

async function checkAndCreatePlayoffMatches(season, league) {
    try {
        const ruled = await applyPlayoffRules(season, league, { dryRun: false });
        await refreshDependentPlayoffs(season, league);
        if (ruled.handled) return;

        // Načtení konfigurace pozic
        const statusData = await LeagueStatus.findAll();
        const positionConfig = statusData?.[season]?.[league]?.playoffPositionConfig;

        if (!positionConfig) return; // Žádná konfigurace

        // Načtení dat
        const [allSeasonData, allTemplates, allMatches, allTeams] = await Promise.all([
            Leagues.findAll(),
            PlayoffTemplates.findAll(),
            Matches.findAll(),
            Teams.findAll()
        ]);

        const selectedSeasonData = allSeasonData[season];
        if (!selectedSeasonData || !selectedSeasonData.leagues) return;

        const leagueObj = selectedSeasonData.leagues.find(l => l.name === league);
        if (!leagueObj) return;

        const playoffFormat = leagueObj.playoffFormat || 'none';
        const template = allTemplates[playoffFormat];
        if (!template) return;

        // Načtení tabulky ligy s clinch status
        const teamsInLeague = allTeams.filter(t => t.active === true && t.season === season && t.liga === league);

        // Seřazení týmů a výpočet clinch status
        const teamsByGroup = {};
        teamsInLeague.forEach((team) => {
            const groupLetter = leagueObj.isMultigroup && team.group ? String.fromCharCode(team.group + 64) : 'X';
            if (!teamsByGroup[groupLetter]) teamsByGroup[groupLetter] = [];
            teamsByGroup[groupLetter].push(team);
        });

        // Výpočet scores (gólů) pro všechny týmy v lize
        const scores = {};
        teamsInLeague.forEach(t => {
            const teamStats = t.stats?.[season] || {};
            if (!scores[t.id]) scores[t.id] = {};
            if (teamStats.gf != null) scores[t.id].gf = Number(teamStats.gf) || 0;
            if (teamStats.ga != null) scores[t.id].ga = Number(teamStats.ga) || 0;
        });

        for (const group of Object.keys(teamsByGroup)) {
            teamsByGroup[group] = rankTeams(teamsByGroup[group], {
                season,
                matches: allMatches,
                liga: league,
                scores,
                criteria: getStandingsCriteria(leagueObj, 'group')
            });
            teamsByGroup[group] = calculateClinchStatusesForGroup(
                teamsByGroup[group],
                leagueObj,
                season,
                'cascade',
                scores,
                allMatches,
                league
            );
        }

        const positionMap = {}; // slotId -> { t1: {position, group}, t2: {position, group} }
        const assignments = positionConfig.split(',').map(a => a.trim());
        for (const assignment of assignments) {
            const [key, positionStr] = assignment.split(':');
            if (!key || !positionStr) continue;

            // Parsování klíče: slotId_t1 nebo slotId_t2
            const keyMatch = key.match(/^(.+)_(t1|t2)$/);
            if (!keyMatch) continue;

            const slotId = keyMatch[1];
            const teamSide = keyMatch[2]; // 't1' nebo 't2'

            // Parsování pozice: 1_A -> pozice 1, skupina A
            const posMatch = positionStr.match(/^(\d+)_([A-Z])$/);
            if (!posMatch) continue;

            const position = parseInt(posMatch[1]);
            const groupChar = posMatch[2];
            const groupNum = groupChar === 'X' ? 0 : groupChar.charCodeAt(0) - 64;

            if (!positionMap[slotId]) positionMap[slotId] = {};
            positionMap[slotId][teamSide] = {position, group: groupNum};
        }

        // Načtení existujících playoff dat
        let playoffData = await Playoff.findAll() || {};
        if (!playoffData[season]) playoffData[season] = {};
        const existingAssignments = playoffData[season][league] || {};

        // Kontrola existujících playoff zápasů
        const existingPlayoffMatches = allMatches.filter(m => m.season === season && m.liga === league && m.isPlayoff);

        // Generování playoff zápasů a čekajících týmů pro locked týmy
        // Pouze pro první sloupec (první fázi playoff) - další fáze berou vítězové z předchozích zápasů
        const newMatches = [];
        const slotAssignments = {};

        for (const column of template.columns) {
            for (const slotId of column.slots) {
                const posInfo = positionMap[slotId];

                // Pokud pro tento slot nemáme přiřazené týmy, přeskakujeme
                if (!posInfo) continue;

                const teamA = posInfo.t1 ? getTeamAtPosition(posInfo.t1.position, posInfo.t1.group) : null;
                const teamB = posInfo.t2 ? getTeamAtPosition(posInfo.t2.position, posInfo.t2.group) : null;

                const teamALocked = teamA && isTeamLocked(teamA);
                const teamBLocked = teamB && isTeamLocked(teamB);

                // 1. Aktualizace čekajících týmů v pavouku
                if (teamALocked || teamBLocked) {
                    if (teamALocked) slotAssignments[`${slotId}_t1`] = teamA.name;
                    if (teamBLocked) slotAssignments[`${slotId}_t2`] = teamB.name;
                }

                // 2. Vytvoření zápasu, pokud jsou oba locked
                if (teamALocked && teamBLocked) {
                    const matchExists = existingPlayoffMatches.some(m =>
                        (m.homeTeamId === teamA.id && m.awayTeamId === teamB.id) ||
                        (m.homeTeamId === teamB.id && m.awayTeamId === teamA.id)
                    );

                    if (!matchExists) {
                        const maxId = allMatches.length > 0 ? Math.max(...allMatches.map(m => m.id || 0)) : 0;
                        const newMatch = {
                            id: maxId + 1,
                            homeTeamId: teamA.id,
                            awayTeamId: teamB.id,
                            datetime: '',
                            season: season,
                            liga: league,
                            isPlayoff: true,
                            bo: null,
                            locked: false,
                            postponed: false,
                            result: null
                        };

                        newMatches.push(newMatch);
                        allMatches.push(newMatch);
                        slotAssignments[slotId] = `series-${newMatch.id}`;
                    }
                }
            }
        }

        // Uložení nových zápasů
        if (newMatches.length > 0) {
            await Matches.replaceAll(allMatches);
        }

        // Uložení přiřazení slotů (včetně čekajících týmů)
        if (Object.keys(slotAssignments).length > 0) {
            playoffData[season][league] = {...existingAssignments, ...slotAssignments};
            await Playoff.replaceAll(playoffData);
        }
    } catch (error) {
        console.error('Chyba při automatické kontrole playoff:', error);
    }
}

// ==========================================
// FUNKCE PRO AUTOMATICKÝ POSTUP VÍTĚZŮ
// ==========================================
async function checkAndPropagateWinners(season, league) {
    try {
        // Načtení konfigurace ligy v dané sezóně
        const allSeasonData = await Leagues.findAll();
        const leagueObj = (allSeasonData?.[season]?.leagues || []).find(item => item.name === league);
        if (!leagueObj) return;

        const playoffFormat = leagueObj.playoffFormat || 'none';
        if (playoffFormat === 'none') return;

        // Načtení šablony
        const allTemplates = await PlayoffTemplates.findAll() || {};
        const template = allTemplates[playoffFormat];
        if (!template || !template.slotParents) return;
        if (template.rules && Object.keys(template.rules).length) return;

        // Načtení všech zápasů
        const allMatches = await Matches.findAll();
        const playoffMatches = allMatches.filter(m => m.season === season && m.liga === league && m.isPlayoff);

        // Načtení playoff dat
        let playoffData = await Playoff.findAll() || {};
        if (!playoffData[season]) playoffData[season] = {};
        const existingAssignments = playoffData[season][league] || {};

        // Načtení týmů
        const allTeams = await Teams.findAll();
        const teamsMap = new Map(allTeams.map(t => [t.id, t]));

        const slotAssignments = {};

        // Procházíme všechny sloty definované v parent-child vztazích
        for (const [slotId, parentSlots] of Object.entries(template.slotParents)) {
            // Pokud slot nemá žádné parenty, přeskočíme (první fáze)
            if (!parentSlots || parentSlots.length === 0) continue;

            // Zjistíme, zda jsou všichni parentové hotovi (mají vítěze)
            const winners = [];
            for (const parentSlot of parentSlots) {
                // Parent slot může být buď "slotId_winner" nebo přímo "slotId"
                const actualParentSlot = parentSlot.endsWith('_winner') ? parentSlot.replace('_winner', '') : parentSlot;
                
                // Najdeme zápas přiřazený k parent slotu
                const parentMatchId = existingAssignments[actualParentSlot];
                if (!parentMatchId || !parentMatchId.startsWith('series-')) {
                    // Parent slot nemá přiřazený zápas
                    winners.push(null);
                    continue;
                }

                const matchId = parseInt(parentMatchId.replace('series-', ''));
                const match = playoffMatches.find(m => m.id === matchId);
                
                if (!match || !match.result) {
                    // Zápas nemá výsledek
                    winners.push(null);
                    continue;
                }

                // Zjistíme vítěze
                const homeTeam = teamsMap.get(match.homeTeamId);
                const awayTeam = teamsMap.get(match.awayTeamId);
                
                let winner = null;
                if (match.result.home > match.result.away) {
                    winner = homeTeam;
                } else if (match.result.away > match.result.home) {
                    winner = awayTeam;
                }

                winners.push(winner);
            }

            // Pokud jsou všichni parentové hotovi, aktualizujeme child slot
            if (winners.every(w => w !== null)) {
                // Pokud je jen jeden parent (např. playin vítěz do ČF)
                if (winners.length === 1) {
                    slotAssignments[`${slotId}_t1`] = winners[0].name;
                } else if (winners.length === 2) {
                    // Pokud jsou dva parentové (např. vítězové dvou ČF do SF)
                    slotAssignments[`${slotId}_t1`] = winners[0].name;
                    slotAssignments[`${slotId}_t2`] = winners[1].name;
                }
            }
        }

        // Uložení přiřazení slotů
        if (Object.keys(slotAssignments).length > 0) {
            playoffData[season][league] = {...existingAssignments, ...slotAssignments};
            await Playoff.replaceAll(playoffData);
        }
    } catch (error) {
        console.error('Chyba při automatickém postupu vítězů:', error);
    }
}

router.get('/togglePostponed/:id', requireAdmin, async (req, res) => {
    const matchId = parseInt(req.params.id);
    const matches = await Matches.findAll();
    const match = matches.find(m => m.id === matchId);
    if (!match) return renderErrorHtml(res, "Tenhle zápas v rozpisu neexistuje – asi ho odpískali od stolu.", 404);

    match.postponed = !match.postponed;

    // Uložení do MongoDB
    await Matches.replaceAll(matches);
    
    await logAdminAction(req.session.user, "ODLOŽENÍ_ZÁPASU", `Zápas ID ${matchId} byl ${match.postponed ? 'ODLOŽEN' : 'VRÁCEN DO BĚŽNÉHO STAVU'}`, 'match', matchId, req);
    res.redirect(`/admin?liga=${encodeURIComponent(match.liga)}&season=${encodeURIComponent(match.season)}`);
});

function escapeStandingsAdminHtml(value) {
    return escapeHtml(String(value ?? ''));
}

function getSubmittedTeamValues(body, fieldName) {
    const values = {};
    const nestedValues = body[fieldName];
    if (nestedValues && typeof nestedValues === 'object' && !Array.isArray(nestedValues)) {
        Object.assign(values, nestedValues);
    } else if (Array.isArray(nestedValues)) {
        nestedValues.forEach((value, index) => {
            if (value !== undefined) values[String(index)] = value;
        });
    }

    const prefix = `${fieldName}_`;
    Object.entries(body).forEach(([key, value]) => {
        if (key.startsWith(prefix)) values[key.slice(prefix.length)] = value;
    });
    return values;
}

router.get('/standings', requireAdmin, async (req, res) => {
    const [allSeasonData, chosenSeason, allTeams] = await Promise.all([
        Leagues.findAll(),
        ChosenSeason.findAll(),
        Teams.findAll()
    ]);
    const seasons = Object.keys(allSeasonData)
        .filter(value => Array.isArray(allSeasonData[value]?.leagues))
        .sort((a, b) => b.localeCompare(a));
    const season = seasons.includes(req.query.season)
        ? req.query.season
        : (seasons.includes(chosenSeason) ? chosenSeason : seasons[0]);
    const leagues = allSeasonData[season]?.leagues || [];
    const leagueName = leagues.some(league => league.name === req.query.liga)
        ? req.query.liga
        : leagues[0]?.name;
    const league = leagues.find(item => item.name === leagueName);
    const teams = allTeams
        .filter(team => team.season === season && team.liga === leagueName)
        .sort((first, second) =>
            Number(first.group || 0) - Number(second.group || 0) ||
            String(first.name || '').localeCompare(String(second.name || ''), 'cs')
        );
    const criteriaFor = phase => getStandingsCriteria(league || {}, phase).map(criterion =>
        typeof criterion === 'string' ? criterion : criterion?.type
    );
    const criterionEditor = (phase, title, allowedCriteria) => {
        const selected = criteriaFor(phase);
        const priority = new Map(selected.map((criterion, index) => [criterion, index + 1]));
        return `
          <fieldset class="section-card" style="padding:18px; margin:18px 0;">
            <legend><strong>${title}</strong></legend>
            <p>Zadej pořadí kritérií. Prázdné pole znamená, že se kritérium nepoužije. Menší číslo má vyšší prioritu.</p>
            <div style="display:grid; grid-template-columns:minmax(220px, 1fr) 100px; gap:8px; align-items:center;">
              ${allowedCriteria.map(criterion => {
                  const fixed = phase !== 'crossGroup' && criterion.key === 'points';
                  const position = fixed ? 1 : (priority.get(criterion.key) || '');
                  return `<label for="priority-${phase}-${criterion.key}" title="${escapeStandingsAdminHtml(criterion.description)}">${escapeStandingsAdminHtml(criterion.label)}</label>
                    <input id="priority-${phase}-${criterion.key}" type="number" min="1" max="${allowedCriteria.length}" step="1"
                      name="priority[${phase}][${criterion.key}]" value="${position}" ${fixed ? 'readonly aria-readonly="true"' : ''}
                      aria-label="Priorita ${escapeStandingsAdminHtml(criterion.label)} pro ${title}" style="width:80px;">`;
              }).join('')}
            </div>
          </fieldset>`;
    };
    const groupCriteria = STANDINGS_CRITERIA.filter(criterion => criterion.key !== 'groupRank');
    const crossGroupCriteria = STANDINGS_CRITERIA.filter(criterion => !criterion.groupOnly);
    const hasSeedingRule = ['group', 'groupInProgress', 'crossGroup'].some(phase =>
        criteriaFor(phase).includes('seeding')
    );
    const csrf = escapeStandingsAdminHtml(req.session.csrfToken || '');
    const html = `<!DOCTYPE html>
<html lang="cs">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pravidla pořadí a nasazení</title>
  <link rel="stylesheet" href="/css/styles.css">
  <link rel="icon" href="/images/logo.png">
</head>
<body class="usersite">
  <main class="admin_site">
    <h1>Pravidla pořadí a nasazení</h1>
    <p>Vyber soutěž a sezonu a sestav pořadí kritérií. Pravidla základní skupiny se používají také pro konečné clinch výpočty; průběžná tabulka může mít samostatná pravidla. Křížová tabulka má vlastní pořadí.</p>
    <form method="GET" action="/admin/standings" style="display:flex; flex-wrap:wrap; gap:12px; align-items:end; margin:20px 0;">
      <label>Sezona
        <select class="league-select" name="season" onchange="this.form.submit()">
          ${seasons.map(value => `<option value="${escapeStandingsAdminHtml(value)}" ${value === season ? 'selected' : ''}>${escapeStandingsAdminHtml(value)}</option>`).join('')}
        </select>
      </label>
      <label>Soutěž / turnaj
        <select class="league-select" name="liga" onchange="this.form.submit()">
          ${leagues.map(item => `<option value="${escapeStandingsAdminHtml(item.name)}" ${item.name === leagueName ? 'selected' : ''}>${escapeStandingsAdminHtml(item.name)}</option>`).join('')}
        </select>
      </label>
      <noscript><button class="action-btn edit-btn" type="submit">Zobrazit</button></noscript>
    </form>
    ${req.query.saved === '1' ? '<p role="status">Pravidla pořadí a nasazení byla uložena.</p>' : ''}
    ${league ? `
      <form method="POST" action="/admin/standings">
        <input type="hidden" name="_csrf" value="${csrf}">
        <input type="hidden" name="season" value="${escapeStandingsAdminHtml(season)}">
        <input type="hidden" name="liga" value="${escapeStandingsAdminHtml(leagueName)}">
        <p>Právě ${hasSeedingRule ? 'je' : 'není'} v některém pořadí aktivní seeding. Nižší nasazení je lepší; nevyplněné hodnoty se řadí za zadané. Při aktivním seedu musí být zadaná čísla jedinečná.</p>
        <p><strong>Bilance mimo minitabulku:</strong> při přetrvávající shodě porovnává body, rozdíl skóre a vstřelené góly v zápasech proti nejlépe umístěnému týmu mimo nerozhodnou skupinu; další kritérium obdobně použije druhého nejlépe umístěného soupeře.</p>
        ${criterionEditor('group', 'Konečné pořadí skupiny (také clinch)', groupCriteria)}
        ${criterionEditor('groupInProgress', 'Průběžné pořadí skupiny', groupCriteria)}
        ${criterionEditor('crossGroup', 'Křížové pořadí', crossGroupCriteria)}
        <h2>Nasazení týmů (${teams.length})</h2>
        <p>Nasazení i trestné minuty se ukládají k týmu v této sezoně. Nasazení vyžaduje kladné jedinečné číslo; trestné minuty jsou nezáporné a nula je platná hodnota. Nevyplněné trestné minuty zůstávají neznámé.</p>
        ${teams.length ? `
          <div class="table-container">
            <table class="modern-table">
              <thead><tr><th>Skupina</th><th>Tým</th><th>Seeding</th><th>Trestné minuty</th></tr></thead>
              <tbody>
                ${teams.map(team => {
                    const stats = team.stats?.[season] || {};
                    const value = stats.seeding;
                    const seeding = value !== undefined && value !== null &&
                        Number.isInteger(Number(value)) && Number(value) > 0
                        ? Number(value)
                        : '';
                    const rawPenaltyMinutes = Number(stats.penaltyMinutes);
                    const penaltyMinutes = stats.penaltyMinutes !== undefined &&
                        stats.penaltyMinutes !== null && stats.penaltyMinutes !== '' &&
                        Number.isInteger(rawPenaltyMinutes) && rawPenaltyMinutes >= 0
                        ? rawPenaltyMinutes
                        : '';
                    return `<tr>
                      <td>${escapeStandingsAdminHtml(team.group || '—')}</td>
                      <td>${escapeStandingsAdminHtml(team.name || `Tým ${team.id}`)}</td>
                      <td><input type="number" min="1" step="1" name="seeding_${escapeStandingsAdminHtml(team.id)}" value="${seeding}" aria-label="Seeding: ${escapeStandingsAdminHtml(team.name || team.id)}" style="width:100px;"></td>
                      <td><input type="number" min="0" step="1" name="penaltyMinutes_${escapeStandingsAdminHtml(team.id)}" value="${penaltyMinutes}" aria-label="Trestné minuty: ${escapeStandingsAdminHtml(team.name || team.id)}" style="width:120px;"></td>
                    </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        ` : '<p>Pro tuto sezonu a soutěž nebyly nalezeny žádné týmy.</p>'}
        <button class="action-btn edit-btn" type="submit" style="margin-top:16px;">Uložit pravidla a nasazení</button>
      </form>
    ` : '<p>Pro vybranou sezonu není nakonfigurovaná žádná soutěž.</p>'}
    <p style="margin-top:24px;"><a href="/admin">← Zpět na administraci</a></p>
  </main>
</body>
</html>`;
    res.send(html);
});

router.post('/standings', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }

    const { season, liga } = req.body;
    if (!season || !liga) return res.status(400).send('Chybí sezona nebo soutěž');

    const allSeasonData = await Leagues.findAll();
    const seasonData = allSeasonData[season];
    if (!seasonData || !Array.isArray(seasonData.leagues)) {
        return res.status(400).send('Sezona neexistuje');
    }
    const leagueIndex = seasonData.leagues.findIndex(league => league.name === liga);
    if (leagueIndex < 0) return res.status(400).send('Soutěž neexistuje');

    const allTeams = await Teams.findAll();
    const leagueTeams = allTeams.filter(team => team.season === season && team.liga === liga);
    const submittedSeeding = getSubmittedTeamValues(req.body, 'seeding');
    const submittedPenaltyMinutes = getSubmittedTeamValues(req.body, 'penaltyMinutes');
    const submittedPriorities = req.body.priority || {};
    const standingsRules = { ...(seasonData.leagues[leagueIndex].standingsRules || {}) };
    for (const [phase, criteria] of [
        ['group', STANDINGS_CRITERIA.filter(item => item.key !== 'groupRank')],
        ['groupInProgress', STANDINGS_CRITERIA.filter(item => item.key !== 'groupRank')],
        ['crossGroup', STANDINGS_CRITERIA.filter(item => !item.groupOnly)]
    ]) {
        const positions = [];
        for (const { key } of criteria) {
            const rawPosition = submittedPriorities?.[phase]?.[key];
            if (rawPosition === undefined || rawPosition === '') continue;
            if (typeof rawPosition !== 'string' || !/^\d+$/.test(rawPosition)) {
                return res.status(400).send('Priorita kritéria musí být kladné celé číslo.');
            }
            const position = Number(rawPosition);
            if (position < 1 || position > criteria.length) {
                return res.status(400).send(
                    `Priorita kritéria pro ${phase} musí být mezi 1 a ${criteria.length}.`
                );
            }
            positions.push({ criterion: key, position });
        }
        if (new Set(positions.map(item => item.position)).size !== positions.length) {
            return res.status(400).send(`V pořadí ${phase} jsou duplicitní priority.`);
        }
        positions.sort((first, second) => first.position - second.position);
        try {
            standingsRules[phase] = normalizeStandingsCriteria(
                positions.map(item => item.criterion),
                phase
            );
        } catch (error) {
            return res.status(400).send(escapeHtml(error.message));
        }
    }

    const usesSeeding = ['group', 'groupInProgress', 'crossGroup'].some(phase =>
        standingsRules[phase].includes('seeding')
    );
    const validTeamIds = new Map(leagueTeams.map(team => [String(team.id), String(team.id)]));
    const numericTeamIds = new Map();
    leagueTeams.forEach(team => {
        const teamId = String(team.id);
        const numericId = Number(team.id);
        if (!Number.isSafeInteger(numericId)) return;
        const numericKey = String(numericId);
        if (!numericTeamIds.has(numericKey)) numericTeamIds.set(numericKey, teamId);
        else numericTeamIds.set(numericKey, null);
    });
    const resolveTeamId = submittedId =>
        validTeamIds.get(submittedId) ?? numericTeamIds.get(String(Number(submittedId)));
    const values = new Map();
    const penaltyValues = new Map();
    const usedSeeding = new Set();
    for (const [submittedId, rawValue] of Object.entries(submittedSeeding)) {
        const teamId = resolveTeamId(submittedId);
        if (!teamId) {
            return res.status(400).send(`Formulář obsahuje neznámé ID týmu (${escapeStandingsAdminHtml(submittedId)}) v nasazení.`);
        }
        if (rawValue === '') {
            values.set(teamId, null);
            continue;
        }
        const value = Number(rawValue);
        if (!Number.isInteger(value) || value < 1) {
            return res.status(400).send('Seeding musí být kladné celé číslo nebo prázdná hodnota.');
        }
        if (usesSeeding && usedSeeding.has(value)) {
            return res.status(400).send(`Seeding ${value} je zadaný vícekrát.`);
        }
        usedSeeding.add(value);
        values.set(teamId, value);
    }

    for (const [submittedId, rawValue] of Object.entries(submittedPenaltyMinutes)) {
        const teamId = resolveTeamId(submittedId);
        if (!teamId) {
            return res.status(400).send(`Formulář obsahuje neznámé ID týmu (${escapeStandingsAdminHtml(submittedId)}) u trestných minut.`);
        }
        if (rawValue === '') {
            penaltyValues.set(teamId, null);
            continue;
        }
        const value = Number(rawValue);
        if (!Number.isInteger(value) || value < 0) {
            return res.status(400).send('Trestné minuty musí být nezáporné celé číslo nebo prázdná hodnota.');
        }
        penaltyValues.set(teamId, value);
    }

    leagueTeams.forEach(team => {
        const teamId = String(team.id);
        if (!values.has(teamId) && !penaltyValues.has(teamId)) return;
        if (!team.stats) team.stats = {};
        if (!team.stats[season]) team.stats[season] = {};
        if (values.has(teamId)) {
            const seeding = values.get(teamId);
            if (seeding === null || seeding === undefined) {
                delete team.stats[season].seeding;
            } else {
                team.stats[season].seeding = seeding;
            }
        }
        if (penaltyValues.has(teamId)) {
            const penaltyMinutes = penaltyValues.get(teamId);
            if (penaltyMinutes === null) {
                delete team.stats[season].penaltyMinutes;
            } else {
                team.stats[season].penaltyMinutes = penaltyMinutes;
            }
        }
    });

    seasonData.leagues[leagueIndex] = {
        ...seasonData.leagues[leagueIndex],
        standingsRules
    };
    if (leagueTeams.length > 0) {
        const teamsSaved = await Teams.replaceAll(allTeams);
        if (!teamsSaved) return res.status(500).send('Nasazení týmů se nepodařilo uložit.');
    }
    const leaguesSaved = await Leagues.replaceAll(allSeasonData);
    if (!leaguesSaved) return res.status(500).send('Pravidlo nasazení se nepodařilo uložit.');

    await logAdminAction(
        req.session.user,
        'ÚPRAVA_PRAVIDEL_POŘADÍ',
        `Upraveny standingsRules pro ${liga} (${season}): ${JSON.stringify(standingsRules)}; upraveno týmů: ${leagueTeams.length}`,
        'league',
        liga,
        req
    );
    res.redirect(`/admin/standings?season=${encodeURIComponent(season)}&liga=${encodeURIComponent(liga)}&saved=1`);
});

router.get('/leagues/manage', requireAdmin, async (req, res) => {
    const allSeasonData = await Leagues.findAll();
    const selectedSeason = await ChosenSeason.findAll();
    const allMatches = await Matches.findAll();

    // 1. Načtení statusů z MongoDB
    let statusData = await LeagueStatus.findAll();
    if (!statusData || Object.keys(statusData).length === 0) statusData = {};

    let allTemplates = await PlayoffTemplates.findAll();
    if (!allTemplates || Object.keys(allTemplates).length === 0) allTemplates = {};


    const seasonLeagues = (allSeasonData[selectedSeason] && allSeasonData[selectedSeason].leagues)
        ? allSeasonData[selectedSeason].leagues
        : [];

    const html = `
    <!DOCTYPE html>
    <html lang="cs">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <title>Správa lig</title>
        <link rel="stylesheet" href="/css/styles.css">
        <link rel="stylesheet" href="/css/modern-design.css">
        <link rel="icon" href="/images/logo.png">
    </head>
    <body class="admin-management-page admin-leagues-page">
        <header class="admin-page-topbar">
            <div class="admin-page-topbar-inner">
                <a class="admin-page-brand" href="/admin"><img src="/images/logo.png" alt=""> Administrace</a>
                <a class="admin-back-link" href="/admin">← Zpět do přehledu</a>
            </div>
        </header>
        <main class="admin-page-shell admin-page-shell--wide">
        <div class="admin-page-heading">
            <div>
                <span class="admin-eyebrow">Soutěže · konfigurace</span>
                <h1>Správa lig</h1>
                <p>Nastavení soutěží, formátů playoff, uzamčení tipování a stavu základní části.</p>
            </div>
            <span class="admin-season-chip">Sezóna ${selectedSeason}</span>
        </div>
        
        <section class="admin-form-card">
        <h2 class="admin-league-create-title">Přidat novou ligu</h2>
        <form class="admin-league-create" method="POST" action="/admin/leagues/manage">
             <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
             <label>Nová liga: <input type="text" class="league-select" name="newLeague[ligaName]" required style="width: 200px;"></label>
             <label class="admin-multigroup-label" style="display: flex; align-items: center; gap: 10px;">Více skupin: <input type="checkbox" id="multiGroupCheckbox" name="newLeague[multigroup]" onchange="toggleGroupInput()"></label>
             <label id="groupCountLabel" style="display:none; gap: 10px;">Počet skupin: <input type="number" class="league-select" min="1" max="10" id="groupCount" name="newLeague[groupCount]"></label>
             <label>Max zápasů: <input type="number" min="1" class="league-select" name="newLeague[maxMatches]" required></label>
             <label>Čtvrtfinále: <input type="number" min="0" class="league-select" name="newLeague[quarterfinal]" value="4"></label>
             <label>Play-in: <input type="number" min="0" class="league-select" name="newLeague[playin]" value="12"></label>
             <label>Baráž: <input type="number" min="0" class="league-select" name="newLeague[relegation]" value="1"></label>
             <label title="Priorita při rozhodování při shodě bodů">
                 Tiebreaker: 
                 <select name="newLeague[tiebreakerPriority]" class="league-select">
                     <option value="h2h">Vzájemné zápasy (H2H)</option>
                     <option value="goalDiff">Celkové skóre</option>
                 </select>
             </label>
             <label title="Datum a čas automatického uzamčení tipování na tabulky (nevyplněno = bez automatického uzamčení)">
                 Uzamknout tipy: <input type="datetime-local" class="league-select" name="newLeague[tableTipsLockDateTime]" style="width: 200px;">
             </label>
             <button class="action-btn edit-btn" type="submit">Přidat</button>
        </form>

        <div class="admin-league-section-title">
            <h2>Ligy v této sezóně</h2>
            <span>${seasonLeagues.length} ${seasonLeagues.length === 1 ? 'soutěž' : seasonLeagues.length >= 2 && seasonLeagues.length <= 4 ? 'soutěže' : 'soutěží'}</span>
        </div>
        <ul class="admin-league-list">
            ${seasonLeagues.length ? seasonLeagues.map((l, lIndex) => {
        // Načtení dat ligy
        const leagueStatus = statusData[selectedSeason]?.[l.name] || {};
        const finishMode = getRegularSeasonFinishMode(leagueStatus);
        const completedMatchCount = countCompletedRegularSeasonMatches(allMatches, {
            season: selectedSeason,
            liga: l.name
        });
        const requiredMatchCount = Number(l.maxMatches) || 0;
        const isFinished = isRegularSeasonFinished(leagueStatus, allMatches, {
            season: selectedSeason,
            liga: l.name,
            maxMatches: requiredMatchCount
        });
        const globalLockTimer = l.tableTipsLockDateTime || '';
        const lockedStatus = leagueStatus.tableTipsLocked;

        const isGloballyLocked = (lockedStatus === true);
        const statusStyle = isFinished ? "color: green; font-weight: bold;" : "color: orange;";
        const globalLockStyle = isGloballyLocked ? "color: red; font-weight: bold;" : "color: green;";

        // GENERUJEME HTML PRO SKUPINOVÉ ZÁMKY A ČASOVAČE
        let groupLocksHTML = '';
        if (l.isMultigroup && l.groupCount > 0) {
            groupLocksHTML += '<div class="admin-league-group-locks" style="flex-basis: 100%; display: flex; flex-wrap: wrap; gap: 15px; margin-left: 20px; margin-top: 5px; padding-top:5px; border-top:1px dotted #444;">';
            for (let i = 1; i <= l.groupCount; i++) {
                const gKey = String(i);
                const gLabel = `Skupina ${String.fromCharCode(64 + i)}`;
                let gLocked = false;
                const gLockTimer = l.tableTipsLockTimer?.[gKey] || '';
                if (statusData[selectedSeason] && statusData[selectedSeason][l.name]) {
                    gLocked = statusData[selectedSeason][l.name].tableTipsLocked;
                }
                const isThisGroupLocked = (gLocked === true) || (Array.isArray(gLocked) && gLocked.includes(gKey));
                const gStyle = isThisGroupLocked ? "color: red; font-weight: bold;" : "color: green;";

                groupLocksHTML += `
                    <div style="display: flex; flex-direction: column; gap: 5px;">
                        <form method="POST" action="/admin/toggle-table-tips-lock" style="display:inline-flex; align-items:center;">
                            <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                            <input type="hidden" name="season" value="${selectedSeason}">
                            <input type="hidden" name="liga" value="${l.name}">
                            <input type="hidden" name="group" value="${gKey}">
                            <input type="hidden" name="totalGroups" value="${l.groupCount}">
                            <label style="cursor: pointer; display: flex; align-items: center; gap: 3px; font-size: 0.9em; ${gStyle}">
                                <input type="checkbox" name="locked" value="true" ${isThisGroupLocked ? 'checked' : ''} onchange="this.form.submit()">
                                ${gLabel}
                            </label>
                        </form>
                        <form method="POST" action="/admin/set-table-tips-lock-timer" style="display: flex; align-items: center; gap: 5px;">
                            <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                            <input type="hidden" name="season" value="${selectedSeason}">
                            <input type="hidden" name="liga" value="${l.name}">
                            <input type="hidden" name="group" value="${gKey}">
                            <input type="datetime-local" name="lockTime" value="${gLockTimer}" style="font-size: 0.8em; padding: 2px;" title="Datum a čas automatického uzamčení skupiny">
                            <button type="submit" style="font-size: 0.7em; padding: 2px 5px;">Nastavit čas</button>
                        </form>
                    </div>
                `;
            }
            groupLocksHTML += '</div>';
        }

        return `
                <li class="admin-league-card" style="margin-bottom: 10px; border-bottom: 1px solid #333; padding-bottom: 10px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px;">
                    
                    <form class="admin-league-main-form" method="POST" action="/admin/leagues/update" style="display:flex; flex-wrap: wrap; align-items:center; gap:10px; width: 100%;">
                        <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                        <input type="hidden" name="leagueIndex" value="${lIndex}">
                        <input type="hidden" name="originalLeagueName" value="${l.name || ''}">
                        
                        <div style="display:inline-flex; align-items:center; gap:10px;">
                            <input type="text" name="leagueName" class="league-select" style="width: 150px" value="${l.name}">
                            <label>Max: <input type="number" name="maxMatches" value="${l.maxMatches || 0}" min="0" style="width:50px;"></label>
                            <label>ČF: <input type="number" name="quarterfinal" value="${l.quarterfinal || 0}" min="0" style="width:40px;"></label>
                            <label>P-in: <input type="number" name="playin" value="${l.playin || 0}" min="0" style="width:40px;"></label>
                            <label>Bar: <input type="number" name="relegation" value="${l.relegation || 0}" min="0" style="width:40px;"></label>
                            <label title="Priorita při rozhodování při shodě bodů">
                                Tiebreaker: 
                                <select name="tiebreakerPriority" style="width: 140px; padding: 2px;">
                                    <option value="h2h" ${l.tiebreakerPriority === 'h2h' || !l.tiebreakerPriority ? 'selected' : ''}>Vzájemné zápasy (H2H)</option>
                                    <option value="goalDiff" ${l.tiebreakerPriority === 'goalDiff' ? 'selected' : ''}>Celkové skóre</option>
                                </select>
                            </label>
                            <label>Playoff formát: 
                                <select name="playoffFormat" style="width: 120px; padding: 2px;">
                                    <option value="none">Žádný</option>
                                    ${Object.keys(allTemplates).map(key => `
                                    <option value="${key}" ${l.playoffFormat === key ? 'selected' : ''}>${allTemplates[key].label}</option>
                                    `).join('')}
                                </select>
                            </label>
                        </div>

                        <div class="cross-table-settings">
                            <h4>Tabulka X-tých týmů:</h4>
                            
                            <label style="cursor:pointer; display:flex; align-items:center; gap:5px;">
                                <input type="checkbox" name="crossGroupEnabled" ${l.crossGroupTable ? 'checked' : ''}> Zapnout
                            </label>

                            <label title="Kterou pozici porovnávat? (např. 4 = čtvrté týmy)">
                                Pozice (X): <input type="number" name="crossGroupPosition" value="${l.crossGroupPosition || ''}" min="1" style="width: 40px;" placeholder="X">
                            </label>
                            
                            <div class="separator"></div>
                            
                            <span style="color:#aaa;">Postup/Sestup z této tabulky:</span>
                            <label title="Kolik týmů z této tabulky jde do ČF">
                                ČF: <input type="number" name="crossQuarterfinal" value="${l.crossGroupConfig?.quarterfinal || 0}" min="0" style="width: 40px;">
                            </label>
                            <label title="Kolik týmů z této tabulky jde do Předkola">
                                P-in: <input type="number" name="crossPlayin" value="${l.crossGroupConfig?.playin || 0}" min="0" style="width: 40px;">
                            </label>
                            <label title="Kolik týmů z této tabulky sestupuje">
                                Bar: <input type="number" name="crossRelegation" value="${l.crossGroupConfig?.relegation || 0}" min="0" style="width: 40px;">
                            </label>
                        </div>

                        <button class="action-btn edit-btn" type="submit" style="margin-left: auto;">Uložit změny</button>
                    </form>

                    <div class="admin-league-actions" style="display: flex; flex-wrap: wrap; gap: 15px; width: 100%; align-items: center; justify-content: flex-end; margin-top: 5px;">
                        <form method="POST" action="/admin/toggle-table-tips-lock" style="display:inline-flex;">
                            <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                            <input type="hidden" name="season" value="${selectedSeason}">
                            <input type="hidden" name="liga" value="${l.name}">
                            <input type="hidden" name="totalGroups" value="${l.groupCount || 0}">
                            <label style="cursor: pointer; display: flex; align-items: center; gap: 5px; ${globalLockStyle}">
                                <input type="checkbox" name="locked" value="true" ${isGloballyLocked ? 'checked' : ''} onchange="this.form.submit()">
                                ${isGloballyLocked ? 'Tabulky ZAMČENY (Vše)' : 'Zamknout Vše'}
                            </label>
                        </form>
                        <form method="POST" action="/admin/set-table-tips-lock-timer" style="display:inline-flex; align-items: center; gap: 5px;">
                            <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                            <input type="hidden" name="season" value="${selectedSeason}">
                            <input type="hidden" name="liga" value="${l.name}">
                            <input type="hidden" name="group" value="global">
                            <input type="datetime-local" name="lockTime" value="${globalLockTimer}" style="font-size: 0.8em; padding: 2px;" title="Datum a čas automatického uzamčení pro všechny skupiny">
                            <button type="submit" style="font-size: 0.7em; padding: 2px 5px;">Čas Vše</button>
                        </form>

                        <form method="POST" action="/admin/toggle-regular-season" style="display:inline-flex; align-items:center; gap:8px;">
                            <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                            <input type="hidden" name="season" value="${selectedSeason}">
                            <input type="hidden" name="liga" value="${l.name}">
                            <label style="display:flex; align-items:center; gap:6px; ${statusStyle}">
                                Konec základní části
                                <select name="finishMode" class="league-select" aria-label="Konec základní části ${escapeHtml(l.name)}" onchange="this.form.submit()">
                                    <option value="auto" ${finishMode === 'auto' ? 'selected' : ''}>Automaticky</option>
                                    <option value="finished" ${finishMode === 'finished' ? 'selected' : ''}>Ručně: dokončeno</option>
                                    <option value="inProgress" ${finishMode === 'inProgress' ? 'selected' : ''}>Ručně: probíhá</option>
                                </select>
                            </label>
                            <small title="V automatickém režimu se základní část ukončí po dosažení nastaveného limitu odehraných zápasů.">${completedMatchCount} / ${requiredMatchCount || '—'} zápasů · ${isFinished ? 'ukončeno' : 'probíhá'}</small>
                        </form>

                        <form method="POST" action="/admin/leagues/delete" style="display:inline;">
                            <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                            <input type="hidden" name="league" value="${l.name}">
                            <button class="action-btn delete-btn" type="submit" onclick="return confirm('Smazat ligu?')">Smazat</button>
                        </form>
                    </div>

                    ${groupLocksHTML}

                </li>`;
    }).join('') : '<li class="admin-league-card admin-league-empty">Pro tuto sezónu zatím nejsou vytvořené žádné ligy.</li>'}
        </ul>

        <a class="admin-bottom-link" href="/admin">← Zpět na přehled administrace</a>
        </main>

        <script>
            function toggleGroupInput() {
                const checkbox = document.getElementById('multiGroupCheckbox');
                const label = document.getElementById('groupCountLabel');
                label.style.display = checkbox.checked ? 'flex' : 'none';
            }
        </script>
    </body>
    </html>
    `;
    res.send(html);
});

router.post('/leagues/manage', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { ligaName, multigroup, groupCount, maxMatches, quarterfinal, playin, relegation, tiebreakerPriority, tableTipsLockDateTime } = req.body.newLeague;
    const allSeasonData = await Leagues.findAll();
    const selectedSeason = await ChosenSeason.findAll();

    if (!allSeasonData[selectedSeason]) {
        allSeasonData[selectedSeason] = { leagues: [] };
    }
    if (!allSeasonData[selectedSeason].leagues) {
        allSeasonData[selectedSeason].leagues = [];
    }

    const leagueExists = allSeasonData[selectedSeason].leagues.some(l => l.name === ligaName);

    if (!leagueExists) {
        allSeasonData[selectedSeason].leagues.push({
            name: ligaName,
            isMultigroup: multigroup === 'on' || false,
            groupCount: Number(groupCount) || 1,
            maxMatches: Number(maxMatches) || 0,
            quarterfinal: Number(quarterfinal) || 0,
            playin: Number(playin) || 0,
            relegation: Number(relegation) || 0,
            tiebreakerPriority: tiebreakerPriority || 'h2h',
            tableTipsLockDateTime: tableTipsLockDateTime || '',
            tableTipsLockTimer: {}
        });
        await Leagues.replaceAll(allSeasonData);

        await logAdminAction(req.session.user, "NOVÁ_LIGA_DETAIL", `Vytvořena nová liga s detaily: ${ligaName} (multigroup: ${multigroup === 'on'}, skupiny: ${groupCount})`, 'league', null, req);
    }
    res.redirect('/admin/leagues/manage');
});

router.post('/leagues/update', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const {
        leagueIndex, originalLeagueName, leagueName, maxMatches, quarterfinal, playin, relegation, tiebreakerPriority,
        // Nová pole z formuláře
        crossGroupEnabled, crossGroupPosition, crossQuarterfinal, crossPlayin, crossRelegation, playoffFormat
    } = req.body;

    const allSeasonData = await Leagues.findAll();
    const selectedSeason = await ChosenSeason.findAll();

    if (allSeasonData[selectedSeason] && allSeasonData[selectedSeason].leagues) {
        // Použijeme index, pokud je k dispozici, jinak hledáme podle názvu
        const index = leagueIndex !== undefined ? Number(leagueIndex) : allSeasonData[selectedSeason].leagues.findIndex(l => l.name === originalLeagueName);

        if (index !== -1) {
            // 1. Změna názvu (pouze pokud je původní název definovaný a je jiný)
            if (originalLeagueName && originalLeagueName !== leagueName) {
                await renameLeagueGlobal(originalLeagueName, leagueName);
                allSeasonData[selectedSeason].leagues[index].name = leagueName;
            } else if (leagueName) {
                // Pokud původní název není definový, ale nový je, jen nastavíme nový název bez globálního přejmenování
                allSeasonData[selectedSeason].leagues[index].name = leagueName;
            }

            // 2. Základní nastavení
            allSeasonData[selectedSeason].leagues[index].maxMatches = Number(maxMatches) || 0;
            allSeasonData[selectedSeason].leagues[index].quarterfinal = Number(quarterfinal) || 0;
            allSeasonData[selectedSeason].leagues[index].playin = Number(playin) || 0;
            allSeasonData[selectedSeason].leagues[index].relegation = Number(relegation) || 0;
            allSeasonData[selectedSeason].leagues[index].playoffFormat = playoffFormat || 'none';
            allSeasonData[selectedSeason].leagues[index].tiebreakerPriority = tiebreakerPriority || 'h2h';

            // 3. Nastavení X-tých týmů
            allSeasonData[selectedSeason].leagues[index].crossGroupTable = (crossGroupEnabled === 'on');
            allSeasonData[selectedSeason].leagues[index].crossGroupPosition = Number(crossGroupPosition) || 0;

            // Uložíme konfiguraci pro tuto speciální tabulku
            allSeasonData[selectedSeason].leagues[index].crossGroupConfig = {
                quarterfinal: Number(crossQuarterfinal) || 0,
                playin: Number(crossPlayin) || 0,
                relegation: Number(crossRelegation) || 0
            };

            await Leagues.replaceAll(allSeasonData);
        }
    }
    await logAdminAction(req.session.user, "ÚPRAVA_LIGY", `Upraveno nastavení ligy: ${originalLeagueName} -> ${leagueName} - Max zápasů: ${maxMatches}, ČF: ${quarterfinal}, P-in: ${playin}, Baráž: ${relegation}, Tiebreaker: ${tiebreakerPriority}, Playoff formát: ${playoffFormat}, X-tá tabulka: ${crossGroupEnabled === 'on' ? 'zapnuta' : 'vypnuta'} (pozice: ${crossGroupPosition})`, 'league', leagueName, req, 'info', true);
    res.redirect('/admin/leagues/manage');
});

router.post("/set-table-tips-lock-timer", express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }

    const { season, liga, group, lockTime } = req.body;

    const allSeasonData = await Leagues.findAll();
    if (!allSeasonData[season]) {
        return res.status(400).send('Sezóna neexistuje');
    }

    const league = allSeasonData[season].leagues.find(l => l.name === liga);
    if (!league) {
        return res.status(400).send('Liga neexistuje');
    }

    // Inicializace časovačů
    if (!league.tableTipsLockTimer) {
        league.tableTipsLockTimer = {};
    }

    // Uložení časovače do definice ligy
    if (group === 'global') {
        league.tableTipsLockDateTime = lockTime || '';
    } else {
        league.tableTipsLockTimer[group] = lockTime || '';
    }

    await Leagues.replaceAll(allSeasonData);

    await logAdminAction(req.session.user, "ČASOVAČ_ZÁMKU_TABULKY", `Nastaven časovač uzamčení pro ${liga} (Skupina: ${group === 'global' ? 'GLOBÁLNÍ' : group}) na: ${lockTime || 'VYPNUTO'}`, 'admin', null, req);

    res.redirect('/admin/leagues/manage');
});

router.get('/check-data-damage', requireAdmin, async (req, res) => {
    // Kontrola poškození dat po renameLeagueGlobal(null, "Euro Hockey Tour")
    const teams = await Teams.findAll();
    const matches = await Matches.findAll();
    const leagues = await Leagues.findAll();

    const teamsWithNullLiga = teams.filter(t => t.liga === null || t.liga === undefined);
    const teamsWithEHT = teams.filter(t => t.liga === 'Euro Hockey Tour');
    const matchesWithNullLiga = matches.filter(m => m.liga === null || m.liga === undefined);
    const matchesWithEHT = matches.filter(m => m.liga === 'Euro Hockey Tour');

    let html = '<h2>Kontrola poškození dat</h2>';
    html += `<h3>TÝMY (${teams.length} celkem)</h3>`;
    html += `<p>S liga = null/undefined: ${teamsWithNullLiga.length}</p>`;
    html += `<p>S liga = "Euro Hockey Tour": ${teamsWithEHT.length}</p>`;
    if (teamsWithNullLiga.length > 0) {
        html += `<h4>Týmy s null/undefined:</h4>`;
        html += `<ul>${teamsWithNullLiga.map(t => `<li>${t.name} (id: ${t.id}, liga: ${t.liga})</li>`).join('')}</ul>`;
    }

    html += `<h3>ZÁPASY (${matches.length} celkem)</h3>`;
    html += `<p>S liga = null/undefined: ${matchesWithNullLiga.length}</p>`;
    html += `<p>S liga = "Euro Hockey Tour": ${matchesWithEHT.length}</p>`;
    if (matchesWithNullLiga.length > 0) {
        html += `<h4>Zápasy s null/undefined (prvních 10):</h4>`;
        html += `<ul>${matchesWithNullLiga.slice(0, 10).map(m => `<li>${m.id} (home: ${m.home}, away: ${m.away}, liga: ${m.liga})</li>`).join('')}</ul>`;
    }

    html += `<h3>LIGY</h3>`;
    for (const season in leagues) {
        const seasonLeagues = leagues[season]?.leagues || [];
        html += `<h4>Sezóna ${season}</h4>`;
        html += `<ul>${seasonLeagues.map(l => `<li>${l.name || '(null)'}: skupiny=${l.groupCount || 0}, maxMatches=${l.maxMatches || 0}</li>`).join('')}</ul>`;
    }

    html += `<form method="POST" action="/admin/fix-data-damage" style="margin-top: 20px;">`;
    html += `<input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">`;
    html += `<label>Nastavit ligu pro null/undefined týmy a zápasy na: <input type="text" name="targetLiga" value="Euro Hockey Tour"></label>`;
    html += `<button type="submit">Opravit data</button>`;
    html += `</form>`;

    res.send(html);
});

router.post('/fix-data-damage', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }

    const { targetLiga } = req.body;
    if (!targetLiga) {
        return res.status(400).send('Chybí cílová liga');
    }

    const teams = await Teams.findAll();
    const matches = await Matches.findAll();

    let teamsFixed = 0;
    let matchesFixed = 0;

    // Oprava týmů
    teams.forEach(t => {
        if (t.liga === null || t.liga === undefined) {
            t.liga = targetLiga;
            teamsFixed++;
        }
    });

    // Oprava zápasů
    matches.forEach(m => {
        if (m.liga === null || m.liga === undefined) {
            m.liga = targetLiga;
            matchesFixed++;
        }
    });

    await Teams.replaceAll(teams);
    await Matches.replaceAll(matches);

    await logAdminAction(req.session.user, "OPRAVA_DAT", `Opraveno ${teamsFixed} týmů a ${matchesFixed} zápasů s liga = null/undefined na ${targetLiga}`, 'admin', null, req);

    res.send(`<h2>Oprava dokončena</h2><p>Opraveno ${teamsFixed} týmů a ${matchesFixed} zápasů na ligu "${escapeHtml(targetLiga)}"</p><a href="/admin/check-data-damage">Zkontrolovat znovu</a>`);
});

router.post('/leagues/delete', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // pre-action-league-delete: Záchranný snapshot před smazáním ligy
    try {
        await createLocalSnapshot('pre-action', 'league_delete_' + (req.body.league || 'league'), req.session.user);
    } catch (e) { console.error('Chyba při tvorbě pre-action snapshotu:', e.message); }
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { league } = req.body;
    const allSeasonData = await Leagues.findAll();
    const selectedSeason = await ChosenSeason.findAll();

    if (allSeasonData[selectedSeason] && allSeasonData[selectedSeason].leagues) {

        allSeasonData[selectedSeason].leagues = allSeasonData[selectedSeason].leagues.filter(l => l.name !== league);

        await Leagues.replaceAll(allSeasonData);
    }
    await logAdminAction(req.session.user, "SMAZÁNÍ_LIGY", `Kompletně smazána liga: ${league} (${selectedSeason})`, 'league', league, req, 'warning', true);
    res.redirect('/admin/leagues/manage');
});
router.post("/toggle-regular-season", express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    if (req.session.role !== "admin") return renderErrorHtml(res, "Na tohle nemáš trenérskou licenci ani práva, táhni od kormidla.", 403);

    const { season, liga } = req.body;
    let finishMode = req.body.finishMode;
    if (!['auto', 'finished', 'inProgress'].includes(finishMode)) {
        if (finishMode !== undefined) return res.status(400).send('Vyberte platný režim ukončení základní části.');
        finishMode = req.body.finished === 'true' ? 'finished' : 'inProgress';
    }

    const allSeasonData = await Leagues.findAll();
    const league = allSeasonData?.[season]?.leagues?.find(item => item.name === liga);
    if (!league) return res.status(400).send('Liga pro vybranou sezónu neexistuje.');
    const matches = await Matches.findAll();

    // Načtení z MongoDB
    let statusData = await LeagueStatus.findAll();
    if (!statusData || Object.keys(statusData).length === 0) statusData = {};

    if (!statusData[season]) statusData[season] = {};

    const previousStatus = statusData[season][liga] || {};
    const finishOptions = { season, liga, maxMatches: league.maxMatches };

    // Získáme předchozí stav, abychom věděli, jestli se něco změnilo
    const wasFinishedBefore = isRegularSeasonFinished(previousStatus, matches, finishOptions);

    // Uložíme nový stav
    statusData[season][liga] = {
        ...previousStatus,
        regularSeasonFinishMode: finishMode,
        regularSeasonFinished: finishMode === 'finished' || (finishMode === 'auto' &&
            isRegularSeasonFinished({ regularSeasonFinishMode: 'auto' }, matches, finishOptions))
    };
    const isFinishedNow = isRegularSeasonFinished(statusData[season][liga], matches, finishOptions);

    // Uložení do MongoDB
    await LeagueStatus.replaceAll(statusData);

    // Přepočet tabulky
    await evaluateRegularSeasonTable(season, liga);

    // NOTIFIKACE: Pokud byla liga právě teď označena jako dokončená (a předtím nebyla)
    if (isFinishedNow && !wasFinishedBefore) {
        
        // Získání vítězného týmu z tabulky
        let winnerTeam = null;
        try {
            const tableTips = await TableTips.findAll();
            const tableTipsArray = Object.values(tableTips || {});
            const leagueTips = tableTipsArray.filter(t => t.season === season && t.liga === liga);
            if (leagueTips.length > 0) {
                // Seřazení podle bodů (nejvyšší první)
                const sortedTips = leagueTips.sort((a, b) => (b.points || 0) - (a.points || 0));
                const winnerTip = sortedTips[0];
                if (winnerTip) {
                    const teams = await Teams.findAll();
                    winnerTeam = teams.find(t => t.id === winnerTip.teamId && t.season === season);
                }
            }
        } catch (err) {
            console.error("Chyba při získávání vítěze:", err);
        }
        
        await notif.notifyLeagueEnd(liga, winnerTeam);
    }
    await logAdminAction(req.session.user, "ZÁKLADNÍ_ČÁST", `Změněn režim základní části pro ${liga} (${season}) na: ${finishMode} (${isFinishedNow ? 'dokončeno' : 'probíhá'})`, 'admin', null, req);
    res.redirect('/admin');
});

router.post("/toggle-table-tips-lock", express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { season, liga, locked, group, totalGroups } = req.body;
    const shouldLock = (locked === 'true');

    let statusData = await LeagueStatus.findAll();
    if (!statusData || Object.keys(statusData).length === 0) statusData = {};
    
    if (!statusData[season]) statusData[season] = {};
    if (!statusData[season][liga]) statusData[season][liga] = {};
    let currentStatus = statusData[season][liga].tableTipsLocked;

    if (!group) {
        // Globální zámek
        statusData[season][liga].tableTipsLocked = shouldLock;
    }
    else {
        // Zámek konkrétní skupiny
        let lockedGroups = [];

        if (Array.isArray(currentStatus)) {
            lockedGroups = [...currentStatus];
        } else if (currentStatus === true) {
            // Pokud bylo zamčeno vše, vygenerujeme pole ČÍSEL ["1", "2", ...]
            const count = parseInt(totalGroups) || 1;
            for (let i = 1; i <= count; i++) {
                lockedGroups.push(String(i)); // "1", "2"...
            }
        } else {
            lockedGroups = [];
        }

        const groupStr = String(group); // "1"

        if (shouldLock) {
            if (!lockedGroups.includes(groupStr)) lockedGroups.push(groupStr);
        } else {
            lockedGroups = lockedGroups.filter(g => g !== groupStr);
        }

        // Optimalizace
        const total = parseInt(totalGroups) || 0;
        if (lockedGroups.length === 0) statusData[season][liga].tableTipsLocked = false;
        else if (lockedGroups.length === total && total > 0) statusData[season][liga].tableTipsLocked = true;
        else statusData[season][liga].tableTipsLocked = lockedGroups;
    }

    // Uložení do MongoDB
    await LeagueStatus.replaceAll(statusData);
    
    await logAdminAction(req.session.user, "ZÁMEK_TABULKY", `Změněn zámek tipů na tabulku pro ${liga} (Skupina: ${group || 'GLOBÁLNÍ'}) na: ${shouldLock ? 'ZAMČENO' : 'ODEMČENO'}`, 'admin', null, req);
    
    // OKAMŽITÉ VYHODNOCENÍ PO ZAMČENÍ/ODEMČENÍ
    const { evaluateRegularSeasonTable } = require('../utils/fileUtils');
    await evaluateRegularSeasonTable(season, liga);
    
    res.redirect('/admin/leagues/manage');
});

router.get('/teams/points', requireAdmin, async (req, res) => {
    const selectedSeason = await ChosenSeason.findAll();
    const allSeasonData = await Leagues.findAll();
    const teams = await Teams.findAll();

    const matches = await Matches.findAll();
    const realScores = {};

    const seasonLeagues = (allSeasonData[selectedSeason] && allSeasonData[selectedSeason].leagues)
        ? allSeasonData[selectedSeason].leagues
        : [];

    const selectedLiga = escapeHtml(req.query.liga || (seasonLeagues.length > 0 ? seasonLeagues[0].name : null));

    // Filter teams by selectedSeason - admin should only see active teams from current season
    const teamsFromCurrentSeason = teams.filter(t => t.active === true && t.season === selectedSeason);

    teamsFromCurrentSeason.forEach(t => realScores[t.id] = { points: 0, gf: 0, ga: 0 });

    matches.filter(m => m.season === selectedSeason && m.liga === selectedLiga && !m.isPlayoff).forEach(m => {
        if (m.result) {
            const sH = Number(m.result.scoreHome);
            const sA = Number(m.result.scoreAway);
            if (!Number.isInteger(sH) || sH < 0 || !Number.isInteger(sA) || sA < 0) return;
            if (realScores[m.homeTeamId]) { realScores[m.homeTeamId].gf += sH; realScores[m.homeTeamId].ga += sA; }
            if (realScores[m.awayTeamId]) { realScores[m.awayTeamId].gf += sA; realScores[m.awayTeamId].ga += sH; }
            const homePoints = getMatchPoints(m, true);
            const awayPoints = getMatchPoints(m, false);
            if (!homePoints || !awayPoints) return;
            if (realScores[m.homeTeamId]) realScores[m.homeTeamId].points += homePoints.points;
            if (realScores[m.awayTeamId]) realScores[m.awayTeamId].points += awayPoints.points;
        }
    });

    // Načteme existující bonusy z MongoDB
    let bonusData = await TeamBonuses.findAll();
    if (!bonusData || Object.keys(bonusData).length === 0) bonusData = {};

    // Filtrujeme týmy
    const leagueTeams = teamsFromCurrentSeason.filter(t => t.liga === selectedLiga && t.active);

    // Získáme leagueObj pro kontrolu tiebreakerPriority
    const leagueObj = seasonLeagues.find(l => l.name === selectedLiga) || {};

    // PŘIDÁNO: Ultimátní seřazení (Body -> Rozdíl skóre -> Vstřelené góly)
    const rankingScores = {};
    const rankingTeams = leagueTeams.map(team => {
        const rawBonus = bonusData[selectedSeason]?.[selectedLiga]?.[String(team.id)];
        const bonus = typeof rawBonus === 'number' ? { points: rawBonus } : (rawBonus || {});
        const real = realScores[team.id] || {};
        const gf = (Number(real.gf) || 0) + (Number(bonus.gf) || 0);
        const ga = (Number(real.ga) || 0) + (Number(bonus.ga) || 0);
        rankingScores[team.id] = { gf, ga };
        return {
            ...team,
            stats: {
                ...(team.stats || {}),
                [selectedSeason]: {
                    ...(team.stats?.[selectedSeason] || {}),
                    points: (Number(real.points) || 0) + (Number(bonus.points) || 0),
                    gf,
                    ga,
                    tiebreaker: Number(bonus.tiebreaker) || 0
                }
            }
        };
    });
    const rankedTeams = rankTeams(rankingTeams, {
        season: selectedSeason,
        matches,
        liga: selectedLiga,
        scores: rankingScores,
        criteria: getStandingsCriteria(leagueObj, 'group')
    });
    const teamById = new Map(leagueTeams.map(team => [Number(team.id), team]));
    leagueTeams.splice(0, leagueTeams.length, ...rankedTeams.map(team => teamById.get(Number(team.id))));

    const pointsCount = {};
    leagueTeams.forEach(t => {
        const raw = bonusData[selectedSeason]?.[selectedLiga]?.[String(t.id)];
        const manualPts = (typeof raw === 'number' ? raw : raw?.points) || 0;
        const totalPts = (realScores[t.id]?.points || 0) + manualPts;
        pointsCount[totalPts] = (pointsCount[totalPts] || 0) + 1;
    });
    // === NOVÉ: Zjištění unikátních shod pro barevné odlišení ===
    const tiedScores = Object.keys(pointsCount)
        .filter(pts => pointsCount[pts] > 1)
        .sort((a, b) => Number(b) - Number(a)); // Seřadíme od nejvyšších bodů dolů

    // Paleta tmavých barev pro pozadí skupin se shodou (rotují, kdyby bylo shod hodně)
    const tieColors = ['#4a2500', '#00294d', '#00401a', '#4d0026', '#33004a'];
    const html = `
    <!DOCTYPE html>
    <html lang="cs">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <title>Body a Zápasy týmů</title>
        <link rel="stylesheet" href="/css/styles.css">
        <link rel="icon" href="/images/logo.png">
    </head>
    <body style="background-color: #222; color: white; margin: 20px">
        <h1>Manuální úprava týmů (${selectedSeason})</h1>
        <form method="GET" action="/admin/teams/points" style="margin-bottom: 20px;">
            <label>Liga: <select name="liga" class="league-select" onchange="this.form.submit()">
                ${seasonLeagues.map(l => `<option value="${l.name}" ${l.name === selectedLiga ? 'selected' : ''}>${l.name}</option>`).join('')}
            </select></label>
        </form>

        <div style="background: #333; padding: 15px; border-radius: 8px; margin-bottom: 20px; border: 1px solid orangered;">
            <h3 style="margin-top: 0; color: orangered;">📥 Import tabulky z Livesportu</h3>
            <form method="POST" action="/admin/teams/points/import-standings" style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
                <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                <input type="hidden" name="season" value="${selectedSeason}">
                <input type="hidden" name="liga" value="${selectedLiga}">
                <input type="url" name="url" placeholder="URL Livesport tabulky" required style="flex: 1; min-width: 300px; padding: 8px; background: #111; color: white; border: 1px solid #555; border-radius: 4px;">
                <label style="display: flex; align-items: center; gap: 6px; flex-basis: 100%; color: #ddd;">
                    <input type="checkbox" name="sendRoundNotification" value="true">
                    Oznámit odběratelům, že se v lize odehrálo kolo
                </label>
                <button type="submit" class="action-btn edit-btn" style="padding: 8px 16px;">Importovat</button>
            </form>
            <small style="color: #888;">Vložte URL stránky s tabulkou na Livesportu (např. https://www.livesport.cz/hokej/cesko/tipsport-extraliga/tabulka/)</small>
            <div id="import-result" style="margin-top: 10px; display: none;"></div>
        </div>

        <form method="POST" action="/admin/teams/points">
            <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
            <input type="hidden" name="season" value="${selectedSeason}">
            <input type="hidden" name="liga" value="${selectedLiga}">
            <table class="points-table" style="width: 100%; max-width: 800px; text-align: center;">
                <thead>
                    <tr>
                        <th style="text-align: left;">Tým (ID)</th>
                        <th>Extra body (+/-)</th>
                        <th>Zápasy navíc (+/-)</th>
                        <th>Vstřelené góly (GF)</th>
                        <th>Obdržené góly (GA)</th>
                        <th>Tiebreak (při shodě)</th>
                    </tr>
                </thead>
                <tbody>
                    ${leagueTeams.map(t => {
        const tId = String(t.id);

        // Načtení uložených dat a přidání GF a GA
        let savedData = { points: 0, games: 0, gf: 0, ga: 0, tiebreaker: 0 }; // Ujisti se, že tu je tiebreaker
        if (bonusData[selectedSeason] &&
            bonusData[selectedSeason][selectedLiga] &&
            bonusData[selectedSeason][selectedLiga][tId]) {

            let raw = bonusData[selectedSeason][selectedLiga][tId];
            if (typeof raw === 'number') {
                savedData.points = raw;
            } else {
                savedData = { ...savedData, ...raw };
            }
        }

        const myTotalPts = (realScores[t.id]?.points || 0) + (savedData.points || 0);
        const isTied = pointsCount[myTotalPts] > 1;
        let rowBgStyle = "";
        if (isTied) {
            const groupIndex = tiedScores.indexOf(String(myTotalPts));
            const bgColor = tieColors[groupIndex % tieColors.length];
            rowBgStyle = `style="background-color: ${bgColor};"`;
        }
        return `
                        <tr ${rowBgStyle}>
                            <td style="text-align: left;">
                                <b>${t.name}</b><br>
                                <small style="color: grey;">ID: ${tId}</small>
                            </td>
                            <td>
                                <input type="number" name="points_${tId}" value="${savedData.points || 0}" style="width: 70px; text-align: center; background-color: #111; color: white; border: 1px solid orangered;">
                            </td>
                            <td>
                                <input type="number" name="games_${tId}" value="${savedData.games || 0}" style="width: 70px; text-align: center; background-color: #111; color: white; border: 1px solid orangered;">
                            </td>
                            <td>
                                <input type="number" name="gf_${tId}" value="${savedData.gf || 0}" style="width: 70px; text-align: center; border: 1px solid #00ff00; background-color: #111; color: white;">
                            </td>
                            <td>
                                <input type="number" name="ga_${tId}" value="${savedData.ga || 0}" style="width: 70px; text-align: center; border: 1px solid #ff0000; background-color: #111; color: white;">
                            </td>
                            <td>
                                ${isTied
            ? `<input type="number" name="tie_${tId}" value="${savedData.tiebreaker || 0}" style="width: 70px; text-align: center; border: 1px solid orangered; background-color: #111; color: white;" title="Pořadí v minitabulce (1 = nejlepší)">`
            : `<input type="hidden" name="tie_${tId}" value="0"><span style="color: gray;">—</span>`
        }
                            </td>
                        </tr>`;
    }).join('')}
                </tbody>
            </table>
            <br>
            <button class="action-btn edit-btn" type="submit" style="padding: 10px 20px; font-size: 1.1em;">Uložit změny</button>
        </form>
        <br>
        <a href="/admin" style="color: orangered;">Zpět do admina</a>
    </body>
    <script>
        document.querySelector('form[action="/admin/teams/points/import-standings"]').addEventListener('submit', async (e) => {
            e.preventDefault();
            const form = e.target;
            const resultDiv = document.getElementById('import-result');
            const button = form.querySelector('button');
            
            button.disabled = true;
            button.textContent = 'Importuji...';
            resultDiv	style.display = 'block';
            resultDiv.innerHTML = '<span style="color: yellow;">⏳ Stahuji data z Livesportu...</span>';
            
            try {
                const formData = new FormData(form);
                const data = Object.fromEntries(formData);
                const response = await fetch('/admin/teams/points/import-standings', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded'
                    },
                    body: new URLSearchParams(data).toString()
                });
                
                const result = await response.json();
                
                if (result.success) {
                    resultDiv.innerHTML = '<span style="color: #00ff00;">✅ ' + result.message + '</span>';
                    setTimeout(() => location.reload(), 1500);
                } else {
                    resultDiv.innerHTML = '<span style="color: #ff6b6b;">❌ ' + (result.error || 'Chyba importu') + '</span>';
                }
            } catch (error) {
                resultDiv.innerHTML = '<span style="color: #ff6b6b;">❌ Chyba: ' + error.message + '</span>';
            } finally {
                button.disabled = false;
                button.textContent = 'Importovat';
            }
        });
    </script>
    </html>`;
    res.send(html);
});

router.post('/teams/points', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { season, liga } = req.body;

    // Načtení z MongoDB
    let bonusData = await TeamBonuses.findAll();
    if (!bonusData || Object.keys(bonusData).length === 0) bonusData = {};

    if (!bonusData[season]) bonusData[season] = {};
    if (!bonusData[season][liga]) bonusData[season][liga] = {};

    // Projdeme všechny položky formuláře
    // Hledáme klíče, které začínají na "points_"
    Object.keys(req.body).forEach(key => {
        if (key.startsWith('points_')) {
            // Získám ID týmu odříznutím "points_" (prvních 7 znaků)
            const teamId = key.substring(7);

            const pointsVal = Number(req.body[`points_${teamId}`]) || 0;
            const gamesVal  = Number(req.body[`games_${teamId}`]) || 0;

            // PŘIDÁNO: Načtení gólů z formuláře
            const gfVal     = Number(req.body[`gf_${teamId}`]) || 0;
            const gaVal     = Number(req.body[`ga_${teamId}`]) || 0;
            const tieVal    = Number(req.body[`tie_${teamId}`]) || 0;

            // Uložíme pod správné ID (nyní i s góly)
            bonusData[season][liga][teamId] = {
                points: pointsVal,
                games: gamesVal,
                gf: gfVal,
                ga: gaVal,
                tiebreaker: tieVal
            };
        }
    });

    // Uložení do MongoDB
    await TeamBonuses.replaceAll(bonusData);
    
    await logAdminAction(req.session.user, "MANUÁLNÍ_BODY", `Upraveny extra body v lize: ${liga}, Sezóna: ${season}`, 'admin', null, req);
    res.redirect(`/admin/teams/points?liga=${encodeURIComponent(liga)}`);
});

router.post('/teams/points/import-standings', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    const { url, season, liga } = req.body;

    if (!url) {
        return res.status(400).json({ success: false, error: 'URL je povinná' });
    }

    try {
        // Načtení týmů z DB
        const allTeams = await Teams.findAll();
        const filteredTeams = allTeams.filter(t => t.liga === liga && t.season === season);

        // Stažení tabulky z Livesportu
        const importResult = await fetchStandingsFromLivesport({
            url,
            liga,
            dbTeams: filteredTeams
        });

        if (!importResult.success) {
            await logAdminAction(req.session.user, "IMPORT_TABULKY_ERROR", `Chyba při importu tabulky z Livesportu pro ${liga}: ${importResult.error}`, 'admin', null, req, 'error', false);
            return res.status(500).json({ success: false, error: importResult.error });
        }

        // Načtení existujících bonusů
        let bonusData = await TeamBonuses.findAll();
        if (!bonusData || Object.keys(bonusData).length === 0) bonusData = {};
        if (!bonusData[season]) bonusData[season] = {};
        if (!bonusData[season][liga]) bonusData[season][liga] = {};

        // Aktualizace bonusů daty z Livesportu
        let updatedCount = 0;
        for (const standing of importResult.standings) {
            const teamId = String(standing.teamId);
            // Přepíšeme body, zápasy, góly z Livesportu
            bonusData[season][liga][teamId] = {
                points: standing.points,
                games: standing.games,
                gf: standing.gf,
                ga: standing.ga,
                tiebreaker: bonusData[season][liga][teamId]?.tiebreaker || 0 // Zachováme tiebreaker
            };
            updatedCount++;
        }

        // Uložení do MongoDB
        await TeamBonuses.replaceAll(bonusData);

        await logAdminAction(req.session.user, "IMPORT_TABULKY", `Importována tabulka z Livesportu pro ${liga} (${season}) - ${updatedCount} týmů`, 'admin', null, req);

        let notificationMessage = '';
        if (req.body.sendRoundNotification === 'true') {
            try {
                await notif.notifyRoundCompleted(liga, season);
                notificationMessage = ' · Notifikace o odehraném kole byla rozeslána';
            } catch (notificationError) {
                console.error('Chyba při odesílání notifikace o odehraném kole:', notificationError);
                notificationMessage = ' · Import proběhl, ale notifikaci se nepodařilo odeslat';
            }
        }
        
        res.json({ 
            success: true, 
            message: `Importováno ${updatedCount} týmů z Livesportu${notificationMessage}`,
            count: updatedCount
        });

    } catch (error) {
        console.error('❌ Chyba při importu tabulky:', error);
        await logAdminAction(req.session.user, "IMPORT_TABULKY_ERROR", `Chyba při importu tabulky: ${error.message}`, 'admin', null, req, 'error', false);
        res.status(500).json({ success: false, error: error.message });
    }
});

router.post('/settings/clinch', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const mode = req.body.mode;
    
    // Načtení z MongoDB
    let settings = await Settings.findAll();
    if (!settings || Object.keys(settings).length === 0) settings = {};

    // 3. Nastavení nové hodnoty
    settings.clinchMode = (mode === 'cascade') ? 'cascade' : 'strict';

    // 4. Uložení do MongoDB
    try {
        await Settings.replaceAll(settings);
    } catch (err) {
        console.error("Kritická chyba při zápisu do MongoDB:", err);
    }
    await logAdminAction(req.session.user, "NASTAVENÍ_TABULKY", `Režim obarvování tabulky (clinch mode) změněn na: ${settings.clinchMode}`, 'admin', null, req);
    // Návrat na předchozí stránku (odkud se formulář odeslal)
    res.redirect('/admin');
});

router.get('/matches/import', requireAdmin, async (req, res) => {
    // 1. Načtení dat z MongoDB
    const currentSeason = await ChosenSeason.findAll();

    // Načítáme ligy z MongoDB
    let leaguesData = await Leagues.findAll();
    if (!leaguesData || Object.keys(leaguesData).length === 0) leaguesData = {};

    // Získáme unikátní seznam lig napříč všemi sezónami
    const uniqueLeagues = new Set();
    Object.values(leaguesData).forEach(seasonObj => {
        if (seasonObj.leagues && Array.isArray(seasonObj.leagues)) {
            seasonObj.leagues.forEach(l => uniqueLeagues.add(l.name));
        }
    });
    // Seřadíme abecedně
    const leaguesList = Array.from(uniqueLeagues).sort();

    // Pokud je seznam prázdný, dáme tam aspoň default
    if (leaguesList.length === 0) leaguesList.push("TELH");

    // Get league multigroup info for current season
    const leaguesForSeasonData = leaguesData[currentSeason]?.leagues || [];
    const leaguesInfo = leaguesList.map(liga => {
        const leagueObj = leaguesForSeasonData.find(l => l.name === liga);
        return {
            name: liga,
            isMultigroup: leagueObj?.isMultigroup || false,
            groupCount: leagueObj?.groupCount || 1
        };
    });

    // 2. Datumy (Dnes -> +14 dní)
    const today = new Date().toISOString().split('T')[0];
    const nextWeekDate = new Date();
    nextWeekDate.setDate(nextWeekDate.getDate() + 14);
    const nextWeek = nextWeekDate.toISOString().split('T')[0];

    // 3. Generování sezón (5 let zpět, 10 dopředu)
    const currentYearShort = parseInt(currentSeason.split('/')[0]);
    const currentYearFull = 2000 + currentYearShort;

    const seasonOptions = [];
    for (let i = -5; i <= 10; i++) {
        const y = currentYearFull + i;
        const nextY = y + 1;
        const label = `${String(y).slice(-2)}/${String(nextY).slice(-2)}`;
        seasonOptions.push(label);
    }

    // 4. HTML s tvým stylingem
    const html = `
    <!DOCTYPE html>
    <html lang="cs">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <title>Import z Livesport.cz</title>
        <link rel="stylesheet" href="/css/styles.css">
        <link rel="icon" href="/images/logo.png">
        <script>
            const leaguesInfo = ${JSON.stringify(leaguesInfo)};

            function updateGroupOptions() {
                const ligaSelect = document.querySelector('select[name="liga"]');
                const groupContainer = document.getElementById('groupContainer');
                const groupSelect = document.querySelector('select[name="group"]');

                const selectedLiga = ligaSelect.value;
                const leagueInfo = leaguesInfo.find(l => l.name === selectedLiga);

                if (leagueInfo && leagueInfo.isMultigroup) {
                    groupContainer.style.display = 'flex';
                    groupSelect.innerHTML = '<option value="">Všechny skupiny</option>';
                    for (let i = 0; i < leagueInfo.groupCount; i++) {
                        const option = document.createElement('option');
                        option.value = i + 1;
                        option.text = 'Skupina ' + String.fromCharCode(65 + i);
                        groupSelect.appendChild(option);
                    }
                } else {
                    groupContainer.style.display = 'none';
                    groupSelect.value = '';
                }
            }

            document.addEventListener('DOMContentLoaded', function() {
                const ligaSelect = document.querySelector('select[name="liga"]');
                if (ligaSelect) {
                    ligaSelect.addEventListener('change', updateGroupOptions);
                    updateGroupOptions();
                }
            });
        </script>
    </head>
    <body class="admin_site">
        
        <header class="header">
            <div class="header-main">
                <div class="logo_title">
                    <img alt="Logo" class="image_logo" src="/images/logo.png">
                    <h1 id="title">Import zápasů</h1>
                </div>
                <div class="header-user">
                    <a href="/admin" class="history-btn">← Zpět na admin</a>
                </div>
            </div>
            </div>
            <div style="display:flex; gap:10px;">
                <a href="/admin" style="color: orangered">Zpět do menu</a>
            </div>
        </header>

        <main class="main_page" style="flex-direction: column; align-items: center;">
            
            <div class="stats-container" style="width: 100%; max-width: 800px; text-align: left;">
                <h2 style="color: orangered; text-align: center;">Livesport.cz Import</h2>
                <p style="text-align: center; color: lightgrey;">
                    Vyber parametry a vlož odkaz na sekci <strong>ZÁPASY</strong> z webu livesport.cz.<br>
                    <small>Podporuje <strong>jakoukoliv</strong> ligu - stačí mít vytvořené týmy v databázi</small>
                </p>

                <div style="background: rgba(255, 69, 0, 0.1); border: 1px dashed orangered; padding: 15px; margin-bottom: 15px; ">
                    <p style="margin: 0; color: white; font-size: 14px;">
                        <strong>Příklady URL (záložka "Zápasy"):</strong><br>
                        <code style="color: #00ff00;">https://www.livesport.cz/zapasy/2025-2026/telh-UCEL8Q9b/</code><br>
                        <code style="color: #00ff00;">https://www.livesport.cz/hokej/svet/mistrovstvi-sveta/zapasy/</code><br>
                        <code style="color: #00ff00;">https://www.livesport.cz/hokej/cesko/tipsport-extraliga/zapasy/</code>
                    </p>
                </div>

                <form method="POST" action="/admin/matches/import-run" style="display: flex; flex-direction: column; gap: 15px; width: 100%;">
                    <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                    
                    <label style="display: flex; flex-direction: column; color: orangered;">
                        URL adresa z livesport.cz:
                        <input type="text" name="url" placeholder="https://www.livesport.cz/zapasy/2025-2026/telh-UCEL8Q9b/" required 
                               style="padding: 10px; background-color: #222; border: 1px solid orangered; color: white;">
                    </label>

                    <div style="display:flex; gap: 20px; flex-wrap: wrap;">
                        <label style="flex: 1; display: flex; flex-direction: column; color: orangered;">
                            Od data:
                            <input type="date" name="dateFrom" value="${today}" 
                                   style="padding: 10px; background-color: #222; border: 1px solid orangered; color: white;">
                        </label>
                        <label style="flex: 1; display: flex; flex-direction: column; color: orangered;">
                            Do data:
                            <input type="date" name="dateTo" value="${nextWeek}" 
                                   style="padding: 10px; background-color: #222; border: 1px solid orangered; color: white;">
                        </label>
                    </div>

                    <div style="display:flex; gap: 20px; flex-wrap: wrap;">
                        <label style="flex: 1; display: flex; flex-direction: column; color: orangered;">
                            Liga (dle leagues.json):
                            <select name="liga" style="padding: 10px; background-color: #222; border: 1px solid orangered; color: white;">
                                ${leaguesList.map(l => `<option value="${l}" ${l === 'TELH' ? 'selected' : ''}>${l}</option>`).join('')}
                            </select>
                        </label>

                        <label style="flex: 1; display: flex; flex-direction: column; color: orangered;">
                            Sezóna (pro výpočet roku):
                            <select name="season" style="padding: 10px; background-color: #222; border: 1px solid orangered; color: white;">
                                ${seasonOptions.map(s => `<option value="${s}" ${s === currentSeason ? 'selected' : ''}>${s}</option>`).join('')}
                            </select>
                        </label>
                    </div>

                    <div id="groupContainer" style="display: none; gap: 20px; flex-wrap: wrap;">
                        <label style="flex: 1; display: flex; flex-direction: column; color: orangered;">
                            Skupina (pro multigroup ligy):
                            <select name="group" style="padding: 10px; background-color: #222; border: 1px solid orangered; color: white;">
                            </select>
                        </label>
                    </div>
                    
                    <div style="display:flex; margin-top: 10px; padding: 10px; background: rgba(255, 69, 0, 0.1); border: 1px dashed orangered;">
                        <label style="display: flex; align-items: center; gap: 10px; color: white; cursor: pointer;">
                            <input type="checkbox" name="lockImported" style="transform: scale(1.3);">
                            <strong>Zamknout všechny importované zápasy pro tipování (Lze později odemknout)</strong>
                        </label>
                    </div>
                    
                    <button type="submit" class="login_button" style="width: 100%; margin-top: 10px;">Stáhnout data</button>
                </form>
            </div>
        </main>
    </body>
    </html>
    `;
    res.send(html);
});

router.post('/matches/import-run', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { url, dateFrom, dateTo, lockImported, group } = req.body;
    const liga = escapeHtml(req.body.liga);
    const season = escapeHtml(req.body.season);
    const shouldLock = lockImported === 'on';
    const selectedGroup = group ? parseInt(group) : null;

    try {
        // 1. Načtení týmů z DB
        const allTeams = await Teams.findAll();

        // Filter teams by group if selected
        const filteredTeams = selectedGroup
            ? allTeams.filter(t => t.liga === liga && t.group === selectedGroup)
            : allTeams.filter(t => t.liga === liga);

        // 2. Načtení existujících zápasů pro kontrolu duplicit
        const matchesDB = await Matches.findAll();
        let maxId = matchesDB.reduce((max, m) => {
            const numId = Number(m.id);
            return !isNaN(numId) && numId > max ? numId : max;
        }, 0);

        // 3. Stažení zápasů z Livesportu
        const importResult = await fetchMatchesFromLivesport({
            url,
            liga,
            season,
            dateFrom,
            dateTo,
            dbTeams: filteredTeams
        });

        if (!importResult.success) {
            console.error('❌ Chyba při importu z Livesport:', importResult.error);
            await logAdminAction(req.session.user, "IMPORT_ZÁPASŮ_LIVESPORT_ERROR", `Chyba při importu z Livesportu pro ${liga} (${season}): ${importResult.error}`, 'match', null, req, 'error', false);
            return res.status(500).send(`
            <!DOCTYPE html>
            <html lang="cs">
            <head>
                <meta charset="UTF-8">
                <title>Chyba importu</title>
                <link rel="stylesheet" href="/css/styles.css">
                <link rel="icon" href="/images/logo.png">
            </head>
            <body class="admin_site">
                <main class="main_page" style="flex-direction: column; align-items: center; padding: 40px;">
                    <div class="stats-container" style="border: 2px solid red; background: #330000;">
                        <h2 style="color: red;">❌ Chyba při importu</h2>
                        <p style="color: white;">${escapeHtml(importResult.error || 'Nepodařilo se stáhnout data z Livesportu')}</p>
                        <div style="margin-top: 20px;">
                            <a href="/admin/matches/import" class="action-btn" style="background-color: #333; border: 1px solid orangered;">← Zpět na import</a>
                        </div>
                    </div>
                </main>
            </body>
            </html>
            `);
        }

        // 4. Zpracování stažených zápasů
        let newMatchesCount = 0;
        let skippedCount = 0;
        let outOfRangeCount = importResult.stats?.outOfRange || 0;

        for (const match of importResult.matches) {
            // Kontrola existence - porovnáváme datum + ID týmů
            const exists = matchesDB.some(m => {
                if (!m.datetime) return false;
                return m.datetime.startsWith(match.date) &&
                       m.homeTeamId === match.homeTeamId &&
                       m.awayTeamId === match.awayTeamId;
            });

            if (!exists) {
                maxId++;
                matchesDB.push({
                    id: maxId,
                    homeTeamId: match.homeTeamId,
                    awayTeamId: match.awayTeamId,
                    datetime: match.datetime,
                    liga: liga,
                    season: season,
                    isPlayoff: false,
                    postponed: false,
                    locked: shouldLock,
                    result: null
                });
                newMatchesCount++;
            } else {
                skippedCount++;
            }
        }

        // 5. Uložení do MongoDB
        if (newMatchesCount > 0) {
            await Matches.replaceAll(matchesDB);
            console.log(`✅ Uloženo ${newMatchesCount} nových zápasů`);
        }

        // 6. Výsledková stránka
        const htmlRes = `
        <!DOCTYPE html>
        <html lang="cs">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
            <title>Výsledek importu z Livesport</title>
            <link rel="stylesheet" href="/css/styles.css">
            <link rel="icon" href="/images/logo.png">
        </head>
        <body class="admin_site">
            <header class="header">
                <div class="header-main">
                    <div class="logo_title">
                        <img alt="Logo" class="image_logo" src="/images/logo.png">
                        <h1 id="title">Výsledek importu</h1>
                    </div>
                    <div class="header-user">
                        <a href="/admin" class="history-btn">← Zpět na admin</a>
                    </div>
                </div>
                </div>
            </header>

            <main class="main_page" style="flex-direction: column; align-items: center;">
                <div class="stats-container" style="width: 100%; max-width: 700px;">
                    <h2 style="color: ${newMatchesCount > 0 ? '#00ff00' : 'orangered'};">
                        ${newMatchesCount > 0 ? 'Úspěch!' : 'Dokončeno'}
                    </h2>

                    <p style="color:gray; font-size:12px;">Zdroj: Livesport.cz | Liga: ${liga} | Sezóna: ${season}</p>

                    <table class="points-table" style="font-size: 14px; margin-top: 20px;">
                        <tr><td style="text-align: left;">Vybraná liga:</td><td>${liga}</td></tr>
                        <tr><td style="text-align: left;">Nalezeno na Livesportu:</td><td>${importResult.stats?.totalFound || 0}</td></tr>
                        <tr><td style="text-align: left;">Úspěšně spárováno:</td><td>${importResult.matches.length}</td></tr>
                        <tr><td style="text-align: left;">Nové zápasy:</td><td style="color: #00ff00; font-weight: bold;">${newMatchesCount}</td></tr>
                        <tr><td style="text-align: left;">Již existující:</td><td style="color: yellow;">${skippedCount}</td></tr>
                        <tr><td style="text-align: left;">Mimo datum. rozsah:</td><td style="color: gray;">${outOfRangeCount}</td></tr>
                    </table>

                    ${importResult.notFoundTeams.length > 0 ? `
                    <div style="margin-top: 20px; border: 1px solid red; padding: 10px; background: #330000;">
                        <h3 style="color: red; margin: 0 0 10px 0;">⚠️ Nespárované týmy (${importResult.notFoundTeams.length})</h3>
                        <p style="color: #ff9999; font-size: 12px; margin-bottom: 10px;">
                            Tyto týmy se nepodařilo najít v databázi. Zkontrolujte, zda máte vytvořené všechny týmy pro ligu ${liga}.
                        </p>
                        <ul style="color: white; text-align: left; columns: 1; max-height: 200px; overflow-y: auto;">
                            ${importResult.notFoundTeams.map(t => `<li>${escapeHtml(t)}</li>`).join('')}
                        </ul>
                    </div>
                    ` : ''}

                    <div style="margin-top: 20px; display: flex; gap: 10px; justify-content: center;">
                        <a href="/admin/matches/import" class="action-btn" style="background-color: #333; border: 1px solid orangered;">Zkusit znovu</a>
                        <a href="/admin" class="action-btn edit-btn">Správa zápasů</a>
                    </div>
                </div>
            </main>
        </body>
        </html>
        `;

        await logAdminAction(req.session.user, "IMPORT_ZÁPASŮ_LIVESPORT", `Importováno ${newMatchesCount} zápasů z Livesportu pro ${liga} (${season}) - celkem nalezeno: ${importResult.stats?.totalFound || 0}, spárováno: ${importResult.matches.length}, přeskočeno: ${skippedCount}, mimo rozsah: ${outOfRangeCount}${importResult.notFoundTeams.length > 0 ? `, nespárované týmy: ${importResult.notFoundTeams.join(', ')}` : ''}`, 'match', null, req, 'info', true);
        res.send(htmlRes);

    } catch (error) {
        console.error('❌ Chyba při importu z Livesport:', error);
        await logAdminAction(req.session.user, "IMPORT_ZÁPASŮ_LIVESPORT_ERROR", `Kritická chyba při importu z Livesportu pro ${liga} (${season}): ${error.message}`, 'match', null, req, 'critical', false);
        res.status(500).send(`
        <!DOCTYPE html>
        <html lang="cs">
        <head>
            <meta charset="UTF-8">
            <title>Chyba importu</title>
            <link rel="stylesheet" href="/css/styles.css">
            <link rel="icon" href="/images/logo.png">
        </head>
        <body class="admin_site">
            <main class="main_page" style="flex-direction: column; align-items: center; padding: 40px;">
                <div class="stats-container" style="border: 2px solid red; background: #330000;">
                    <h2 style="color: red;">❌ Chyba při importu</h2>
                    <p style="color: white;">${escapeHtml(error.message)}</p>
                    <pre style="color: #ff9999; background: #220000; padding: 10px;  overflow-x: auto;">${escapeHtml(error.stack)}</pre>
                    <div style="margin-top: 20px;">
                        <a href="/admin/matches/import" class="action-btn" style="background-color: #333; border: 1px solid orangered;">← Zpět na import</a>
                    </div>
                </div>
            </main>
        </body>
        </html>
        `);
    }
});
router.post('/leagues/transfers', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }

    const chosenSeason = await ChosenSeason.findAll();
    const selectedSeason = req.session.adminSeason || chosenSeason;

    let ligaNames = req.body.transferLeagues || [];
    if (!Array.isArray(ligaNames)) ligaNames = [ligaNames];
    ligaNames = ensureFriendlyLeagueEnabled(ligaNames);

    // Načtení existujících dat
    const existingData = await TransferLeagues.findAll() || {};

    // MIGRACE: Pokud stará data jsou ve formátu pole, převedeme je na objekt podle sezón
    if (Array.isArray(existingData)) {
        const oldLeagues = existingData;
        const migratedData = {};
        migratedData[chosenSeason] = oldLeagues; // Staré ligy přiřadíme k aktuální sezóně
        await TransferLeagues.replaceAll(migratedData);
        // Použijeme nová data
        const newData = await TransferLeagues.findAll() || {};
        newData[selectedSeason] = ligaNames;
        await TransferLeagues.replaceAll(newData);
    } else {
        // Aktualizace pouze pro vybranou sezónu
        existingData[selectedSeason] = ligaNames;
        await TransferLeagues.replaceAll(existingData);
    }

    await logAdminAction(req.session.user, "LIGY_S_PŘESTUPY", `Změněny ligy s přestupy pro sezónu ${selectedSeason}: ${ligaNames.join(', ')}`, 'league', null, req, 'info', true);
    res.redirect('/admin');
});

router.post('/settings/default-view', requireAdmin, async (req, res) => {
    try {
        const { defaultView, liga } = req.body;
        
        if (!defaultView || !['transfers', 'roster'].includes(defaultView)) {
            return res.status(400).json({ success: false, message: 'Neplatná hodnota defaultView' });
        }
        
        if (!liga) {
            return res.status(400).json({ success: false, message: 'Chybí liga' });
        }
        
        // Načtení existujících nastavení
        const settingsData = await Settings.findAll();
        
        // Pokud defaultView není objekt, inicializuj ho
        if (!settingsData.defaultView || typeof settingsData.defaultView !== 'object') {
            settingsData.defaultView = {};
        }
        
        // Uložení nastavení pro konkrétní ligu
        settingsData.defaultView[liga] = defaultView;
        
        // Uložení nastavení
        await Settings.replaceAll(settingsData);
        
        res.json({ success: true, message: 'Nastavení uloženo' });
    } catch (error) {
        console.error('Chyba při ukládání nastavení:', error);
        res.status(500).json({ success: false, message: 'Chyba při ukládání nastavení' });
    }
});

router.post('/settings/default-league', requireAdmin, async (req, res) => {
    try {
        const { defaultLeague, season } = req.body;
        
        if (!season) {
            return res.status(400).json({ success: false, message: 'Sezóna je povinná' });
        }
        
        // Načtení existujících nastavení
        const settingsData = await Settings.findAll();
        
        // Pokud defaultLeague není objekt, inicializuj ho
        if (!settingsData.defaultLeague || typeof settingsData.defaultLeague !== 'object') {
            settingsData.defaultLeague = {};
        }
        
        // Uložení nastavení pro konkrétní sezónu
        if (defaultLeague && defaultLeague.trim() !== '') {
            settingsData.defaultLeague[season] = defaultLeague;
        } else {
            delete settingsData.defaultLeague[season]; // Pokud je prázdné, smažeme nastavení (bude se používat automaticky)
        }
        
        // Uložení nastavení
        await Settings.replaceAll(settingsData);
        
        await logAdminAction(req.session.user, "DEFAULT_LEAGUE", `Defaultní liga pro sezónu ${season} nastavena na: ${defaultLeague || 'automaticky'}`, 'admin', null, req);
        
        res.redirect('/admin');
    } catch (error) {
        console.error('Chyba při ukládání default league:', error);
        res.status(500).json({ success: false, message: 'Chyba při ukládání' });
    }
});

router.get('/league-branding', requireAdmin, async (req, res) => {
    try {
        const [teams, brandings, leagues, chosenSeason] = await Promise.all([
            Teams.findAll(),
            LeagueBrandings.findAll(),
            Leagues.findAll(),
            ChosenSeason.findAll()
        ]);
        const seasonNames = getConfiguredSeasonNames(leagues, teams, brandings)
            .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));
        const requestedSeason = String(req.query.season || '');
        const selectedSeason = seasonNames.includes(requestedSeason)
            ? requestedSeason
            : (seasonNames.includes(String(chosenSeason || '')) ? String(chosenSeason) : (seasonNames[0] || ''));
        const leagueNames = getConfiguredLeagueNamesForSeason(leagues, selectedSeason, teams, brandings)
            .sort((a, b) => a.localeCompare(b, 'cs'));
        const requestedLeague = String(req.query.league || '');
        const selectedLeague = leagueNames.includes(requestedLeague) ? requestedLeague : (leagueNames[0] || '');
        const existingBranding = findLeagueBranding(brandings, selectedLeague, selectedSeason);
        const branding = existingBranding || {};
        const colors = normalizeLeagueColors(branding);
        const logo = getLeagueBrandingImageFilename(branding.logo);

        res.send(`<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Vzhled lig - administrace</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
    <style>
        .branding-page { max-width: 760px; margin: 30px auto; padding: 24px; }
        .branding-page h1 { margin-top: 0; }
        .branding-card { background: #1a1a2e; border: 1px solid #333; padding: 24px; margin-top: 20px; }
        .branding-field { display: grid; gap: 8px; margin: 18px 0; }
        .branding-field label { color: #ddd; font-weight: 600; }
        .branding-field select, .branding-field input[type="file"] { max-width: 100%; padding: 10px; background: #111827; color: white; border: 1px solid #444; }
        .branding-colors { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 14px; }
        .branding-field input[type="color"] { width: 100%; height: 44px; padding: 3px; background: #111827; border: 1px solid #444; }
        .branding-logo-preview { width: 112px; height: 112px; object-fit: contain; background: #111827; border: 1px solid #444; padding: 8px; }
        .branding-danger { border-color: #7f1d1d; }
        .branding-actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 22px; }
        .branding-note { color: #aaa; font-size: 13px; }
    </style>
</head>
<body class="usersite">
    <main class="admin_site branding-page">
        <p><a href="/admin" style="color: orangered;">← Zpět do adminu</a> · <a href="/admin/images/manage" style="color: #00d4ff;">Správce obrázků</a></p>
        <h1>🎨 Vzhled lig</h1>
        <p>Vzhled se ukládá pro konkrétní kombinaci ligy a sezóny a upravuje obsah uživatelských stránek včetně historie.</p>
        ${req.query.deleted === '1' ? '<p class="branding-note">Celý uložený vzhled ligy byl smazán.</p>' : ''}
        ${seasonNames.length && leagueNames.length ? `
        <form class="branding-card" method="GET" action="/admin/league-branding">
            <div class="branding-field">
                <label for="branding-season-select">Sezóna</label>
                <select id="branding-season-select" name="season" onchange="this.form.submit()">
                    ${seasonNames.map(season => `<option value="${escapeHtml(season)}" ${season === selectedSeason ? 'selected' : ''}>${escapeHtml(season)}</option>`).join('')}
                </select>
                <label for="branding-league-select">Liga</label>
                <select id="branding-league-select" name="league" onchange="this.form.submit()">
                    ${leagueNames.map(name => `<option value="${escapeHtml(name)}" ${name === selectedLeague ? 'selected' : ''}>${escapeHtml(name)}</option>`).join('')}
                </select>
            </div>
        </form>
        <form class="branding-card" method="POST" action="/admin/league-branding" enctype="multipart/form-data">
            <input type="hidden" name="_csrf" value="${escapeHtml(req.session.csrfToken || '')}">
            <input type="hidden" name="season" value="${escapeHtml(selectedSeason)}">
            <input type="hidden" name="league" value="${escapeHtml(selectedLeague)}">
            <h2>${escapeHtml(selectedLeague)} · ${escapeHtml(selectedSeason)}</h2>
            <div class="branding-colors">
                <div class="branding-field">
                    <label for="primaryColor">Hlavní barva</label>
                    <input id="primaryColor" name="primaryColor" type="color" value="${colors.primaryColor}" required>
                </div>
                <div class="branding-field">
                    <label for="secondaryColor">Doplňková barva</label>
                    <input id="secondaryColor" name="secondaryColor" type="color" value="${colors.secondaryColor}" required>
                </div>
                <div class="branding-field">
                    <label for="accentColor">Barva zvýraznění</label>
                    <input id="accentColor" name="accentColor" type="color" value="${colors.accentColor}" required>
                </div>
            </div>
            <div class="branding-field">
                <label for="league-logo">Logo ligy</label>
                <img id="league-logo-preview" class="branding-logo-preview" src="${logo ? `/images/${encodeURIComponent(logo)}` : ''}" alt="Náhled loga ligy" style="${logo ? '' : 'display:none;'}">
                <p id="league-logo-empty" class="branding-note" style="${logo ? 'display:none;' : ''}">Logo zatím není nastavené.</p>
                <input id="league-logo" name="logo" type="file" accept="image/png,image/jpeg,image/webp,image/gif">
                <input id="galleryLogo" name="galleryLogo" type="hidden" value="">
                <span class="branding-note">PNG, JPEG, WebP nebo GIF; maximálně 5 MB. Logo se upraví na vhodnou velikost.</span>
                ${logo ? '<label class="branding-note"><input type="checkbox" name="removeLogo" value="on"> Odebrat aktuální logo</label>' : ''}
                <button class="btn btn-secondary" type="button" onclick="openLeagueLogoSelector()">Vybrat obrázek z galerie</button>
            </div>
            <div class="branding-actions">
                <button class="btn btn-primary" type="submit">Uložit vzhled ligy</button>
                <a class="btn btn-secondary" href="/admin/images/manage">Správce obrázků</a>
            </div>
        </form>
        ${existingBranding ? `<form class="branding-card branding-danger" method="POST" action="/admin/league-branding/delete" onsubmit="return confirm('Opravdu smazat celý vzhled ligy ${escapeHtml(selectedLeague)} pro sezónu ${escapeHtml(selectedSeason)}?')">
            <input type="hidden" name="_csrf" value="${escapeHtml(req.session.csrfToken || '')}">
            <input type="hidden" name="season" value="${escapeHtml(selectedSeason)}">
            <input type="hidden" name="league" value="${escapeHtml(selectedLeague)}">
            <h2>Smazat celý vzhled</h2>
            <p class="branding-note">${branding.season ? 'Odstraní uložené barvy i logo pouze pro tuto ligu a sezónu.' : 'Odstraní starší vzhled bez sezóny, který se používá jako výchozí pro všechny sezóny této ligy.'}</p>
            <button class="btn" type="submit" style="background:#b91c1c;color:white;">Smazat vzhled ligy</button>
        </form>` : ''}
        <script>
            function openLeagueLogoSelector() {
                window.open('/admin/images/selector?callback=leagueBrandingLogo&preview=league-logo-preview', 'leagueLogoPicker', 'width=900,height=700');
            }
            window.addEventListener('message', event => {
                if (event.origin !== window.location.origin || event.data?.type !== 'imageSelected' || event.data.callbackField !== 'leagueBrandingLogo') return;
                document.getElementById('galleryLogo').value = event.data.filename;
                const preview = document.getElementById('league-logo-preview');
                preview.src = event.data.path;
                preview.style.display = '';
                document.getElementById('league-logo-empty').style.display = 'none';
                const removeLogo = document.querySelector('input[name="removeLogo"]');
                if (removeLogo) removeLogo.checked = false;
            });
            document.getElementById('league-logo').addEventListener('change', () => {
                document.getElementById('galleryLogo').value = '';
            });
        </script>` : '<div class="branding-card"><p>Zatím nejsou vytvořené žádné ligy s týmy, jejichž vzhled lze upravit.</p></div>'}
    </main>
</body>
</html>`);
    } catch (error) {
        console.error('Chyba při načítání vzhledu lig:', error);
        res.status(500).send('Vzhled lig se nepodařilo načíst.');
    }
});

router.post('/league-branding', requireAdmin, parseLeagueLogoUpload, async (req, res) => {
    let newLogoPath = '';
    let brandingSaved = false;
    try {
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).send('Neplatný CSRF token');
        }

        const season = String(req.body.season || '').trim();
        const league = String(req.body.league || '').trim();
        const colors = validateLeagueColors(req.body);
        if (!season || season.length > 100 || !league || league.length > 100 || !colors) {
            return res.status(400).send('Vyberte platnou sezónu a ligu a zadejte barvy ve formátu #RRGGBB.');
        }

        const [teams, brandings, leagues] = await Promise.all([
            Teams.findAll(),
            LeagueBrandings.findAll(),
            Leagues.findAll()
        ]);
        const leagueExists = getConfiguredLeagueNamesForSeason(leagues, season, teams, brandings).includes(league);
        if (!leagueExists) return res.status(400).send('Vybraná liga nebyla nalezena pro tuto sezónu.');

        const currentBranding = findLeagueBranding(brandings, league, season) || {};
        let logo = getLeagueBrandingImageFilename(currentBranding.logo);
        const removeLogo = req.body.removeLogo === 'on';
        const selectedGalleryLogo = String(req.body.galleryLogo || '').trim();
        if (selectedGalleryLogo && (!getLeagueBrandingImageFilename(selectedGalleryLogo) || !getAvailableImages().some(image => image.filename === selectedGalleryLogo))) {
            return res.status(400).send('Vybraný obrázek v galerii nebyl nalezen.');
        }
        if (removeLogo && !selectedGalleryLogo) logo = '';
        if (selectedGalleryLogo) logo = selectedGalleryLogo;

        if (req.file) {
            let imageBuffer;
            try {
                imageBuffer = await require('sharp')(req.file.buffer, { limitInputPixels: 40000000 })
                    .rotate()
                    .resize(512, 512, { fit: 'inside', withoutEnlargement: true })
                    .png()
                    .toBuffer();
            } catch (imageError) {
                return res.status(400).send('Soubor není platný obrázek nebo jej nelze zpracovat.');
            }

            const filename = `league-${crypto.randomBytes(12).toString('hex')}.png`;
            const imagesDir = path.resolve(__dirname, '..', 'data', 'images');
            await fs.promises.mkdir(imagesDir, { recursive: true });
            newLogoPath = path.join(imagesDir, filename);
            await fs.promises.writeFile(newLogoPath, imageBuffer, { flag: 'wx' });
            logo = filename;
        }

        const collection = await LeagueBrandings.getCollection();
        const brandingId = getLeagueBrandingKey(season, league);
        const update = {
            $set: {
                season,
                league,
                ...colors,
                logo,
                updatedAt: new Date(),
                updatedBy: String(req.session.user || '')
            }
        };
        if (req.file) {
            update.$set.logoData = await fs.promises.readFile(newLogoPath);
            update.$set.logoContentType = 'image/png';
        } else if (removeLogo || selectedGalleryLogo) {
            update.$unset = { logoData: '', logoContentType: '' };
        }
        await collection.updateOne({ _id: brandingId }, update, { upsert: true });
        brandingSaved = true;

        const previousLogo = getLeagueLogoFilename(currentBranding.logo);
        if (previousLogo && previousLogo !== logo) {
            const stillUsed = await collection.countDocuments({ logo: previousLogo });
            if (stillUsed === 0) {
                await fs.promises.unlink(path.join(__dirname, '..', 'data', 'images', previousLogo)).catch(() => {});
            }
        }

        await logAdminAction(req.session.user, 'LEAGUE_BRANDING_UPDATE', `Upraven vzhled ligy ${league} pro sezónu ${season}`, 'leagueBrandings', brandingId, req);
        res.redirect(`/admin/league-branding?season=${encodeURIComponent(season)}&league=${encodeURIComponent(league)}`);
    } catch (error) {
        if (newLogoPath && !brandingSaved) await fs.promises.unlink(newLogoPath).catch(() => {});
        console.error('Chyba při ukládání vzhledu lig:', error);
        res.status(500).send('Vzhled ligy se nepodařilo uložit.');
    }
});

router.post('/league-branding/delete', requireAdmin, async (req, res) => {
    try {
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).send('Neplatný CSRF token');
        }

        const season = String(req.body.season || '').trim();
        const league = String(req.body.league || '').trim();
        if (!season || season.length > 100 || !league || league.length > 100) {
            return res.status(400).send('Vyberte platnou sezónu a ligu.');
        }

        const [brandings, leagues, teams] = await Promise.all([
            LeagueBrandings.findAll(),
            Leagues.findAll(),
            Teams.findAll()
        ]);
        if (!getConfiguredLeagueNamesForSeason(leagues, season, teams, brandings).includes(league)) {
            return res.status(400).send('Vybraná liga nebyla nalezena pro tuto sezónu.');
        }

        const branding = findLeagueBranding(brandings, league, season);
        if (branding?._id) {
            const collection = await LeagueBrandings.getCollection();
            const result = await collection.deleteOne({ _id: branding._id });
            if (result.deletedCount) {
                const logo = getLeagueLogoFilename(branding.logo);
                if (logo && await collection.countDocuments({ logo }) === 0) {
                    await fs.promises.unlink(path.join(__dirname, '..', 'data', 'images', logo)).catch(() => {});
                }
                await logAdminAction(req.session.user, 'LEAGUE_BRANDING_DELETE', `Smazán celý vzhled ligy ${league} pro sezónu ${season}`, 'leagueBrandings', branding._id, req);
            }
        }

        res.redirect(`/admin/league-branding?season=${encodeURIComponent(season)}&league=${encodeURIComponent(league)}&deleted=1`);
    } catch (error) {
        console.error('Chyba při mazání vzhledu ligy:', error);
        res.status(500).send('Vzhled ligy se nepodařilo smazat.');
    }
});

router.get('/images/manage', requireAdmin, async (req, res) => {
    const imagesDir = path.join(__dirname, '..', 'data', 'images');
    const [teams, selectedSeason, leagueBrandings] = await Promise.all([
        Teams.findAll(),
        ChosenSeason.findAll(),
        LeagueBrandings.findAll()
    ]);
    
    // AUTOMATICKÁ SYNCHRONIZACE - zkontroluj chybějící obrázky a stáhni je
    try {
        const neededLogos = new Set(teams.map(t => t.logo).filter(Boolean));
        const localFiles = fs.existsSync(imagesDir) ? 
            fs.readdirSync(imagesDir).filter(f => f.match(/\.(jpg|jpeg|png|gif|webp)$/i)) : [];
        const missingLogos = [...neededLogos].filter(logo => !localFiles.includes(logo));
        
        if (missingLogos.length > 0) {
            console.log(`🔄 Auto-sync: Stahuji ${missingLogos.length} chybějících obrázků z produkce...`);
            
            const axios = require('axios');
            const PRODUCTION_URL = 'https://telhtipova-ka.onrender.com';
            let downloadedCount = 0;
            
            for (const logo of missingLogos) {
                try {
                    const response = await axios.get(`${PRODUCTION_URL}/logoteamu/${logo}`, {
                        responseType: 'arraybuffer',
                        timeout: 5000
                    });
                    
                    const localPath = path.join(imagesDir, logo);
                    fs.writeFileSync(localPath, response.data);
                    downloadedCount++;
                    
                } catch (error) {
                    console.log(`❌ Auto-sync failed: ${logo} - ${error.message}`);
                }
            }
            
            if (downloadedCount > 0) {
                console.log(`✅ Auto-sync dokončen: Staženo ${downloadedCount}/${missingLogos.length} obrázků`);
            }
        }
    } catch (error) {
        console.log('⚠️ Auto-sync selhal:', error.message);
    }
    
    // Pojistka, kdyby složka neexistovala
    if (!fs.existsSync(imagesDir)) {
        fs.mkdirSync(imagesDir, { recursive: true });
    }

    // Načteme všechny soubory, které jsou obrázky
    const files = fs.readdirSync(imagesDir).filter(f => f.match(/\.(jpg|jpeg|png|gif|webp)$/i));

    // Filter teams by selectedSeason - admin should only see logos from current season
    const teamsFromCurrentSeason = teams.filter(t => t.season === selectedSeason);
    const usedLogos = new Set(teamsFromCurrentSeason.map(t => t.logo).filter(Boolean));

    // Mapování: logo -> týmy které ho používají
    const logoToTeams = {};
    teamsFromCurrentSeason.forEach(t => {
        if (t.logo && files.includes(t.logo)) {
            if (!logoToTeams[t.logo]) logoToTeams[t.logo] = [];
            logoToTeams[t.logo].push({ name: t.name, id: t.id, liga: t.liga });
        }
    });

    // Týmy bez loga (nebo s chybějícím souborem)
    const teamsWithoutLogo = teamsFromCurrentSeason
        .filter(t => !t.logo || !files.includes(t.logo))
        .map(t => ({ name: t.name, id: t.id, liga: t.liga, missingFile: t.logo && !files.includes(t.logo) }));

    // Loga používaná v jiných sezónách (ale ne v aktuální)
    const teamsFromOtherSeasons = teams.filter(t => t.season !== selectedSeason);
    const logosUsedInOtherSeasons = new Set(teamsFromOtherSeasons.map(t => t.logo).filter(Boolean));

    // Mapování: logo -> týmy v jiných sezónách
    const logoToTeamsOtherSeasons = {};
    teamsFromOtherSeasons.forEach(t => {
        if (t.logo && files.includes(t.logo) && !usedLogos.has(t.logo)) {
            if (!logoToTeamsOtherSeasons[t.logo]) logoToTeamsOtherSeasons[t.logo] = [];
            logoToTeamsOtherSeasons[t.logo].push({ name: t.name, id: t.id, liga: t.liga, season: t.season });
        }
    });

    const leagueBrandingsForGallery = Array.isArray(leagueBrandings) ? leagueBrandings : [];
    const logoToLeagueBrandings = {};
    leagueBrandingsForGallery.forEach(branding => {
        const logo = getLeagueBrandingImageFilename(branding.logo);
        if (!logo || !files.includes(logo)) return;
        if (!logoToLeagueBrandings[logo]) logoToLeagueBrandings[logo] = [];
        logoToLeagueBrandings[logo].push({
            league: String(branding.league || ''),
            season: String(branding.season || 'Všechny sezóny')
        });
    });
    const leagueBrandingLogosCurrentSeason = new Set(leagueBrandingsForGallery
        .filter(branding => !branding.season || String(branding.season) === String(selectedSeason))
        .map(branding => getLeagueBrandingImageFilename(branding.logo))
        .filter(Boolean));
    const leagueBrandingLogosOtherSeasons = new Set(leagueBrandingsForGallery
        .filter(branding => branding.season && String(branding.season) !== String(selectedSeason))
        .map(branding => getLeagueBrandingImageFilename(branding.logo))
        .filter(Boolean));
    leagueBrandingLogosCurrentSeason.forEach(logo => usedLogos.add(logo));
    leagueBrandingLogosOtherSeasons.forEach(logo => logosUsedInOtherSeasons.add(logo));

    // Získáme hashe pro detekci duplicit (načteme z MongoDB pokud existují)
    let imageHashes = [];
    let duplicates = { exact: [], similar: [], filenameConflicts: [] };
    try {
        const { connectToDatabase } = require('../config/database');
        const db = await connectToDatabase();
        const hashCollection = db.collection('image_hashes');
        imageHashes = await hashCollection.find({}).toArray();
        
        // Pokud nemáme hashe v DB, naskenujeme je
        if (imageHashes.length === 0) {
            imageHashes = await scanImageHashes(imagesDir);
            await syncImageHashesToDatabase(db, imagesDir);
        }
        
        // Najdeme duplicity - pouze identické soubory (MD5), žádná vizuální podobnost vůbec
        duplicates = findDuplicates(imageHashes, { similarThreshold: -1 });
    } catch (err) {
        console.log('ℹ️ Hash index není dostupný, pokračuji bez detekce duplicit');
    }

    // Seskuptíme obrázky podle duplicit
    const duplicateGroups = {};
    [...duplicates.exact, ...duplicates.similar].forEach(dup => {
        const key = dup.type === 'exact' ? dup.original : dup.image1;
        if (!duplicateGroups[key]) duplicateGroups[key] = [];
        duplicateGroups[key].push(dup);
    });

    let html = `
    <!DOCTYPE html>
    <html lang="cs">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <title>Galerie obrázků - Správa log</title>
        <link rel="stylesheet" href="/css/styles.css">
        <link rel="icon" href="/images/logo.png">
        <style>
            .gallery-container { padding: 20px; }
            .gallery-header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 15px; margin-bottom: 20px; }
            .gallery-stats { display: flex; gap: 20px; flex-wrap: wrap; }
            .stat-box { background: #1a1a2e; padding: 10px 20px;  border: 1px solid #333; }
            .stat-box .number { font-size: 1.5em; font-weight: bold; color: #00d4ff; }
            .stat-box .label { font-size: 0.85em; color: #888; }
            .stat-box.clickable { cursor: pointer; transition: all 0.2s; border-color: #00d4ff; }
            .stat-box.clickable:hover { background: #252540; transform: translateY(-2px); box-shadow: 0 4px 12px rgba(0,212,255,0.3); }
            .modal-detail { max-width: 800px; width: 90vw; }
            .modal-detail h3 { margin-top: 0; color: #00d4ff; }
            .detail-section { margin: 15px 0; }
            .detail-section h4 { color: #888; margin-bottom: 10px; font-size: 0.9em; text-transform: uppercase; }
            .team-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; max-height: 400px; overflow-y: auto; }
            .team-item { background: #252540; padding: 8px 12px;  display: flex; align-items: center; gap: 8px; }
            .team-item .team-logo-preview { width: 24px; height: 24px; object-fit: contain;  background: #1a1a2e; }
            .team-item .team-name { font-size: 0.9em; color: #fff; }
            .team-item .team-liga { font-size: 0.75em; color: #666; margin-left: auto; }
            .team-item.missing-file { border-left: 3px solid #ffaa00; }
            .empty-state { text-align: center; padding: 40px; color: #666; }
            .logo-team-group { margin-bottom: 15px; border-bottom: 1px solid #333; padding-bottom: 10px; }
            .logo-team-group:last-child { border-bottom: none; }
            .logo-header { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; }
            .logo-header img { width: 40px; height: 40px; object-fit: contain;  background: #1a1a2e; }
            .logo-header .logo-name { font-weight: bold; color: #fff; }
            .upload-section { background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%); border: 2px dashed #00d4ff; padding: 30px; margin-bottom: 30px;  text-align: center; }
            .upload-section.dragover { background: rgba(0, 212, 255, 0.1); border-color: #00ff00; }
            .file-input-wrapper { position: relative; display: inline-block; margin: 10px; }
            .file-input-wrapper input[type="file"] { display: none; }
            .file-input-label { background: #00d4ff; color: #000; padding: 12px 24px;  cursor: pointer; font-weight: bold; display: inline-flex; align-items: center; gap: 8px; }
            .file-input-label:hover { background: #00b4d8; }
            .duplicate-warning { background: #ff4444; color: white; padding: 15px;  margin: 10px 0; display: none; }
            .duplicate-warning.visible { display: block; }
            .duplicate-group { background: rgba(255, 68, 68, 0.1); border: 1px solid #ff4444; padding: 10px; margin: 5px 0;  }
            .batch-upload-preview { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 15px; margin-top: 20px; }
            .preview-item { position: relative; background: #1a1a2e; padding: 10px;  text-align: center; }
            .preview-item img { max-width: 100%; height: 100px; object-fit: cover;  }
            .preview-item .filename { font-size: 0.75em; color: #888; margin-top: 5px; word-break: break-all; }
            .preview-item .duplicate-badge { position: absolute; top: 5px; right: 5px; background: #ff4444; color: white; padding: 2px 8px;  font-size: 0.75em; }
            .preview-item .similar-badge { position: absolute; top: 5px; right: 5px; background: #ffaa00; color: #000; padding: 2px 8px;  font-size: 0.75em; }
            .filter-tabs { display: flex; gap: 10px; margin-bottom: 20px; flex-wrap: wrap; }
            .filter-tab { background: #1a1a2e; border: 1px solid #444; padding: 10px 20px;  cursor: pointer; color: #888; }
            .filter-tab.active { background: #00d4ff; color: #000; border-color: #00d4ff; }
            .filter-tab:hover:not(.active) { border-color: #00d4ff; color: #00d4ff; }
            .gallery-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 20px; }
            .gallery-item { position: relative; background: #1a1a2e;  overflow: hidden; border: 2px solid transparent; transition: all 0.3s ease; }
            .gallery-item:hover { border-color: #00d4ff; transform: translateY(-2px); }
            .gallery-item.selected { border-color: #00ff00; box-shadow: 0 0 20px rgba(0, 255, 0, 0.3); }
            .gallery-item.duplicate { border-color: #ff4444; }
            .gallery-item.similar { border-color: #ffaa00; }
            .gallery-item img { width: 100%; height: 150px; object-fit: cover; cursor: pointer; }
            .gallery-item .info { padding: 12px; }
            .gallery-item .name { font-size: 0.85em; color: #fff; word-break: break-all; }
            .gallery-item .meta { font-size: 0.75em; color: #666; margin-top: 5px; }
            .gallery-item .branding-usage { color: #c4b5fd; }
            .gallery-item .checkbox { position: absolute; top: 10px; left: 10px; width: 24px; height: 24px; cursor: pointer; }
            .gallery-item .status-badge { position: absolute; top: 10px; right: 10px; padding: 4px 10px;  font-size: 0.7em; font-weight: bold; }
            .gallery-item .status-badge.active { background: #00ff00; color: #000; }
            .gallery-item .status-badge.unused { background: #666; color: #fff; }
            .gallery-item .status-badge.other-season { background: #ffaa00; color: #000; }
            .gallery-item.other-season { border-color: #ffaa00; }
            .gallery-item .duplicate-badge { position: absolute; bottom: 60px; left: 10px; right: 10px; background: rgba(255, 68, 68, 0.9); color: white; padding: 5px;  font-size: 0.75em; text-align: center; }
            .gallery-item .similar-badge { position: absolute; bottom: 60px; left: 10px; right: 10px; background: rgba(255, 170, 0, 0.9); color: #000; padding: 5px;  font-size: 0.75em; text-align: center; }
            .gallery-item .actions { display: flex; gap: 5px; padding: 10px; }
            .gallery-item .actions a, .gallery-item .actions button { flex: 1; text-align: center; padding: 8px;  font-size: 0.8em; text-decoration: none; border: none; cursor: pointer; }
            .gallery-item .actions .delete { background: #ff4444; color: white; }
            .gallery-item .actions .delete:disabled { background: #444; cursor: not-allowed; }
            .bulk-actions { display: none; position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%); background: #1a1a2e; border: 2px solid #00d4ff; padding: 15px 30px;  box-shadow: 0 4px 20px rgba(0,0,0,0.5); z-index: 100; }
            .bulk-actions.visible { display: flex; gap: 10px; align-items: center; }
            .modal-overlay { display: none; position: fixed; top: 0; left: 0; right: 0; bottom: 0; background: rgba(0,0,0,0.8); z-index: 1000; justify-content: center; align-items: center; }
            .modal-overlay.visible { display: flex; }
            .modal-content { background: #1a1a2e; padding: 30px;  max-width: 90vw; max-height: 90vh; overflow: auto; border: 2px solid #00d4ff; }
            .modal-content img { max-width: 100%; max-height: 70vh; }
            .duplicates-section { background: rgba(255, 68, 68, 0.1); border: 1px solid #ff4444; padding: 20px; margin-bottom: 30px;  }
            .duplicates-section h3 { color: #ff4444; margin-top: 0; }
            .duplicate-comparison { display: flex; gap: 20px; flex-wrap: wrap; margin: 15px 0; padding: 15px; background: rgba(0,0,0,0.3);  }
            .duplicate-comparison img { width: 150px; height: 150px; object-fit: cover;  }
            .duplicate-info { flex: 1; min-width: 200px; }
        </style>
    </head>
    <body class="usersite">
        <main class="admin_site gallery-container">
            <div class="gallery-header">
                <div>
                    <h1>🖼️ Galerie obrázků</h1>
                    <p>
                        <a href="/admin" style="color: orangered;">← Zpět do adminu</a>
                        · <a href="/admin/league-branding" style="color: #00d4ff;">🎨 Customizace lig</a>
                    </p>
                </div>
                <div class="gallery-stats">
                    <div class="stat-box">
                        <div class="number">${files.length}</div>
                        <div class="label">Celkem obrázků</div>
                    </div>
                    <div class="stat-box clickable" onclick="openUsedLogosModal()">
                        <div class="number" style="color: #00ff00;">${[...usedLogos].filter(l => files.includes(l)).length}</div>
                        <div class="label">Používá se ↗</div>
                    </div>
                    <div class="stat-box clickable" onclick="openOtherSeasonModal()">
                        <div class="number" style="color: #ffaa00;">${[...logosUsedInOtherSeasons].filter(l => files.includes(l) && !usedLogos.has(l)).length}</div>
                        <div class="label">Jiná sezóna ↗</div>
                    </div>
                    <div class="stat-box">
                        <div class="number" style="color: ${files.filter(f => !usedLogos.has(f) && !logosUsedInOtherSeasons.has(f)).length > 0 ? '#ffaa00' : '#666'};">${files.filter(f => !usedLogos.has(f) && !logosUsedInOtherSeasons.has(f)).length}</div>
                        <div class="label">Přebytečné</div>
                    </div>
                    <div class="stat-box">
                        <div class="number" style="color: ${duplicates.exact.length + duplicates.similar.length > 0 ? '#ff4444' : '#00ff00'};">${duplicates.exact.length + duplicates.similar.length}</div>
                        <div class="label">Duplicity</div>
                    </div>
                    <div class="stat-box clickable" onclick="openMissingLogosModal()" style="color: ${teamsWithoutLogo.length > 0 ? '#ff4444' : '#666'};">
                        <div class="number">${teamsWithoutLogo.length}</div>
                        <div class="label">Chybějící loga ↗</div>
                    </div>
                </div>
            </div>

            <!-- Upload sekce -->
            <div class="upload-section" id="dropZone">
                <h3>📤 Nahrát obrázky</h3>
                <p style="color: #888; margin: 10px 0;">Přetáhni soubory sem nebo vyber z počítače (podporováno více souborů najednou)</p>
                <div class="file-input-wrapper">
                    <input type="file" id="fileInput" accept="image/*" multiple onchange="handleFiles(this.files)">
                    <label for="fileInput" class="file-input-label">
                        📁 Vybrat obrázky
                    </label>
                </div>
                <div class="file-input-wrapper">
                    <input type="file" id="folderInput" webkitdirectory directory onchange="handleFiles(this.files)">
                    <label for="folderInput" class="file-input-label" style="background: #666;">
                        📂 Vybrat složku
                    </label>
                </div>
                <p style="color: #666; font-size: 0.85em; margin-top: 15px;">
                    <a href="/admin/images/reset-hashes" style="color: #ffaa00;" onclick="return confirm('Přepočítat všechny hashe obrázků? Toto může chvíli trvat.')">🔄 Přepočítat hashe obrázků</a>
                    <a href="/admin/images/diagnose" style="color: #00d4ff; margin-left: 15px;" onclick="return confirm('Spustit diagnostiku obrázků?')">🔍 Diagnostika rozdílů</a>
                    <span style="color: #00ff00; margin-left: 15px;">🔄 Auto-sync zapnut</span>
                </p>
                <div id="duplicateWarning" class="duplicate-warning"></div>
                <div id="uploadPreview" class="batch-upload-preview"></div>
                <button id="uploadBtn" class="btn new-btn-admin" style="display: none; margin-top: 20px;" onclick="uploadFiles()">
                    🚀 Nahrát vybrané soubory
                </button>
            </div>

            <!-- Sekce duplicit -->
            ${(duplicates.exact.length > 0 || duplicates.similar.length > 0) ? `
            <div class="duplicates-section">
                <h3>⚠️ Nalezeny duplicity (${duplicates.exact.length} identických, ${duplicates.similar.length} podobných)</h3>
                <p style="color: #888; margin-bottom: 15px;">Následující obrázky jsou duplicitní. Zvaž jejich smazání pro úsporu místa.</p>
                ${duplicates.exact.map(dup => `
                    <div class="duplicate-comparison">
                        <div>
                            <img src="/logoteamu/${dup.original}" alt="">
                            <p style="font-size: 0.8em; color: #888; margin-top: 5px;">${dup.original}</p>
                        </div>
                        <div style="display: flex; align-items: center; color: #ff4444; font-size: 1.5em;">=</div>
                        <div>
                            <img src="/logoteamu/${dup.duplicate}" alt="">
                            <p style="font-size: 0.8em; color: #888; margin-top: 5px;">${dup.duplicate}</p>
                            <a href="/admin/images/delete/${dup.duplicate}" class="btn" style="background: #ff4444; color: white; padding: 5px 15px; font-size: 0.8em; margin-top: 5px;">Smazat duplicitu</a>
                        </div>
                    </div>
                `).join('')}
                ${duplicates.similar.slice(0, 5).map(dup => `
                    <div class="duplicate-comparison">
                        <div>
                            <img src="/logoteamu/${dup.image1}" alt="">
                            <p style="font-size: 0.8em; color: #888; margin-top: 5px;">${dup.image1}</p>
                        </div>
                        <div style="display: flex; align-items: center; color: #ffaa00; font-size: 1.2em;">~${dup.similarity}%</div>
                        <div>
                            <img src="/logoteamu/${dup.image2}" alt="">
                            <p style="font-size: 0.8em; color: #888; margin-top: 5px;">${dup.image2}</p>
                        </div>
                    </div>
                `).join('')}
                ${duplicates.similar.length > 5 ? `<p style="color: #888;">... a dalších ${duplicates.similar.length - 5} podobných párů</p>` : ''}
            </div>
            ` : ''}

            <!-- Filtry -->
            <div class="filter-tabs">
                <div class="filter-tab active" onclick="filterImages('all')">Všechny</div>
                <div class="filter-tab" onclick="filterImages('active')">Používané</div>
                <div class="filter-tab" onclick="filterImages('other-season')">Jiná sezóna</div>
                <div class="filter-tab" onclick="filterImages('unused')">Nepoužité</div>
                <div class="filter-tab" onclick="filterImages('duplicates')">Duplicity</div>
            </div>

            <!-- Galerie -->
            <div class="gallery-grid" id="gallery">
                ${files.map(file => {
        const isActive = usedLogos.has(file) || leagueBrandingLogosCurrentSeason.has(file);
        const isDuplicate = duplicateGroups[file] || duplicates.exact.some(d => d.duplicate === file);
        const isSimilar = duplicates.similar.some(d => d.image1 === file || d.image2 === file);
        const isUsedInOtherSeason = !isActive && logosUsedInOtherSeasons.has(file);
        const isUsedAnywhere = isActive || logosUsedInOtherSeasons.has(file);
        const fileData = imageHashes.find(h => h.filename === file);
        const size = fileData ? (fileData.size / 1024).toFixed(1) : '?';
        const leagueBrandingUsage = (logoToLeagueBrandings[file] || []).map(branding =>
            `<div class="meta branding-usage">🎨 Vzhled ligy: ${escapeHtml(branding.league)} (${escapeHtml(branding.season)})</div>`
        ).join('');

        return `
                    <div class="gallery-item ${isActive ? '' : 'unused'} ${isDuplicate ? 'duplicate' : ''} ${isSimilar ? 'similar' : ''} ${isUsedInOtherSeason ? 'other-season' : ''}" 
                         data-filename="${file}" 
                         data-status="${isActive ? 'active' : isUsedInOtherSeason ? 'other-season' : 'unused'}"
                         data-duplicate="${isDuplicate || isSimilar}">
                        <input type="checkbox" class="checkbox" onchange="toggleSelection('${file}')">
                        <span class="status-badge ${isActive ? 'active' : isUsedInOtherSeason ? 'other-season' : 'unused'}">
                            ${isActive ? 'POUŽÍVÁ SE' : isUsedInOtherSeason ? 'JINÁ SEZÓNA' : 'NEVYUŽITO'}
                        </span>
                        ${isDuplicate ? `<div class="duplicate-badge">⚠️ Duplicitní</div>` : ''}
                        ${isSimilar && !isDuplicate ? `<div class="similar-badge">~ Podobný</div>` : ''}
                        <img src="/logoteamu/${file}" alt="${file}" onclick="openModal('/logoteamu/${file}')">
                        <div class="info">
                            <div class="name">${file}</div>
                            <div class="meta">${size} KB</div>
                            ${leagueBrandingUsage}
                        </div>
                        <div class="actions">
                            ${!isUsedAnywhere
            ? `<a href="/admin/images/delete/${file}" class="delete" onclick="return confirm('Opravdu smazat tento obrázek?')">Smazat</a>`
            : `<button class="delete" disabled title="Obrázek používá tým nebo vzhled ligy">Smazat</button>`
        }
                        </div>
                    </div>
                    `;
    }).join('')}
            </div>
            
            ${files.length === 0 ? '<p style="text-align:center; color: gray; padding: 40px;">Žádné obrázky nenalezeny.</p>' : ''}

            <!-- Bulk actions -->
            <div class="bulk-actions" id="bulkActions">
                <span id="selectedCount">0 vybráno</span>
                <button class="btn" onclick="deleteSelected()" style="background: #ff4444; color: white;">Smazat vybrané</button>
                <button class="btn" onclick="clearSelection()" style="background: #666;">Zrušit výběr</button>
            </div>

            <!-- Modal pro zobrazení obrázku -->
            <div class="modal-overlay" id="modal" onclick="closeModal()">
                <div class="modal-content" onclick="event.stopPropagation()">
                    <img id="modalImage" src="" alt="">
                    <div style="display: flex; justify-content: center; gap: 10px; margin-top: 20px;">
                        <a id="modalDelete" class="btn" style="background: #ff4444; color: white;" href="#">Smazat</a>
                        <button class="btn" onclick="closeModal()" style="background: #666;">Zavřít</button>
                    </div>
                </div>
            </div>

            <!-- Modal: Používaná loga -->
            <div class="modal-overlay" id="usedLogosModal" onclick="closeUsedLogosModal()">
                <div class="modal-content modal-detail" onclick="event.stopPropagation()">
                    <h3>📊 Používaná loga (${Object.keys(logoToTeams).length})</h3>
                    <div class="detail-content">
                        ${Object.keys(logoToTeams).length === 0 ?
                            '<div class="empty-state">Žádná používaná loga</div>' :
                            Object.entries(logoToTeams).map(([logo, teams]) => `
                                <div class="logo-team-group">
                                    <div class="logo-header">
                                        <img src="/logoteamu/${logo}" alt="${logo}">
                                        <span class="logo-name">${logo}</span>
                                        <span style="color: #888; font-size: 0.85em;">(${teams.length} týmů)</span>
                                    </div>
                                    <div class="team-list">
                                        ${teams.map(t => `
                                            <div class="team-item">
                                                <span class="team-name">${t.name}</span>
                                                <span class="team-liga">${t.liga || '-'}</span>
                                            </div>
                                        `).join('')}
                                    </div>
                                </div>
                            `).join('')
                        }
                    </div>
                    <div style="display: flex; justify-content: center; margin-top: 20px;">
                        <button class="btn" onclick="closeUsedLogosModal()" style="background: #666;">Zavřít</button>
                    </div>
                </div>
            </div>

            <!-- Modal: Chybějící loga -->
            <div class="modal-overlay" id="missingLogosModal" onclick="closeMissingLogosModal()">
                <div class="modal-content modal-detail" onclick="event.stopPropagation()">
                    <h3 style="color: #ff4444;">⚠️ Týmy bez loga (${teamsWithoutLogo.length})</h3>
                    <div class="detail-content">
                        ${teamsWithoutLogo.length === 0 ?
                            '<div class="empty-state" style="color: #00ff00;">✅ Všechny týmy mají logo!</div>' :
                            `
                            <div class="detail-section">
                                <h4>Seznam týmů (${teamsWithoutLogo.length})</h4>
                                <div class="team-list">
                                    ${teamsWithoutLogo.map(t => `
                                        <div class="team-item ${t.missingFile ? 'missing-file' : ''}">
                                            <span class="team-name">${t.name}</span>
                                            <span class="team-liga">${t.liga || '-'}</span>
                                            ${t.missingFile ? '<span style="color: #ffaa00; font-size: 0.75em;">⚠️ Soubor chybí</span>' : ''}
                                        </div>
                                    `).join('')}
                                </div>
                            </div>
                            `
                        }
                    </div>
                    <div style="display: flex; justify-content: center; margin-top: 20px;">
                        <button class="btn" onclick="closeMissingLogosModal()" style="background: #666;">Zavřít</button>
                    </div>
                </div>
            </div>

            <!-- Modal: Jiná sezóna -->
            <div class="modal-overlay" id="otherSeasonModal" onclick="closeOtherSeasonModal()">
                <div class="modal-content modal-detail" onclick="event.stopPropagation()">
                    <h3 style="color: #ffaa00;">📅 Loga z jiných sezón (${Object.keys(logoToTeamsOtherSeasons).length})</h3>
                    <div class="detail-content">
                        ${Object.keys(logoToTeamsOtherSeasons).length === 0 ?
                            '<div class="empty-state">Žádná loga z jiných sezón</div>' :
                            Object.entries(logoToTeamsOtherSeasons).map(([logo, teams]) => `
                                <div class="logo-team-group">
                                    <div class="logo-header">
                                        <img src="/logoteamu/${logo}" alt="${logo}">
                                        <span class="logo-name">${logo}</span>
                                        <span style="color: #888; font-size: 0.85em;">(${teams.length} týmů)</span>
                                    </div>
                                    <div class="team-list">
                                        ${teams.map(t => `
                                            <div class="team-item">
                                                <span class="team-name">${t.name}</span>
                                                <span class="team-liga">${t.liga || '-'}</span>
                                                <span style="color: #ffaa00; font-size: 0.75em; margin-left: 8px;">${t.season}</span>
                                            </div>
                                        `).join('')}
                                    </div>
                                </div>
                            `).join('')
                        }
                    </div>
                    <div style="display: flex; justify-content: center; margin-top: 20px;">
                        <button class="btn" onclick="closeOtherSeasonModal()" style="background: #666;">Zavřít</button>
                    </div>
                </div>
            </div>
        </main>

        <script>
            let selectedFiles = new Set();
            let filesToUpload = [];

            // Drag and drop
            const dropZone = document.getElementById('dropZone');
            
            ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
                dropZone.addEventListener(eventName, preventDefaults, false);
            });
            
            function preventDefaults(e) {
                e.preventDefault();
                e.stopPropagation();
            }
            
            ['dragenter', 'dragover'].forEach(eventName => {
                dropZone.addEventListener(eventName, () => dropZone.classList.add('dragover'), false);
            });
            
            ['dragleave', 'drop'].forEach(eventName => {
                dropZone.addEventListener(eventName, () => dropZone.classList.remove('dragover'), false);
            });
            
            dropZone.addEventListener('drop', (e) => handleFiles(e.dataTransfer.files), false);

            async function handleFiles(files) {
                filesToUpload = Array.from(files).filter(f => f.type.startsWith('image/'));
                if (filesToUpload.length === 0) return;

                const preview = document.getElementById('uploadPreview');
                const warning = document.getElementById('duplicateWarning');
                const uploadBtn = document.getElementById('uploadBtn');
                preview.innerHTML = '';
                warning.innerHTML = '';
                warning.classList.remove('visible');

                // Kontrola duplicit na serveru
for (const file of filesToUpload) {
                    const reader = new FileReader();
                    reader.onload = (e) => {
                        const div = document.createElement('div');
                        div.className = 'preview-item';
                        div.innerHTML = \`
                            <img src="\${e.target.result}" alt="">
                            <div class="filename">\${file.name}</div>
                        \`;
                        preview.appendChild(div);
                    };
                    reader.readAsDataURL(file);
                }

                uploadBtn.style.display = 'inline-block';
                
                // Kontrola duplicit přes API
                try {
                    const formData = new FormData();
                    filesToUpload.forEach(f => formData.append('files', f));
                    
                    const response = await fetch('/admin/images/check-duplicates', {
                        method: 'POST',
                        body: formData
                    });
                    
                    if (response.ok) {
                        const result = await response.json();
                        if (result.conflicts && result.conflicts.length > 0) {
                            warning.innerHTML = \`⚠️ Nalezeny potenciální duplicity: \${result.conflicts.length} souborů (\${result.conflicts.map(c => c.conflicts.map(cc => cc.type).join(', ')).flat().filter((v,i,a) => a.indexOf(v)===i).join(', ')})\`;
                            warning.classList.add('visible');
                            
                            // Označení duplicit v preview
                            result.conflicts.forEach((conflict, idx) => {
                                if (conflict.conflicts.length > 0) {
                                    const badge = document.createElement('div');
                                    badge.className = conflict.conflicts.some(c => c.type === 'exact') ? 'duplicate-badge' : 'similar-badge';
                                    badge.textContent = conflict.conflicts.some(c => c.type === 'exact') ? 'Duplicitní' : 'Podobný';
                                    preview.children[idx]?.appendChild(badge);
                                }
                            });
                        }
                    }
                } catch (err) {
                    console.error('Chyba při kontrole duplicit:', err);
                }
            }

            async function uploadFiles() {
                if (filesToUpload.length === 0) return;
                
                const uploadBtn = document.getElementById('uploadBtn');
                uploadBtn.disabled = true;
                uploadBtn.textContent = '⏳ Nahrávám...';

                try {
                    const formData = new FormData();
                    filesToUpload.forEach(f => formData.append('images', f));
                    formData.append('_csrf', '${req.session.csrfToken || ''}');

                    const response = await fetch('/admin/images/batch-upload', {
                        method: 'POST',
                        body: formData
                    });

                    if (response.ok) {
                        const result = await response.json();
                        alert(\`✅ Nahráno \${result.uploaded} souborů\${result.skipped > 0 ? ', přeskočeno ' + result.skipped + ' duplicit' : ''}\`);
                        window.location.reload();
                    } else {
                        alert('❌ Chyba při nahrávání');
                    }
                } catch (err) {
                    alert('❌ Chyba: ' + err.message);
                } finally {
                    uploadBtn.disabled = false;
                    uploadBtn.textContent = '🚀 Nahrát vybrané soubory';
                }
            }

            function toggleSelection(filename) {
                if (selectedFiles.has(filename)) {
                    selectedFiles.delete(filename);
                } else {
                    selectedFiles.add(filename);
                }
                updateBulkActions();
            }

            function updateBulkActions() {
                const bulkActions = document.getElementById('bulkActions');
                const count = document.getElementById('selectedCount');
                
                count.textContent = selectedFiles.size + ' vybráno';
                
                if (selectedFiles.size > 0) {
                    bulkActions.classList.add('visible');
                } else {
                    bulkActions.classList.remove('visible');
                }

                // Update visual selection
                document.querySelectorAll('.gallery-item').forEach(item => {
                    if (selectedFiles.has(item.dataset.filename)) {
                        item.classList.add('selected');
                    } else {
                        item.classList.remove('selected');
                    }
                });
            }

            function clearSelection() {
                selectedFiles.clear();
                document.querySelectorAll('.gallery-item .checkbox').forEach(cb => cb.checked = false);
                updateBulkActions();
            }

            async function deleteSelected() {
                if (selectedFiles.size === 0) return;
                
                if (!confirm(\`Opravdu smazat \${selectedFiles.size} vybraných obrázků?\`)) return;
                
                let deleted = 0;
                for (const filename of selectedFiles) {
                    try {
                        const response = await fetch(\`/admin/images/delete/\${filename}\`);
                        if (response.ok || response.redirected) deleted++;
                    } catch (err) {
                        console.error('Chyba při mazání:', filename);
                    }
                }
                
                alert(\`Smazáno \${deleted} obrázků\`);
                window.location.reload();
            }

            function filterImages(type) {
                document.querySelectorAll('.filter-tab').forEach(tab => tab.classList.remove('active'));
                event.target.classList.add('active');

                const items = document.querySelectorAll('.gallery-item');
                items.forEach(item => {
                    const status = item.dataset.status;
                    const isActive = status === 'active';
                    const isOtherSeason = status === 'other-season';
                    const isUnused = status === 'unused';
                    const isDuplicate = item.dataset.duplicate === 'true';
                    
                    switch(type) {
                        case 'active':
                            item.style.display = isActive ? '' : 'none';
                            break;
                        case 'other-season':
                            item.style.display = isOtherSeason ? '' : 'none';
                            break;
                        case 'unused':
                            item.style.display = isUnused ? '' : 'none';
                            break;
                        case 'duplicates':
                            item.style.display = isDuplicate ? '' : 'none';
                            break;
                        default:
                            item.style.display = '';
                    }
                });
            }

            function openModal(src) {
                document.getElementById('modalImage').src = src;
                document.getElementById('modalDelete').href = src.replace('/logoteamu/', '/admin/images/delete/');
                document.getElementById('modal').classList.add('visible');
            }

            function closeModal() {
                document.getElementById('modal').classList.remove('visible');
            }

            // Funkce pro modál "Používaná loga"
            function openUsedLogosModal() {
                document.getElementById('usedLogosModal').classList.add('visible');
            }

            function closeUsedLogosModal() {
                document.getElementById('usedLogosModal').classList.remove('visible');
            }

            // Funkce pro modál "Chybějící loga"
            function openMissingLogosModal() {
                document.getElementById('missingLogosModal').classList.add('visible');
            }

            function closeMissingLogosModal() {
                document.getElementById('missingLogosModal').classList.remove('visible');
            }

            // Funkce pro modál "Jiná sezóna"
            function openOtherSeasonModal() {
                document.getElementById('otherSeasonModal').classList.add('visible');
            }

            function closeOtherSeasonModal() {
                document.getElementById('otherSeasonModal').classList.remove('visible');
            }

            // Keyboard shortcuts
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') {
                    closeModal();
                    closeUsedLogosModal();
                    closeMissingLogosModal();
                    closeOtherSeasonModal();
                }
            });
        </script>
    </body>
    </html>`;
    res.send(html);
});

// Endpoint pro kontrolu duplicit před uploadem
router.post('/images/check-duplicates', requireAdmin, upload.any(), async (req, res) => {
    try {
        const imagesDir = path.join(__dirname, '..', 'data', 'images');
        const existingImages = await scanImageHashes(imagesDir);
        
        const conflicts = [];
        
        for (const file of req.files || []) {
            const result = await checkNewFileDuplicate(file.path, existingImages, {
                similarThreshold: 0,  // POUZE IDENTICKÉ SOUBORY, žádná vizuální podobnost
                checkFilename: true
            });
            conflicts.push({
                filename: file.originalname,
                conflicts: result.conflicts
            });
            // Vyčistíme temp file
            try { fs.unlinkSync(file.path); } catch (e) {} // Ignorujeme chyby při mazání temp souboru
        }
        
        res.json({ conflicts });
    } catch (err) {
        console.error('Chyba při kontrole duplicit:', err);
        res.status(500).json({ error: 'Chyba při kontrole duplicit' });
    }
});

// Endpoint pro batch upload
router.post('/images/batch-upload', requireAdmin, upload.any(), async (req, res) => {
    try {
        const imagesDir = path.join(__dirname, '..', 'data', 'images');
        const existingImages = await scanImageHashes(imagesDir);
        
        let uploaded = 0;
        let skipped = 0;
        const uploadedFiles = [];
        
        for (const file of req.files || []) {
            // Kontrola duplicit - pouze identické soubory, žádná vizuální podobnost
            const check = await checkNewFileDuplicate(file.path, existingImages, {
                similarThreshold: 0,
                checkFilename: true
            });
            
            if (check.isDuplicate && check.conflicts.some(c => c.type === 'exact' || c.type === 'filename')) {
                // Přeskočíme identické duplicity a konflikty názvů
                skipped++;
                try { fs.unlinkSync(file.path); } catch (e) {} // Ignorujeme chyby při mazání temp souboru
                continue;
            }
            
            // Soubor je unikátní, ponecháme ho
            uploaded++;
            uploadedFiles.push(file.filename);
            
            // Přidáme hash do existujících pro další kontrolu
            existingImages.push({
                filename: file.filename,
                fileHash: check.fileHash,
                perceptualHash: check.perceptualHash
            });
        }
        
        // Synchronizace hashi do MongoDB
        try {
            const { connectToDatabase } = require('../config/database');
            const db = await connectToDatabase();
            await syncImageHashesToDatabase(db, imagesDir);
        } catch (err) {
            console.error('Chyba při synchronizaci hashi:', err);
        }
        
        await logAdminAction(req.session.user, "BATCH_UPLOAD", `Nahráno ${uploaded} obrázků (přeskočeno ${skipped} duplicit)`);
        
        res.json({ success: true, uploaded, skipped, files: uploadedFiles });
    } catch (err) {
        console.error('Chyba při batch uploadu:', err);
        res.status(500).json({ error: 'Chyba při nahrávání souborů' });
    }
});
router.get('/images/reset-hashes', requireAdmin, async (req, res) => {
    try {
        path.join(__dirname, '..', 'data', 'images');
        const { connectToDatabase } = require('../config/database');
        const db = await connectToDatabase();
        
        // Smažeme kolekci hashů
        await db.collection('image_hashes').deleteMany({});
        console.log('[Reset Hashes] Kolekce image_hashes smazána');
        
        // Přesměrujeme zpět do galerie
        res.redirect('/admin/images/manage');
    } catch (err) {
        console.error('Chyba při resetu hashů:', err);
        res.status(500).send('Chyba při resetu hashů: ' + escapeHtml(err.message));
    }
});

router.get('/images/sync', requireAdmin, async (req, res) => {
    try {
        const { Octokit } = require("@octokit/rest");
        const teams = await Teams.findAll();
        const imagesDir = path.join(__dirname, '..', 'data', 'images');
        
        // Získání všech potřebných log
        const neededLogos = new Set(teams.map(t => t.logo).filter(Boolean));
        
        // Kontrola lokálních souborů
        const localFiles = fs.existsSync(imagesDir) ? 
            fs.readdirSync(imagesDir).filter(f => f.match(/\.(jpg|jpeg|png|gif|webp)$/i)) : [];
        
        const missingLogos = [...neededLogos].filter(logo => !localFiles.includes(logo));
        
        if (missingLogos.length === 0) {
            res.send(`
                <head><title>Sync - Hotovo</title><link rel="stylesheet" href="/css/styles.css"></head>
                <body class="usersite"><div style="padding: 40px; text-align: center;">
                    <h2 style="color: #00ff00;">✅ Všechny obrázky jsou synchronizované</h2>
                    <p>Žádné chybějící soubory nenalezeny.</p>
                    <a href="/admin/images/manage" style="color: #00d4ff;">← Zpět do galerie</a>
                </div></body>
            `);
            return;
        }
        
        // Cílené stažení chybějících obrázků
        console.log(`🔄 Sync: Stahuji ${missingLogos.length} chybějících obrázků z GitHubu...`);
        
        const octokit = new Octokit({
            auth: process.env.GITHUB_TOKEN,
        });
        
        const REPO_OWNER = 'Medical-Issues';
        const REPO_NAME = 'TELHTipovackaZaloha';
        const BRANCH = 'main';
        
        // Vytvoř images složku pokud neexistuje
        if (!fs.existsSync(imagesDir)) {
            fs.mkdirSync(imagesDir, { recursive: true });
            console.log('📁 Vytvořena složka: images');
        }
        
        let downloadedCount = 0;
        
        for (const logo of missingLogos) {
            try {
                console.log(`🖼️ Stahuji obrázek: ${logo}`);
                
                const { data: fileContent } = await octokit.repos.getContent({
                    owner: REPO_OWNER,
                    repo: REPO_NAME,
                    path: `data/images/${logo}`,
                    ref: BRANCH
                });
                
                const content = Buffer.from(fileContent.content, 'base64');
                const localPath = path.join(imagesDir, logo);
                
                fs.writeFileSync(localPath, content);
                console.log(`✅ Uložen obrázek: ${localPath}`);
                downloadedCount++;
                
            } catch (error) {
                console.error(`❌ Chyba při stahování ${logo}:`, error.message);
            }
        }
        
        res.send(`
            <head><title>Sync - Dokončeno</title><link rel="stylesheet" href="/css/styles.css"></head>
            <body class="usersite"><div style="padding: 40px; text-align: center;">
                <h2 style="color: #00ff00;">🎉 Synchronizace dokončena</h2>
                <p>Úspěšně staženo ${downloadedCount} z ${missingLogos.length} chybějících obrázků.</p>
                <p style="color: #888;">Počkám 3 vteřiny na refresh...</p>
                <script>setTimeout(() => window.location.href='/admin/images/manage', 3000);</script>
                <a href="/admin/images/manage" style="color: #00d4ff;">← Zpět do galerie</a>
            </div></body>
        `);
        
    } catch (err) {
        console.error('Chyba při sync:', err);
        res.status(500).send('Chyba synchronizace: ' + escapeHtml(err.message));
    }
});

router.get('/images/diagnose', requireAdmin, async (req, res) => {
    try {
        const teams = await Teams.findAll();
        const imagesDir = path.join(__dirname, '..', 'data', 'images');
        const files = fs.existsSync(imagesDir) ? fs.readdirSync(imagesDir).filter(f => f.match(/\.(jpg|jpeg|png|gif|webp)$/i)) : [];
        
        // Analýza stavu
        const allLogos = new Set(teams.map(t => t.logo).filter(Boolean));
        const existingLogos = new Set(files);
        const missingLogos = [...allLogos].filter(logo => !existingLogos.has(logo));
        const unusedFiles = files.filter(file => !allLogos.has(file));
        
        // Rozdělení podle sezón
        const seasonStats = {};
        teams.forEach(t => {
            if (!seasonStats[t.season]) seasonStats[t.season] = { teams: 0, logos: new Set(), missing: [] };
            seasonStats[t.season].teams++;
            if (t.logo) {
                if (existingLogos.has(t.logo)) {
                    seasonStats[t.season].logos.add(t.logo);
                } else {
                    seasonStats[t.season].missing.push({ name: t.name, logo: t.logo });
                }
            }
        });
        
        let html = `
        <!DOCTYPE html>
        <html lang="cs">
        <head>
            <meta charset="UTF-8">
            <title>Diagnostika obrázků</title>
            <link rel="stylesheet" href="/css/styles.css">
            <style>
                .diagnostic-container { padding: 20px; max-width: 1200px; margin: 0 auto; }
                .diagnostic-section { background: #1a1a2e; padding: 20px; margin: 20px 0;  border: 1px solid #333; }
                .diagnostic-section h3 { margin-top: 0; color: #00d4ff; }
                .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 15px; margin: 15px 0; }
                .stat-item { background: #252540; padding: 15px;  text-align: center; }
                .stat-number { font-size: 2em; font-weight: bold; color: #00d4ff; }
                .stat-label { color: #888; margin-top: 5px; }
                .problem { color: #ff4444; }
                .warning { color: #ffaa00; }
                .success { color: #00ff00; }
                .file-list { max-height: 300px; overflow-y: auto; background: #0a0a0a; padding: 10px;  font-family: monospace; font-size: 0.85em; }
                .file-item { padding: 4px 8px; margin: 2px 0; background: #1a1a2e;  }
                .file-item.missing { background: rgba(255, 68, 68, 0.2); border-left: 3px solid #ff4444; }
                .file-item.unused { background: rgba(255, 170, 0, 0.2); border-left: 3px solid #ffaa00; }
                .season-section { margin: 10px 0; padding: 15px; background: #0a0a0a;  }
            </style>
        </head>
        <body class="usersite">
            <div class="diagnostic-container">
                <h1>🔍 Diagnostika stavu obrázků</h1>
                <p><a href="/admin/images/manage" style="color: orangered;">← Zpět do galerie</a></p>
                
                <div class="diagnostic-section">
                    <h3>📊 Celkový přehled</h3>
                    <div class="stat-grid">
                        <div class="stat-item">
                            <div class="stat-number">${teams.length}</div>
                            <div class="stat-label">Týmů celkem</div>
                        </div>
                        <div class="stat-item">
                            <div class="stat-number">${files.length}</div>
                            <div class="stat-label">Souborů v /data/images</div>
                        </div>
                        <div class="stat-item">
                            <div class="stat-number ${missingLogos.length > 0 ? 'problem' : 'success'}">${missingLogos.length}</div>
                            <div class="stat-label">Chybějících log</div>
                        </div>
                        <div class="stat-item">
                            <div class="stat-number ${unusedFiles.length > 0 ? 'warning' : 'success'}">${unusedFiles.length}</div>
                            <div class="stat-label">Nepoužitých souborů</div>
                        </div>
                    </div>
                </div>
                
                ${missingLogos.length > 0 ? `
                <div class="diagnostic-section">
                    <h3 class="problem">⚠️ Chybějící loga (${missingLogos.length})</h3>
                    <p class="problem">Tyto soubory jsou přiřazeny týmům, ale neexistují na disku:</p>
                    <div class="file-list">
                        ${missingLogos.map(logo => {
                            const team = teams.find(t => t.logo === logo);
                            return `<div class="file-item missing">
                                ${logo} → ${team ? `${team.name} (${team.season})` : 'Neznámý tým'}
                            </div>`;
                        }).join('')}
                    </div>
                </div>
                ` : ''}
                
                ${unusedFiles.length > 0 ? `
                <div class="diagnostic-section">
                    <h3 class="warning">📦 Nepoužité soubory (${unusedFiles.length})</h3>
                    <p class="warning">Tyto soubory existují, ale žádný tým je nepoužívá:</p>
                    <div class="file-list">
                        ${unusedFiles.map(file => `<div class="file-item unused">${file}</div>`).join('')}
                    </div>
                </div>
                ` : ''}
                
                <div class="diagnostic-section">
                    <h3>📅 Rozdělení podle sezón</h3>
                    ${Object.entries(seasonStats).map(([season, stats]) => `
                        <div class="season-section">
                            <h4>Sezóna ${season} (${stats.teams} týmů, ${stats.logos.size} log, ${stats.missing.length} chybí)</h4>
                            ${stats.missing.length > 0 ? `
                                <div class="file-list">
                                    ${stats.missing.map(t => `<div class="file-item missing">${t.name} → ${t.logo}</div>`).join('')}
                                </div>
                            ` : '<p style="color: #00ff00;">✅ Všechna loga existují</p>'}
                        </div>
                    `).join('')}
                </div>
                
                <div class="diagnostic-section">
                    <h3>💡 Doporučení</h3>
                    <ul style="color: #fff; line-height: 1.6;">
                        ${missingLogos.length > 0 ? `<li class="problem">Doplňte ${missingLogos.length} chybějících log nebo odstraňte přiřazení</li>` : ''}
                        ${unusedFiles.length > 0 ? `<li class="warning">Zvažte smazání ${unusedFiles.length} nepoužitých souborů</li>` : ''}
                        ${missingLogos.length === 0 && unusedFiles.length === 0 ? '<li class="success">✅ Vše je v pořádku!</li>' : ''}
                        <li>Pro synchronizaci z produkce zkopírujte chybějící soubory do /data/images</li>
                        <li>Pro vyčištění použijte <a href="/admin/images/manage" style="color: #00d4ff;">správce obrázků</a></li>
                    </ul>
                </div>
            </div>
        </body>
        </html>`;
        
        res.send(html);
    } catch (err) {
        console.error('Chyba v diagnostice:', err);
        res.status(500).send('Chyba diagnostiky: ' + escapeHtml(err.message));
    }
});

router.get('/images/delete/:filename', requireAdmin, async (req, res) => {
    const filename = req.params.filename;
    if (!getLeagueBrandingImageFilename(filename) || path.basename(filename) !== filename) {
        return res.status(400).send('Neplatný název obrázku.');
    }

    try {
        const [teamsUsingImage, brandingsUsingImage] = await Promise.all([
            Teams.findMany({ logo: filename }),
            LeagueBrandings.findMany({ logo: filename })
        ]);
        if (teamsUsingImage.length || brandingsUsingImage.length) {
            return res.status(409).send('Obrázek nelze smazat, protože ho používá tým nebo vzhled ligy.');
        }
    } catch (error) {
        console.error('Chyba při kontrole používání obrázku:', error);
        return res.status(500).send('Používání obrázku se nepodařilo ověřit.');
    }

    const filePath = path.join(__dirname, '..', 'data', 'images', filename);

    // 1. Lokální smazání ze serveru
    try {
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
            console.log(`🗑️ Lokální soubor ${filename} byl smazán.`);
        }
    } catch (err) {
        console.error("Chyba při lokálním mazání souboru:", err);
    }

    // 2. Permanentní smazání z GitHub zálohy (aby se po restartu nevrátil)
    try {
        const { Octokit } = require("@octokit/rest");
        const octokit = new Octokit({ auth: process.env.GITHUB_TOKEN });

        // Nastavení tvého repozitáře (stejné jako v githubBackup.js)
        const REPO_OWNER = 'Medical-Issues';
        const REPO_NAME = 'TELHTipovackaZaloha';
        const BRANCH = 'main';
        const remotePath = `data/images/${filename}`;

        // GitHub vyžaduje pro smazání souboru jeho unikátní "sha" kód
        const { data } = await octokit.repos.getContent({
            owner: REPO_OWNER,
            repo: REPO_NAME,
            path: remotePath,
            ref: BRANCH
        });

        // Odeslání požadavku na smazání
        await octokit.repos.deleteFile({
            owner: REPO_OWNER,
            repo: REPO_NAME,
            path: remotePath,
            message: `🗑️ Auto-delete: Permanentně odstraněn obrázek ${filename}`,
            sha: data.sha,
            branch: BRANCH
        });

        console.log(`✅ Soubor ${filename} byl permanentně smazán i z GitHubu.`);
    } catch (err) {
        // Pokud vrátí 404, znamená to, že na GitHubu už soubor nebyl (což je v pořádku)
        if (err.status !== 404) {
            console.error(`⚠️ Chyba při mazání ${filename} z GitHubu:`, err.message);
        }
    }
    await logAdminAction(req.session.user, "SMAZÁNÍ_OBRÁZKU", `Permanentně smazán obrázek z webu i zálohy: ${filename}`);
    
    // 3. Záznam do MongoDB o smazaném obrázku (aby se nepři restore znovu nestáhl)
    try {
        const { connectToDatabase } = require('../config/database');
        const db = await connectToDatabase();
        const deletedImagesCollection = db.collection('deleted_images');
        await deletedImagesCollection.insertOne({
            filename: filename,
            deletedAt: new Date(),
            deletedBy: req.session.user
        });
        console.log(`📝 Záznam o smazaném obrázku ${filename} uložen do MongoDB`);
    } catch (err) {
        console.error(`⚠️ Chyba při záznamu smazaného obrázku:`, err.message);
    }

    // 4. Smazání hash z image_hashes kolekce
    try {
        const { connectToDatabase } = require('../config/database');
        const db = await connectToDatabase();
        await db.collection('image_hashes').deleteOne({ filename: filename });
    } catch (err) {
        console.error(`⚠️ Chyba při mazání hashe:`, err.message);
    }
    
    res.redirect('/admin/images/manage');
});

// Endpoint pro modal výběru obrázku (použitelný z formulářů)
router.get('/images/selector', requireAdmin, async (req, res) => {
    const availableImages = getAvailableImages();
    const callbackField = escapeHtml(req.query.callback || 'selectedLogo');
    const previewId = escapeHtml(req.query.preview || 'logoPreview');
    
    let html = `
    <!DOCTYPE html>
    <html lang="cs">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Výběr obrázku</title>
        <style>
            * { box-sizing: border-box; margin: 0; padding: 0; }
            body { 
                font-family: Arial, sans-serif; 
                background: #0d1117; 
                color: #fff;
                padding: 20px;
            }
            h2 { margin-bottom: 15px; color: #00d4ff; }
            .gallery { 
                display: grid; 
                grid-template-columns: repeat(auto-fill, minmax(100px, 1fr)); 
                gap: 12px; 
                max-height: 70vh;
                overflow-y: auto;
                padding: 10px;
            }
            .gallery-item { 
                position: relative; 
                cursor: pointer; 
                border: 3px solid transparent; 
                 
                overflow: hidden;
                transition: all 0.2s;
                background: #1a1a2e;
            }
            .gallery-item:hover { 
                border-color: #00d4ff; 
                transform: scale(1.05);
                box-shadow: 0 4px 15px rgba(0,212,255,0.3);
            }
            .gallery-item.selected { 
                border-color: #00ff00; 
                box-shadow: 0 0 15px rgba(0,255,0,0.4);
            }
            .gallery-item img { 
                width: 100%; 
                height: 80px; 
                object-fit: cover;
                display: block;
            }
            .gallery-item .info {
                padding: 5px;
                font-size: 0.7em;
                color: #888;
                text-align: center;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }
            .actions { 
                display: flex; 
                gap: 10px; 
                margin-top: 20px;
                justify-content: flex-end;
            }
            .btn { 
                padding: 10px 20px; 
                border: none; 
                 
                cursor: pointer;
                font-weight: bold;
            }
            .btn-primary { background: #00d4ff; color: #000; }
            .btn-secondary { background: #666; color: #fff; }
            .btn:hover { opacity: 0.9; }
            .search-box {
                width: 100%;
                padding: 10px;
                margin-bottom: 15px;
                background: #1a1a2e;
                border: 1px solid #444;
                                color: #fff;
            }
            .empty-state {
                text-align: center;
                padding: 40px;
                color: #888;
            }
            .stats {
                margin-bottom: 10px;
                color: #888;
                font-size: 0.9em;
            }
        </style>
    </head>
    <body>
        <h2>🖼️ Vyberte obrázek</h2>
        <div class="stats">Celkem dostupných: ${availableImages.length} obrázků</div>
        <input type="text" class="search-box" id="searchBox" placeholder="🔍 Hledat obrázek..." onkeyup="filterImages()">
        
        ${availableImages.length === 0 ? 
            `<div class="empty-state">
                <p>Žádné obrázky nejsou k dispozici.</p>
                <p style="font-size: 0.85em; margin-top: 10px;">Nejprve nahrajte obrázky do galerie.</p>
            </div>` :
            `<div class="gallery" id="gallery">
                ${availableImages.map(img => `
                    <div class="gallery-item" data-filename="${img.filename}" data-path="${img.path}" onclick="selectImage('${img.filename}', '${img.path}')">
                        <img src="${img.path}" alt="${img.filename}">
                        <div class="info">${img.filename}<br>${img.size} KB</div>
                    </div>
                `).join('')}
            </div>`
        }
        
        <div class="actions">
            <button class="btn btn-secondary" onclick="closeSelector()">Zrušit</button>
            <button class="btn btn-primary" onclick="confirmSelection()" id="confirmBtn" style="display: none;">Vybrat</button>
        </div>
        
        <script>
            let selectedFilename = null;
            let selectedPath = null;
            const callbackField = '${callbackField}';
            const previewId = '${previewId}';
            
            function selectImage(filename, path) {
                document.querySelectorAll('.gallery-item').forEach(item => item.classList.remove('selected'));
                document.querySelector('[data-filename="' + filename + '"]').classList.add('selected');
                selectedFilename = filename;
                selectedPath = path;
                document.getElementById('confirmBtn').style.display = 'block';
            }
            
            function confirmSelection() {
                if (!selectedFilename) return;
                
                // Odeslat zprávu rodičovskému oknu
                if (window.opener && !window.opener.closed) {
                    window.opener.postMessage({
                        type: 'imageSelected',
                        filename: selectedFilename,
                        path: selectedPath,
                        callbackField: callbackField,
                        previewId: previewId
                    }, '*');
                }
                
                // Zavřít okno
                window.close();
            }
            
            function closeSelector() {
                window.close();
            }
            
            function filterImages() {
                const search = document.getElementById('searchBox').value.toLowerCase();
                document.querySelectorAll('.gallery-item').forEach(item => {
                    const filename = item.dataset.filename.toLowerCase();
                    item.style.display = filename.includes(search) ? '' : 'none';
                });
            }
            
            // Dvojklik pro rychlý výběr
            document.querySelectorAll('.gallery-item').forEach(item => {
                item.addEventListener('dblclick', () => {
                    selectImage(item.dataset.filename, item.dataset.path);
                    confirmSelection();
                });
            });
            
            // ESC pro zavření
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') closeSelector();
            });
        </script>
    </body>
    </html>`;
    res.send(html);
});

router.get('/transfers/manage', requireAdmin, async (req, res) => {
    try {
        const teams = await Teams.findAll();
        const chosenSeason = await ChosenSeason.findAll();
        // Použít admin sezónu pro prohlížení pokud je nastavena
        const selectedSeason = req.session.adminSeason || chosenSeason;
        const allowedLeagues = await AllowedLeagues.findAll();
        const leaguesForSeason = allowedLeagues[selectedSeason] || [];
        await TransferLeagues.findAll();
        const selectedLiga = escapeHtml(req.query.liga || leaguesForSeason[0]);
        
        // Načtení nastavení výchozího zobrazení
    const settingsData = await Settings.findAll();
    const defaultView = settingsData.defaultView || 'transfers'; // 'transfers' nebo 'roster'
        let [transfersData] = await Promise.all([Transfers.findAll()]);
    if (!transfersData || Object.keys(transfersData).length === 0) transfersData = {};

    const currentTransfers = transfersData[selectedSeason]?.[selectedLiga] || {};
    // Filter teams by selectedSeason - admin should only see teams from current season
    const teamsFromCurrentSeason = teams.filter(t => t.season === selectedSeason);
    const teamsInLiga = teamsFromCurrentSeason.filter(t => t.liga === selectedLiga && t.active);

    // Check if league is multigroup
        const [leagues] = await Promise.all([Leagues.findAll()]);
        const leaguesForSeasonData = leagues[selectedSeason]?.leagues || [];
    const leagueObj = leaguesForSeasonData.find(l => l.name === selectedLiga);
    const isMultigroup = leagueObj?.isMultigroup || false;
    const groupCount = leagueObj?.groupCount || 1;

    // Get selected group from query
    const selectedGroup = req.query.group ? parseInt(req.query.group) : null;

    let html = `
    <!DOCTYPE html>
    <html lang="cs">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <title>Admin - Přestupy</title>
        <link rel="stylesheet" href="/css/styles.css">
        <link rel="icon" href="/images/logo.png">
    </head>
    <body class="usersite">
        <main class="admin_site">
            <h1>Správa přestupů: ${selectedLiga} (${selectedSeason})</h1>
            
            <div class="legend-box">
                <h3 style="margin: 0; color: white;">🎨 Jak formátovat jména (Legenda)</h3>
                <p style="margin: 5px 0 0 0; color: gray; font-size: 0.9em;">Za jméno hráče připiš tyto značky a po uložení se na webu obarví:</p>
                
                <div class="legend-grid">
                    <div class="legend-item">
                        <span class="code-tag">(!)</span> = <span style="color: gold; font-weight: bold;">🔥 Bomba / Hotovo</span>
                    </div>
                    <div class="legend-item">
                        <span class="code-tag">(X)</span> = <span style="color: #ff6666; text-decoration: line-through;">❌ Padlo / Odchod</span>
                    </div>
                    <div class="legend-item">
                        <span class="code-tag">(?)</span> = <span style="color: #00d4ff; font-style: italic;">❓ Spekulace</span>
                    </div>
                    <div class="legend-item">
                        <span class="code-tag">(K)</span> = <span style="color: orange; font-weight: bold;">📄 Konec smlouvy</span>
                    </div>
                    <div class="legend-item">
                        <span class="code-tag">(loan)</span> = <span style="color: #9b59b6; font-weight: bold;">🔄 Hostování</span>
                    </div>
                    <div class="legend-item">
                        <span class="code-tag">(-)</span> = <span style="color: #888; text-decoration: line-through; opacity: 0.5; font-style: italic;">🚫 Zrušeno</span>
                    </div>
                     <div class="legend-item">
                        <span class="code-tag">#00ff00</span> = <span style="color: #00ff00;">Vlastní HEX barva</span>
                    </div>
                </div>
            </div>

            <form method="GET" style="margin-bottom: 20px;">
                Změnit ligu:
                <select id="league-select" name="liga" onchange="this.form.submit()" style="padding: 5px;">
                    ${leaguesForSeason.map(l => `<option value="${l}" ${l === selectedLiga ? 'selected' : ''}>${l}</option>`).join('')}
                </select>
                ${isMultigroup ? `
                Skupina:
                <select id="group-select" name="group" onchange="this.form.submit()" style="padding: 5px;">
                    <option value="">Všechny skupiny</option>
                    ${[...Array(groupCount).keys()].map(i => `<option value="${i+1}" ${selectedGroup === i+1 ? 'selected' : ''}>Skupina ${String.fromCharCode(65+i)}</option>`).join('')}
                </select>` : ''}
            </form>

            <div style="background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%); border: 2px solid #00d4ff; padding: 20px; margin-bottom: 20px;">
                <h3 style="margin: 0 0 15px 0; color: #00d4ff;">⚙️ Nastavení zobrazení pro uživatele (${selectedLiga})</h3>
                <label style="display: flex; align-items: center; gap: 10px; color: white; cursor: pointer;">
                    <input type="radio" name="defaultView" value="transfers" ${defaultView && defaultView[selectedLiga] === 'transfers' ? 'checked' : ''} onchange="saveDefaultView(this.value, '${selectedLiga}')">
                    <span>Přestupy jako výchozí zobrazení</span>
                </label>
                <label style="display: flex; align-items: center; gap: 10px; color: white; cursor: pointer; margin-top: 10px;">
                    <input type="radio" name="defaultView" value="roster" ${defaultView && defaultView[selectedLiga] === 'roster' ? 'checked' : ''} onchange="saveDefaultView(this.value, '${selectedLiga}')">
                    <span>Soupiska jako výchozí zobrazení</span>
                </label>
            </div>

            <form method="POST" action="/admin/transfers/save?_csrf=${req.session.csrfToken || ''}" enctype="multipart/form-data">
                <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                <input type="hidden" name="liga" value="${selectedLiga}">
                <input type="hidden" name="season" value="${selectedSeason}">
                
                ${teamsInLiga.filter(t => !selectedGroup || t.group === selectedGroup).sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(team => {
        const tId = String(team.id);
        const data = currentTransfers[tId] || { specIn: [], specOut: [], confIn: [], confOut: [] };
        const logoUrl = team.logo ? `/logoteamu/${team.logo}` : '/images/logo.png';

        return `
                    <div class="team-block">
                        <div class="team-background-logo" style="background-image: url('${logoUrl}');"></div>
                        <div class="team-content">
                            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
                                <h2>${team.name} <span style="font-size:0.6em; color:gray; font-weight:normal;">(ID: ${team.id})</span></h2>
                                <a href="/admin/players/${team.id}" class="btn" style="padding: 5px 10px; font-size: 0.85em; text-decoration: none;">👥 Soupiska</a>
                            </div>
                            <div class="t-grid">
                                <div><span class="t-label">SPEKULACE IN <span style="color:cyan">(?)</span></span><textarea name="t[id_${team.id}][specIn]">${(data.specIn || []).join('\n')}</textarea></div>
                                <div><span class="t-label">SPEKULACE OUT <span style="color:cyan">(?)</span></span><textarea name="t[id_${team.id}][specOut]">${(data.specOut || []).join('\n')}</textarea></div>
                                <div><span class="t-label" style="color: lime;">PŘÍCHODY <span style="color:gold">(!)</span></span><textarea name="t[id_${team.id}][confIn]">${(data.confIn || []).join('\n')}</textarea></div>
                                <div><span class="t-label" style="color: red;">ODCHODY <span style="color:#ff6666">(X)</span></span><textarea name="t[id_${team.id}][confOut]">${(data.confOut || []).join('\n')}</textarea></div>
                            </div>
                        </div>
                    </div>`;
    }).join('')}

                <!-- NOTIFIKAČNÍ NASTAVENÍ -->
                <div style="background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%); border: 2px solid #00d4ff; padding: 20px; margin: 20px 0;">
                    <h3 style="margin: 0 0 15px 0; color: #00d4ff; display: flex; align-items: center; gap: 10px;">
                        🔔 Notifikační nastavení
                    </h3>
                    
                    <!-- Zapnout/vypnout notifikace -->
                    <label style="display: flex; align-items: center; gap: 10px; color: white; cursor: pointer; margin-bottom: 15px;">
                        <input type="checkbox" name="sendNotification" id="sendNotification" style="transform: scale(1.3);" checked>
                        <strong>Poslat push notifikaci o změnách</strong>
                    </label>
                    
                    <!-- Typ obrázku -->
                    <div style="margin-bottom: 15px;">
                        <label style="color: #aaa; display: block; margin-bottom: 8px;">Typ obrázku v notifikaci:</label>
                        <div style="display: flex; gap: 15px; flex-wrap: wrap;">
                            <label style="display: flex; align-items: center; gap: 8px; color: white; cursor: pointer;">
                                <input type="radio" name="imageType" value="auto" checked onchange="toggleImageSections()">
                                <span>🤖 Auto (z týmů)</span>
                            </label>
                            <label style="display: flex; align-items: center; gap: 8px; color: white; cursor: pointer;">
                                <input type="radio" name="imageType" value="generate" onchange="toggleImageSections()">
                                <span>🎨 Generovat obrázek</span>
                            </label>
                            <label style="display: flex; align-items: center; gap: 8px; color: white; cursor: pointer;">
                                <input type="radio" name="imageType" value="custom" onchange="toggleImageSections()">
                                <span>🖼️ Vlastní obrázek</span>
                            </label>
                            <label style="display: flex; align-items: center; gap: 8px; color: white; cursor: pointer;">
                                <input type="radio" name="imageType" value="none" onchange="toggleImageSections()">
                                <span>❌ Bez obrázku</span>
                            </label>
                        </div>
                    </div>
                    
                    <!-- Semi-auto generování obrázku (skryté默认) -->
                    <div id="generateImageSection" style="display: none; margin-bottom: 15px; padding: 15px; background: rgba(0,0,0,0.3); border: 1px solid #00d4ff;">
                        <h4 style="color: #00d4ff; margin: 0 0 15px 0;">🎨 Nastavení obrázku</h4>
                        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 15px; margin-bottom: 15px;">
                            <div>
                                <label style="color: #aaa; display: block; margin-bottom: 5px;">Z týmu:</label>
                                <select name="genFromTeam" style="width: 100%; padding: 8px; background: #111; border: 1px solid #444; color: white;">
                                    <option value="">Vyber tým</option>
                                    ${teamsInLiga.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => `<option value="${t.id}">${t.name}</option>`).join('')}
                                </select>
                            </div>
                            <div>
                                <label style="color: #aaa; display: block; margin-bottom: 5px;">Do týmu:</label>
                                <select name="genToTeam" style="width: 100%; padding: 8px; background: #111; border: 1px solid #444; color: white;">
                                    <option value="">Vyber tým</option>
                                    ${teamsInLiga.sort((a, b) => a.name.localeCompare(b.name, 'cs', { sensitivity: 'base' })).map(t => `<option value="${t.id}">${t.name}</option>`).join('')}
                                </select>
                            </div>
                        </div>
                        <div style="margin-bottom: 15px;">
                            <label style="color: #aaa; display: block; margin-bottom: 5px;">Jméno hráče (nepovinné):</label>
                            <input type="text" name="genPlayerName" placeholder="např. Jan Novák" style="width: 100%; padding: 8px; background: #111; border: 1px solid #444; color: white;">
                        </div>
                        <div style="margin-bottom: 15px;">
                            <label style="color: #aaa; display: block; margin-bottom: 5px;">Fotka hráče (nepovinné):</label>
                            <input type="file" name="genPlayerPhoto" accept="image/*" id="genPlayerPhoto" style="color: white; width: 100%;">
                            <input type="hidden" name="selectedGenPlayerPhoto" id="selectedGenPlayerPhoto" value="">
                            <button type="button" class="btn" style="background: #444; color: white; padding: 5px 10px; font-size: 0.85em; margin-top: 8px; width: 100%;" onclick="openImageSelector('selectedGenPlayerPhoto', 'genPlayerPhotoPreview')">🖼️ Vybrat z galerie</button>
                            <img id="genPlayerPhotoPreview" src="" style="width: 60px; height: 60px; object-fit: contain; margin-top: 5px; display: none;" alt=""/>
                            <p style="color: #888; font-size: 0.85em; margin: 5px 0 0 0;">Max 2MB, zobrazí se mezi týmy</p>
                        </div>
                        <div style="display: flex; gap: 10px; align-items: center;">
                            <button type="button" onclick="previewTransferImage()" class="btn" style="background: #00d4ff; color: #000; border: none; padding: 10px 20px; cursor: pointer;">
                                👁️ Náhled obrázku
                            </button>
                            <span id="previewStatus" style="color: #888; font-size: 0.9em;"></span>
                        </div>
                        <!-- Náhled obrázku -->
                        <div id="imagePreview" style="display: none; margin-top: 15px; text-align: center;">
                            <img id="previewImg" src="" alt="Náhled" style="max-width: 100%; max-height: 300px; border: 2px solid #00d4ff;">
                            <input type="hidden" name="generatedImageUrl" id="generatedImageUrl">
                        </div>
                    </div>
                    
                    <!-- Upload vlastního obrázku (skrytý) -->
                    <div id="customImageUpload" style="display: none; margin-bottom: 15px; padding: 15px; background: rgba(0,0,0,0.3);">
                        <label style="color: #00d4ff; display: block; margin-bottom: 10px;">Nahrát obrázek hráče/týmu:</label>
                        <input type="file" name="customImage" accept="image/*" id="customImageFile" style="color: white; padding: 10px; background: #111; border: 1px solid #00d4ff; width: 100%; max-width: 400px;">
                        <input type="hidden" name="selectedCustomImage" id="selectedCustomImage" value="">
                        <button type="button" class="btn" style="background: #444; color: white; padding: 5px 10px; font-size: 0.85em; margin-top: 8px; width: 100%; max-width: 400px;" onclick="openImageSelector('selectedCustomImage', 'customImagePreview')">🖼️ Vybrat z galerie</button>
                        <img id="customImagePreview" src="" style="width: 100px; height: 100px; object-fit: contain; margin-top: 5px; display: none; border: 1px solid #00d4ff;" alt=""/>
                        <p style="color: #888; font-size: 0.85em; margin: 5px 0 0 0;">Doporučené rozměry: 800x400px, max 5MB</p>
                    </div>
                    
                    <!-- Vlastní zpráva -->
                    <div style="margin-bottom: 10px;">
                        <label style="color: #aaa; display: block; margin-bottom: 8px;">Vlastní text zprávy (volitelné):</label>
                        <input type="text" name="customMessage" placeholder="Např: Bomba! Nový hvězdný hráč v lize..." style="width: 100%; max-width: 500px; padding: 10px; background: #111; border: 1px solid #444; color: white;">
                    </div>
                </div>

                <script>
                    // Uložení výchozího zobrazení pro user.js
                    async function saveDefaultView(value, liga) {
                        try {
                            const res = await fetch('/admin/settings/default-view', {
                                method: 'POST',
                                headers: {
                                    'Content-Type': 'application/json',
                                    'X-CSRF-Token': '${req.session.csrfToken || ''}'
                                },
                                body: JSON.stringify({ defaultView: value, liga: liga })
                            });
                            const data = await res.json();
                            if (data.success) {
                                // Zobrazit potvrzení
                                const notification = document.createElement('div');
                                notification.style.cssText = 'position: fixed; top: 20px; right: 20px; background: #28a745; color: white; padding: 15px 20px; border-radius: 5px; z-index: 1000; box-shadow: 0 4px 12px rgba(0,0,0,0.3);';
                                notification.textContent = '✅ Nastavení uloženo';
                                document.body.appendChild(notification);
                                setTimeout(() => notification.remove(), 2000);
                            }
                        } catch (error) {
                            console.error('Chyba při ukládání nastavení:', error);
                        }
                    }

                    // Otevře popup pro výběr obrázku
                    function openImageSelector(hiddenInputId, previewId) {
                        const popup = window.open(
                            '/admin/images/selector?callback=' + hiddenInputId + '&preview=' + previewId,
                            'imageSelector',
                            'width=900,height=700,scrollbars=yes,resizable=yes,top=100,left=100'
                        );
                        
                        if (!popup || popup.closed || typeof popup.closed === 'undefined') {
                            alert('Popup byl zablokován. Povolte popup okna pro tento web.');
                        }
                    }
                    
                    // Posluchač pro zprávu z popup okna
                    window.addEventListener('message', function(event) {
                        if (event.data && event.data.type === 'imageSelected') {
                            const { filename, path, callbackField, previewId } = event.data;
                            
                            // Nastavit hidden input
                            const hiddenInput = document.getElementById(callbackField);
                            if (hiddenInput) {
                                hiddenInput.value = filename;
                            }
                            
                            // Zobrazit náhled
                            const preview = document.getElementById(previewId);
                            if (preview) {
                                preview.src = path;
                                preview.style.display = 'block';
                            }
                            
                            // Vyčistit file input (pokud je vybrán existující, nový soubor se nepoužije)
                            let fileInput;
                            if (callbackField === 'selectedGenPlayerPhoto') {
                                fileInput = document.querySelector('input[type="file"][name="genPlayerPhoto"]');
                            } else if (callbackField === 'selectedCustomImage') {
                                fileInput = document.querySelector('input[type="file"][name="customImage"]');
                            }
                            if (fileInput) {
                                fileInput.value = '';
                            }
                        }
                    });

                    function toggleImageSections() {
                        const imageType = document.querySelector('input[name="imageType"]:checked').value;
                        const customUpload = document.getElementById('customImageUpload');
                        const generateSection = document.getElementById('generateImageSection');
                        
                        customUpload.style.display = imageType === 'custom' ? 'block' : 'none';
                        generateSection.style.display = imageType === 'generate' ? 'block' : 'none';
                    }
                    
                    async function previewTransferImage() {
                        const fromTeam = document.querySelector('select[name="genFromTeam"]').value;
                        const toTeam = document.querySelector('select[name="genToTeam"]').value;
                        const playerName = document.querySelector('input[name="genPlayerName"]').value;
                        const playerPhotoInput = document.querySelector('input[name="genPlayerPhoto"]');
                        const previewStatus = document.getElementById('previewStatus');
                        const imagePreview = document.getElementById('imagePreview');
                        const previewImg = document.getElementById('previewImg');
                        const generatedImageUrl = document.getElementById('generatedImageUrl');
                        
                        if (!fromTeam || !toTeam) {
                            previewStatus.textContent = '❌ Vyber oba týmy!';
                            previewStatus.style.color = '#ff6666';
                            return;
                        }
                        
                        previewStatus.textContent = '⏳ Generuji náhled...';
                        previewStatus.style.color = '#00d4ff';
                        
                        try {
                            const formData = new FormData();
                            formData.append('fromTeamId', fromTeam);
                            formData.append('toTeamId', toTeam);
                            formData.append('playerName', playerName);
                            formData.append('watermark', 'true');
                            formData.append('_csrf', document.querySelector('input[name="_csrf"]').value);
                            if (playerPhotoInput.files[0]) {
                                formData.append('playerPhoto', playerPhotoInput.files[0]);
                            }
                            
                            const res = await fetch('/admin/transfers/generate-preview', {
                                method: 'POST',
                                body: formData
                            });
                            
                            if (res.ok) {
                                const result = await res.json();
                                previewImg.src = result.url + '?t=' + Date.now();
                                generatedImageUrl.value = result.url;
                                imagePreview.style.display = 'block';
                                previewStatus.textContent = '✅ Obrázek vygenerován!';
                                previewStatus.style.color = '#00ff00';
                            } else {
                                previewStatus.textContent = '❌ Chyba při generování';
                                previewStatus.style.color = '#ff6666';
                            }
                        } catch (err) {
                            console.error(err);
                            previewStatus.textContent = '❌ Chyba při generování';
                            previewStatus.style.color = '#ff6666';
                        }
                    }
                </script>

                <div class="save-bar">
                    <button type="submit" class="btn new-btn-admin" style="width: 300px; padding: 10px;">ULOŽIT VŠECHNY PŘESTUPY</button>
                    <p><a href="/admin" style="color: #aaa;">Zrušit a zpět</a></p>
                </div>
            </form>
        </main>
    </body>
    </html>`;
    res.send(html);
    } catch (error) {
        console.error('Chyba v /admin/transfers/manage route:', error);
        await logAdminAction(req.session.user, "TRANSFERS_MANAGE_ERROR", `Chyba při načítání správy přestupů: ${error.message}`, 'admin', null, req, 'error', false);
        
        let errorHtml = `
<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>Chyba - Admin</title>
    <link rel="stylesheet" href="/css/styles.css" />
    <link rel="icon" href="/images/logo.png">
</head>
<body class="admin-panel">
<header class="header">
<div class="header-main">
<div class="logo_title"><img alt="Logo" class="image_logo" src="/images/logo.png"><h1 id="title">Admin Panel</h1></div>
<div class="header-user">
<a href="/" class="history-btn">← Zpět na hlavní stránku</a>
</div>
</div>
</header>
<main class="admin_site">
<div style="text-align: center; padding: 40px; background: #1a1a1a; border-radius: 8px; margin: 20px; border: 2px solid #ff4444;">
<h1 style="color: #ff4444; margin-bottom: 20px;">❌ Došlo k chybě</h1>
<p style="color: #ccc; margin-bottom: 20px;">Omlouváme se, ale došlo k chybě při načítání stránky. Chyba byla logována do audit logu.</p>
<a href="/admin" style="display: inline-block; margin-top: 20px; padding: 10px 20px; background: #444; color: white; text-decoration: none; border-radius: 4px;">Zpět na admin panel</a>
</div>
</main>
</body>
</html>`;
        res.status(500).send(errorHtml);
    }
});


// Middleware pro zpracování FormData před CSRF kontrolou
const handleFormDataBeforeCSRF = (req, res, next) => {
    if (req.headers['content-type'] && req.headers['content-type'].includes('multipart/form-data')) {
        // Pro FormData použijeme uploadMemory middleware
        uploadMemory.single('playerPhoto')(req, res, next);
    } else {
        // Pro normální requesty pokračuj
        next();
    }
};

// Endpoint pro generování náhledu obrázku přestupu
router.post('/transfers/generate-preview', handleFormDataBeforeCSRF, requireAdmin, (req, res, next) => {
    // CSRF kontrola (po zpracování FormData)
    const csrfMiddleware = require('../server').csrfMiddleware;
    csrfMiddleware(req, res, next);
}, async (req, res) => {
    
    try {
        // Zpracování dat z FormData - multer je uloží do req.body
        const fromTeamId = req.body.fromTeamId;
        const toTeamId = req.body.toTeamId;
        const playerName = req.body.playerName;
        const watermark = req.body.watermark;

        const chosenSeason = await ChosenSeason.findAll();
        const selectedSeason = req.session.adminSeason || chosenSeason;

        const teams = await Teams.findAll();
        const fromTeam = teams.find(t => t.id === parseInt(fromTeamId) && t.season === selectedSeason);
        const toTeam = teams.find(t => t.id === parseInt(toTeamId) && t.season === selectedSeason);
        
        if (!fromTeam || !toTeam) {
            return res.status(400).json({ error: 'Týmy nenalezeny' });
        }
        
        // Import createTransferImage z fileUtils (správná verze s podporou playerName a fotky)
        const { createTransferImage } = require('../utils/fileUtils');
        
        let playerPhotoPath = null;
        if (req.file) {
            // Uložit soubor z paměti do temp adresáře
            const fs = require('fs');
            const path = require('path');
            const tempDir = path.join(__dirname, '../temp');
            if (!fs.existsSync(tempDir)) {
                fs.mkdirSync(tempDir, { recursive: true });
            }
            const timestamp = Date.now();
            playerPhotoPath = path.join(tempDir, `player-${timestamp}.png`);
            fs.writeFileSync(playerPhotoPath, req.file.buffer);
        }
        
        const buffer = await createTransferImage(
            fromTeam, 
            toTeam, 
            playerName || null, 
            watermark !== 'false',
            playerPhotoPath
        );
        
        // Uložit obrázek do public/images/exports
        const fs = require('fs');
        const path = require('path');
        const exportsDir = path.join(__dirname, '../public/images/exports');
        
        if (!fs.existsSync(exportsDir)) {
            fs.mkdirSync(exportsDir, { recursive: true });
        }
        
        const timestamp = Date.now();
        const playerSuffix = playerName ? `-${playerName.replace(/\s+/g, '-')}` : '';
        const filename = `transfer-${fromTeam.id}-to-${toTeam.id}${playerSuffix}-${timestamp}.png`;
        const outPath = path.join(exportsDir, filename);
        
        fs.writeFileSync(outPath, buffer);
        
        // Vyčistit temporary file pokud existuje
        if (playerPhotoPath && fs.existsSync(playerPhotoPath)) {
            try { fs.unlinkSync(playerPhotoPath); } catch (e) {} // Ignorujeme chyby při mazání temp souboru
        }
        
        const publicUrl = `/images/exports/${filename}`;
        res.json({ url: publicUrl, filename });
        
    } catch (err) {
        console.error('Chyba při generování náhledu:', err);
        res.status(500).json({ error: 'Chyba při generování náhledu' });
    }
});

router.post('/transfers/save', express.urlencoded({ extended: true }), requireAdmin, upload.any(), async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const notif = require('./notificationService');

    const { liga, season, t, sendNotification, imageType, customMessage } = req.body;
    const selectedSeason = season || req.session?.adminSeason;

    // Kontrola, zda máme data týmů
    if (!t) {
        console.error("CHYBA: Objekt 't' s daty týmů chybí v req.body!");
        return res.redirect('back');
    }

    // Zpracování checkboxu - přijde jako string 'on' když je zaškrtnuto
    const shouldSendNotification = sendNotification === 'on';

    // Načtení z MongoDB
    let teams = await Teams.findAll();
    let transfersData = await Transfers.findAll();
    
    if (!transfersData || Object.keys(transfersData).length === 0) transfersData = {};

    if (!transfersData[season]) transfersData[season] = {};
    if (!transfersData[season][liga]) transfersData[season][liga] = {};

    let newTransfersNotification = [];
    let involvedTeams = []; // NOVÉ: Pole pro sledování týmů, kterých se změna týká

    for (const rawKey in t) {
        const teamId = rawKey.replace('id_', '');
        const teamObj = t[rawKey];

        const cleanList = (text) => text ? text.split('\n').map(name => name.trim()).filter(name => name !== "") : [];

        const newConfIn = cleanList(teamObj.confIn);
        const newConfOut = cleanList(teamObj.confOut);
        const newSpecIn = cleanList(teamObj.specIn);
        const newSpecOut = cleanList(teamObj.specOut);

        const oldData = transfersData[season][liga][teamId] || {};
        const oldConfIn = Array.isArray(oldData.confIn) ? oldData.confIn.map(p => p.trim()) : [];
        const oldConfOut = Array.isArray(oldData.confOut) ? oldData.confOut.map(p => p.trim()) : [];
        const oldSpecIn = Array.isArray(oldData.specIn) ? oldData.specIn.map(p => p.trim()) : [];
        const oldSpecOut = Array.isArray(oldData.specOut) ? oldData.specOut.map(p => p.trim()) : [];

        const teamName = teams.find(tm => Number(tm.id) === Number(teamId))?.name || `Tým ${teamId}`;
        const getAdded = (newArr, oldArr) => newArr.filter(p => p !== "" && !oldArr.includes(p));

        let hasChanged = false; // Detekce, zda se u tohoto týmu něco změnilo

        getAdded(newConfIn, oldConfIn).forEach(p => { newTransfersNotification.push(`✅ ${p} -> ${teamName}`); hasChanged = true; });
        getAdded(newConfOut, oldConfOut).forEach(p => { newTransfersNotification.push(`❌ ${p} opouští ${teamName}`); hasChanged = true; });
        getAdded(newSpecIn, oldSpecIn).forEach(p => { 
            const isResolvedSpec = p.includes('(-)');
            const cleanName = p.replace('(-)', '').trim();
            if (isResolvedSpec) {
                newTransfersNotification.push(`🚫 Spekulace o ${cleanName} ukončena`);
            } else {
                newTransfersNotification.push(`❓ ${p} (spekulace) -> ${teamName}`);
            }
            hasChanged = true; 
        });
        getAdded(newSpecOut, oldSpecOut).forEach(p => { 
            const isResolvedSpec = p.includes('(-)');
            const cleanName = p.replace('(-)', '').trim();
            if (isResolvedSpec) {
                newTransfersNotification.push(`🚫 Spekulace o odchodu ${cleanName} ukončena`);
            } else {
                newTransfersNotification.push(`⚠️ ${p} (možný odchod) -> ${teamName}`);
            }
            hasChanged = true; 
        });

        // Pokud se tým změnil, přidáme ho do seznamu pro obrázek v notifikaci
        if (hasChanged) {
            const teamFullInfo = teams.find(tm => Number(tm.id) === Number(teamId));
            if (teamFullInfo) involvedTeams.push(teamFullInfo);
        }

        transfersData[season][liga][teamId] = {
            specIn: newSpecIn,
            specOut: newSpecOut,
            confIn: newConfIn,
            confOut: newConfOut
        };
    }

    // Uložení do MongoDB
    try {
        await Transfers.replaceAll(transfersData);
    } catch (err) {
        console.error("Chyba při zápisu do MongoDB:", err);
    }

    // NOTIFIKACE - pouze pokud je zaškrtnuto "Poslat push notifikaci"
    if (shouldSendNotification && newTransfersNotification.length > 0) {
        let message;
        
        // Použití vlastní zprávy pokud je zadána, jinak automatická
        if (customMessage && customMessage.trim()) {
            message = customMessage.trim();
        } else if (newTransfersNotification.length <= 4) {
            message = `Změny v kádrech: ${newTransfersNotification.join(', ')}`;
        } else {
            const firstFew = newTransfersNotification.slice(0, 3).join(', ');
            message = `Nové pohyby v lize (${newTransfersNotification.length}): ${firstFew} a další...`;
        }

        try {
            // Určení typu obrázku pro notifikaci
            let heroImageUrl = null;
            
            if (imageType === 'custom') {
                // Vlastní obrázek - buď nahraný soubor nebo vybraný z galerie
                const customImageFile = req.files && req.files.find(f => f.fieldname === 'customImage');
                const selectedCustomImage = req.body.selectedCustomImage;
                
                if (customImageFile) {
                    // Uživatel nahrál nový soubor
                    const fs = require('fs');
                    const path = require('path');
                    const notifDir = path.join(__dirname, '../public/images/notifications');
                    
                    if (!fs.existsSync(notifDir)) {
                        fs.mkdirSync(notifDir, { recursive: true });
                    }
                    
                    const timestamp = Date.now();
                    const ext = path.extname(customImageFile.originalname) || '.jpg';
                    const newFilename = `transfer-custom-${timestamp}${ext}`;
                    const destPath = path.join(notifDir, newFilename);
                    
                    fs.renameSync(customImageFile.path, destPath);
                    heroImageUrl = `/images/notifications/${newFilename}`;
                    console.log(`[Transfer] Vlastní obrázek (upload) uložen: ${heroImageUrl}`);
                } else if (selectedCustomImage) {
                    // Uživatel vybral obrázek z galerie
                    heroImageUrl = `/logoteamu/${selectedCustomImage}`;
                    console.log(`[Transfer] Vlastní obrázek (galerie) použit: ${heroImageUrl}`);
                }
            } else if (imageType === 'generate') {
                // Semi-auto vygenerovaný obrázek - URL je uložena v hidden inputu
                const { generatedImageUrl, selectedGenPlayerPhoto } = req.body;
                
                if (generatedImageUrl) {
                    heroImageUrl = generatedImageUrl;
                    console.log(`[Transfer] Vygenerovaný obrázek použit: ${heroImageUrl}`);
                }
                
                // Pokud byla vybrána fotka hráče z galerie, ale ještě nebyl vygenerován náhled,
                // můžeme ji použít pro notifikaci
                if (selectedGenPlayerPhoto && !heroImageUrl) {
                    heroImageUrl = `/logoteamu/${selectedGenPlayerPhoto}`;
                    console.log(`[Transfer] Fotka hráče z galerie použita: ${heroImageUrl}`);
                }
                
            } else if (imageType === 'auto') {
                // Auto-generovaný obrázek z týmů - ponecháme na notifyTransfer
                heroImageUrl = null; // bude vygenerováno v notifyTransfer
            }
            // imageType === 'none' => heroImageUrl zůstává null, bez obrázku
            
            // ZDE POSÍLÁME S VOLITELNÝM OBRÁZKEM
            await notif.notifyTransfer(message, involvedTeams, heroImageUrl);
            console.log(`[Transfer] Notifikace odeslána: ${message.substring(0, 50)}...`);
            
        } catch (err) {
            console.error("Selhalo volání notif.notifyTransfer:", err);
        }
    } else {
        console.log(`[Transfer] Notifikace přeskočena: send=${shouldSendNotification}, changes=${newTransfersNotification.length}`);
    }
    await logAdminAction(req.session.user, "PŘESTUPY", `Uloženy přestupy pro ligu ${liga} (${selectedSeason}) - počet změn: ${newTransfersNotification.length}, odeslána notifikace: ${shouldSendNotification}`, 'transfer', null, req, 'info', true);
    res.redirect(`/admin/transfers/manage?liga=${encodeURIComponent(liga)}`);
});

router.get('/broadcast-ping', requireAdmin, async (req, res) => {
    try {
        // 1. Čteme z MongoDB
        const users = await Users.findAll();

        // 2. OPRAVENÝ FILTR: Musíme vzít starý i nový formát
        const subscribers = users.filter(u =>
            (u.subscription || (u.subscriptions && u.subscriptions.length > 0))
            && shouldSendUserNotification(u, 'adminBroadcast')
        );

        if (subscribers.length === 0) {
            return res.send("<h2>Nikdo nemá aktivní odběr s povoleným testovacím pingem 😢</h2>");
        }

        // 3. Příprava dat
        const payload = {
            title: "📢 Testovací PING",
            body: "Pokud tohle čteš, hromadné notifikace fungují na všech tvých zařízeních! 🚀",
            icon: "/images/logo.png"
        };

        let successCount = 0;
        let failCount = 0;

        // 4. Odesílání přes sendToUserDevices, která zvládne všechna zařízení uživatele
        subscribers.forEach(u => {
            try {
                // Tato funkce v notificationService už má v sobě .catch pro chyby 410
                notif.sendToUserDevices(u, payload);
                successCount++;
            } catch (err) {
                failCount++;
                console.error(`Kritická chyba u odesílání pro ${u.username}:`, err);
            }
        });

        // 5. Výsledek pro admina
        res.send(`
            <h1>Výsledek Broadcastu</h1>
            <p>✅ Příkaz k odeslání vydán pro: <strong>${successCount}</strong> uživatelů.</p>
            <p>ℹ️ <em>Poznámka: Pokud má uživatel více zařízení (PC i mobil), dostane zprávu na obě.</em></p>
            <br>
            <a href="/admin">Zpět do adminu</a>
        `);

    } catch (e) {
        console.error("Chyba v broadcast-ping:", e);
        res.send(`Chyba serveru: ${escapeHtml(e.message)}`);
    }
});
router.get('/users', requireAdmin, async (req, res) => {
    const [users, settingsData] = await Promise.all([Users.findAll(), Settings.findAll()]);
    const userList = (Array.isArray(users) ? users : []).filter(Boolean);
    const adminCount = userList.filter(user => user.role === 'admin').length;
    const notificationCount = userList.filter(user => user.subscriptions?.length > 0 || user.subscription).length;
    const emailRequired = settingsData?.emailRequired !== false;
    const createNotice = req.query.created === '1'
        ? '<p class="admin-users-create-notice">Účet bez e-mailu byl vytvořen. Obnova hesla e-mailem pro něj není dostupná.</p>'
        : '';
    const emailRequirementNotice = req.query.emailRequirementSaved === '1'
        ? '<p class="admin-users-create-notice">Nastavení povinnosti e-mailu bylo uloženo.</p>'
        : '';

    let html = `
    <!DOCTYPE html>
    <html lang="cs">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <link rel="stylesheet" href="/css/styles.css">
        <link rel="stylesheet" href="/css/modern-design.css">
        <link rel="icon" href="/images/logo.png">
        <title>Správa uživatelů</title>
    </head>
    <body class="usersite admin-management-page admin-users-page">
        <header class="admin-page-topbar">
            <div class="admin-page-topbar-inner">
                <a class="admin-page-brand" href="/admin"><img src="/images/logo.png" alt=""> Administrace</a>
                <a class="admin-back-link" href="/admin">← Zpět do přehledu</a>
            </div>
        </header>
        <main class="admin-page-shell admin-page-shell--wide">
            <div class="admin-page-heading">
                <div>
                    <span class="admin-eyebrow">Účty · oprávnění</span>
                    <h1>Správa uživatelů</h1>
                    <p>Spravujte přístup a účty. Mazání uživatele odstraní také jeho tipy.</p>
                </div>
            </div>
            ${createNotice}
            ${emailRequirementNotice}
            <section class="admin-users-summary" aria-label="Souhrn uživatelů">
                <div class="admin-users-summary-card"><span>Celkem účtů</span><strong>${userList.length}</strong></div>
                <div class="admin-users-summary-card"><span>Administrátoři</span><strong>${adminCount}</strong></div>
                <div class="admin-users-summary-card"><span>S aktivními notifikacemi</span><strong>${notificationCount}</strong></div>
            </section>
            <section class="admin-users-panel admin-users-create-panel" aria-labelledby="email-requirement-title">
                <h2 id="email-requirement-title">Povinnost e-mailu</h2>
                <p class="admin-users-create-note">Když je e-mail povinný, nové registrace ho musí zadat a ověřit a stávající uživatelé bez ověření jsou zablokováni. Účty vytvořené správcem bez e-mailu zůstávají výjimkou.</p>
                <form class="admin-users-create-form" method="POST" action="/admin/users/email-requirement">
                    <input type="hidden" name="_csrf" value="${escapeHtml(req.session.csrfToken || '')}">
                    <label>Požadavek na e-mail
                        <select name="emailRequired">
                            <option value="true" ${emailRequired ? 'selected' : ''}>E-mail a ověření jsou povinné</option>
                            <option value="false" ${emailRequired ? '' : 'selected'}>E-mail není povinný</option>
                        </select>
                    </label>
                    <button class="admin-user-edit-submit" type="submit">Uložit nastavení</button>
                </form>
            </section>
            <section class="admin-users-panel admin-users-create-panel" aria-labelledby="create-user-title">
                <h2 id="create-user-title">Vytvořit účet bez e-mailu</h2>
                <p class="admin-users-create-note">Účet vytvořený zde nemusí ověřovat e-mail. Obnovu zapomenutého hesla bude muset řešit administrátor.</p>
                <form class="admin-users-create-form" method="POST" action="/admin/users/create">
                    <input type="hidden" name="_csrf" value="${escapeHtml(req.session.csrfToken || '')}">
                    <label>Uživatelské jméno<input type="text" name="username" autocomplete="off" maxlength="50" required></label>
                    <label>Počáteční heslo<input type="password" name="password" autocomplete="new-password" minlength="8" maxlength="72" required></label>
                    <button class="admin-user-edit-submit" type="submit">Vytvořit účet</button>
                </form>
            </section>
            <section class="admin-users-panel" aria-label="Seznam uživatelů">
                <div class="admin-users-toolbar">
                    <label for="userSearch">Vyhledat účet
                        <input id="userSearch" type="search" autocomplete="off" placeholder="Začněte psát uživatelské jméno…">
                    </label>
                    <p id="userResultCount">${userList.length} ${userList.length === 1 ? 'účet' : userList.length >= 2 && userList.length <= 4 ? 'účty' : 'účtů'}</p>
                </div>
                <div class="admin-users-table-wrap">
            <table class="admin-table admin-users-table">
                <thead>
                    <tr>
                        <th scope="col">Uživatel</th>
                        <th scope="col">E-mail / ověření</th>
                        <th scope="col">Role</th>
                        <th scope="col">Notifikace</th>
                        <th scope="col">Akce</th>
                    </tr>
                </thead>
                <tbody>
                    ${userList.length ? userList.map(user => {
                        const username = String(user.username ?? '');
                        const isAdmin = user.role === 'admin';
                        const subscriptions = normalizeSubscriptions(user);
                        const hasNotifications = subscriptions.length > 0;
                        const isCurrentUser = username === req.session.user;
                        const email = typeof user.email === 'string' ? user.email : '';
                        const pendingEmail = typeof user.emailChange?.email === 'string' ? user.emailChange.email : '';
                        const verifiedEmail = hasVerifiedEmail(user);
                        const emailStatus = verifiedEmail
                            ? 'Ověřený'
                            : pendingEmail
                                ? 'Čeká na ověření'
                                : email
                                    ? 'Neověřený'
                                    : !emailRequired || isEmailVerificationExempt(user)
                                        ? 'E-mail není vyžadován'
                                        : 'Bez e-mailu';
                        const emailSearch = [email, pendingEmail].filter(Boolean).join(' ');
                        return `
                        <tr data-user-search="${escapeHtml(`${username} ${emailSearch}`.toLocaleLowerCase('cs'))}">
                            <td><span class="admin-user-name">${escapeHtml(username)}</span>${isCurrentUser ? ' <span class="admin-role-badge">Vy</span>' : ''}</td>
                            <td class="admin-users-email">${email ? `<div>${escapeHtml(email)}</div>` : '<span class="admin-users-email-empty">—</span>'}${pendingEmail ? `<small>Čeká na ověření: ${escapeHtml(pendingEmail)}</small>` : ''}<span class="admin-notification-badge ${verifiedEmail ? 'admin-notification-badge--enabled' : ''}">${emailStatus}</span></td>
                            <td><span class="admin-role-badge ${isAdmin ? 'admin-role-badge--admin' : ''}">${isAdmin ? 'Administrátor' : 'Uživatel'}</span></td>
                            <td><span class="admin-notification-badge ${hasNotifications ? 'admin-notification-badge--enabled' : ''}" aria-label="${hasNotifications ? 'Notifikace zapnuté' : 'Bez notifikací'}">${hasNotifications ? `${subscriptions.length} zařízení` : 'Vypnuté'}</span>${hasNotifications ? `<details><summary>Spravovat odběry</summary><div class="admin-user-subscription-list">${subscriptions.map(subscription => `<div><span>${escapeHtml(getSubscriptionLabel(subscription))}</span><form method="POST" action="/admin/users/${encodeURIComponent(username)}/subscriptions/${getSubscriptionId(subscription)}/remove" onsubmit="return confirm('Odebrat tento odběr? Zařízení už nebude dostávat push notifikace.')"><input type="hidden" name="_csrf" value="${escapeHtml(req.session.csrfToken || '')}"><button type="submit">Odebrat</button></form></div>`).join('')}</div></details>` : ''}</td>
                            <td>
                                <div class="admin-users-actions">
                                <a href="/admin/users/edit/${encodeURIComponent(username)}" class="admin-edit-user">Upravit</a>
                                <form method="POST" action="/admin/users/delete" onsubmit="return confirm('Opravdu smazat tento účet a všechny jeho tipy?');">
                                    <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                                    <input type="hidden" name="usernameToDelete" value="${escapeHtml(username)}">
                                    <button class="admin-delete-user" type="submit" ${isCurrentUser ? 'disabled title="Vlastní účet nelze smazat"' : ''}>Smazat</button>
                                </form>
                                </div>
                            </td>
                        </tr>
                    `;
                    }).join('') : '<tr><td class="admin-users-empty" colspan="5">Zatím zde nejsou žádné uživatelské účty.</td></tr>'}
                </tbody>
            </table>
                </div>
                <div id="userSearchEmpty" class="admin-users-no-results" hidden>Žádnému účtu neodpovídá zadané hledání.</div>
            </section>
            <a class="admin-bottom-link" href="/admin">← Zpět do administrace</a>
        </main>
        <script>
            const userSearch = document.getElementById('userSearch');
            const userRows = Array.from(document.querySelectorAll('.admin-users-table tbody tr[data-user-search]'));
            const userSearchEmpty = document.getElementById('userSearchEmpty');
            const userResultCount = document.getElementById('userResultCount');
            userSearch.addEventListener('input', () => {
                const query = userSearch.value.trim().toLocaleLowerCase('cs');
                let visibleCount = 0;
                userRows.forEach(row => {
                    const visible = row.dataset.userSearch.includes(query);
                    row.hidden = !visible;
                    if (visible) visibleCount++;
                });
                userSearchEmpty.hidden = visibleCount > 0 || userRows.length === 0;
                userResultCount.textContent = query
                    ? visibleCount + (visibleCount === 1 ? ' účet nalezen' : visibleCount >= 2 && visibleCount <= 4 ? ' účty nalezeny' : ' účtů nalezeno')
                    : '${userList.length} ${userList.length === 1 ? 'účet' : userList.length >= 2 && userList.length <= 4 ? 'účty' : 'účtů'}';
            });
        </script>
    </body></html>`;
    res.send(html);
});

router.post('/users/create', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token.');
    }

    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const password = req.body.password;
    if (!username || username.length > 50) {
        return res.status(400).send('Uživatelské jméno musí mít 1 až 50 znaků.');
    }
    if (!isValidPassword(password)) {
        return res.status(400).send('Heslo musí mít alespoň 8 znaků a nejvýše 72 bajtů.');
    }

    try {
        if (await Users.findOne({ username })) {
            return res.status(409).send('Uživatel s tímto jménem už existuje.');
        }

        const collection = await Users.getCollection();
        await collection.insertOne({
            username,
            password: await bcrypt.hash(password, 10),
            role: 'user',
            correct: 0,
            total: 0,
            emailVerificationExempt: true,
            createdAt: new Date()
        });
        await logAdminAction(req.session.user, 'VYTVOŘENÍ_UŽIVATELE', `Vytvořen účet bez e-mailu: ${username}`, 'admin', null, req);
        res.redirect('/admin/users?created=1');
    } catch (error) {
        console.error('Chyba při vytváření uživatele bez e-mailu:', error);
        await logAdminAction(req.session.user, 'CHYBA_VYTVOŘENÍ_UŽIVATELE', `Nepodařilo se vytvořit účet bez e-mailu: ${username}`, 'admin', null, req, 'error', false);
        res.status(500).send('Účet se nepodařilo vytvořit. Zkuste to prosím znovu.');
    }
});

router.post('/users/email-requirement', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token.');
    }
    if (req.body.emailRequired !== 'true' && req.body.emailRequired !== 'false') {
        return res.status(400).send('Neplatná hodnota nastavení povinnosti e-mailu.');
    }

    const emailRequired = req.body.emailRequired === 'true';
    try {
        const collection = await Settings.getCollection();
        await collection.updateOne({}, { $set: { emailRequired, updatedAt: new Date() } }, { upsert: true });
        await logAdminAction(req.session.user, 'ZMĚNA_POVINNOSTI_EMAILU', `Povinnost e-mailu ${emailRequired ? 'zapnuta' : 'vypnuta'}`, 'admin', null, req);
    } catch (error) {
        console.error('Nastavení povinnosti e-mailu se nepodařilo uložit:', error);
        return res.status(500).send('Nastavení se nepodařilo uložit. Zkuste to prosím znovu.');
    }
    res.redirect('/admin/users?emailRequirementSaved=1');
});

router.post('/settings/seasonal-themes', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token.');
    }

    let seasonalThemes;
    try {
        seasonalThemes = buildSeasonalThemeSettings(req.body);
    } catch (error) {
        return res.status(400).send(escapeHtml(error.message));
    }

    try {
        const collection = await Settings.getCollection();
        await collection.updateOne({}, {
            $set: {
                seasonalThemes,
                updatedAt: new Date()
            },
            $unset: {
                christmasThemeEnabled: '',
                newYearThemeEnabled: '',
                newYearThemeScheduleEnabled: '',
                newYearThemeScheduleStart: '',
                newYearThemeScheduleEnd: ''
            }
        }, { upsert: true });
        await logAdminAction(
            req.session.user,
            'ZMĚNA_SEZÓNNÍCH_VZHLEDŮ',
            `Motiv: ${seasonalThemes.themeId || 'žádný'}, časovač: ${seasonalThemes.scheduleEnabled ? 'zapnutý' : 'vypnutý'}`,
            'admin',
            null,
            req
        );
    } catch (error) {
        console.error('Nastavení sezónních vzhledů se nepodařilo uložit:', error);
        return res.status(500).send('Nastavení vzhledů se nepodařilo uložit. Zkuste to prosím znovu.');
    }
    res.redirect('/admin');
});

router.post('/users/:username/subscriptions/:subscriptionId/remove', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    if (!/^[a-f0-9]{64}$/.test(req.params.subscriptionId)) {
        return res.status(400).send('Neplatný identifikátor odběru.');
    }

    const collection = await Users.getCollection();
    const user = await collection.findOne({ username: req.params.username });
    if (!user) return res.status(404).send('Uživatel nenalezen.');

    const subscription = findSubscriptionById(user, req.params.subscriptionId);
    if (!subscription) return res.status(404).send('Odběr zařízení nebyl nalezen.');

    const update = buildSubscriptionRemovalUpdate(user, subscription);
    update.$set = { updatedAt: new Date() };
    await collection.updateOne({ username: req.params.username }, update);
    await logAdminAction(req.session.user, 'ODEBRÁNÍ_PUSH_ODBĚRU', `Odebrán push odběr uživatele ${req.params.username}`, 'admin', null, req, 'warning', true);
    res.redirect('/admin/users');
});

router.post('/users/delete', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { usernameToDelete } = req.body;

    if (usernameToDelete === req.session.user) {
        return res.status(400).send("Chyba: Nemůžete smazat svůj vlastní účet.");
    }

    try {
        // 1. Smazání z MongoDB (Users) - použít deleteOne místo updateAll
        await Users.deleteOne({ username: usernameToDelete });

        // 2. Smazání z Tips (Tipy na zápasy)
        let tips = await Tips.findAll();
        if (tips && tips[usernameToDelete]) {
            delete tips[usernameToDelete];
            await Tips.replaceAll(tips);
        }

        // 3. Smazání z TableTips (Tipy na tabulky)
        let tableTips = await TableTips.findAll();
        if (tableTips && tableTips[usernameToDelete]) {
            delete tableTips[usernameToDelete];
            await TableTips.replaceAll(tableTips);
        }

        console.log(`🧹 Uživatel ${usernameToDelete} byl kompletně vymazán z MongoDB.`);
        await logAdminAction(req.session.user, "SMAZÁNÍ_UŽIVATELE", `Smazán účet: ${usernameToDelete}`);
        res.redirect('/admin/users');
    } catch (error) {
        console.error("Kritická chyba při mazání:", error);
        await logAdminAction(req.session.user, "POKUS_SMAZÁNÍ_UŽIVATELE", `Účet: ${usernameToDelete}`);
        res.status(500).send("Chyba při hloubkovém mazání uživatele.");
    }
});

// Formulář úpravy
router.get('/users/edit/:username', requireAdmin, async (req, res) => {
    const usernameToEdit = req.params.username;
    const users = await Users.findAll();
    const user = users.find(u => u.username === usernameToEdit);

    if (!user) return res.status(404).send("Uživatel nenalezen.");

    const safeUsername = escapeHtml(user.username);
    const csrfToken = escapeHtml(req.session.csrfToken || '');
    const isEditingOwnAccount = user.username === req.session.user;

    res.send(`
    <!DOCTYPE html>
    <html lang="cs">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <link rel="stylesheet" href="/css/styles.css">
        <link rel="stylesheet" href="/css/modern-design.css">
        <link rel="icon" href="/images/logo.png">
        <title>Upravit uživatele – ${safeUsername}</title>
    </head>
    <body class="usersite admin-management-page admin-user-edit-page">
        <header class="admin-page-topbar">
            <div class="admin-page-topbar-inner">
                <a class="admin-page-brand" href="/admin/users">
                    <img src="/images/logo.png" alt="">
                    <span>Správa uživatelů</span>
                </a>
                <a class="admin-back-link" href="/admin/users">← Zpět na seznam</a>
            </div>
        </header>
        <main class="admin-page-shell admin-user-edit-shell">
            <div class="admin-page-heading admin-user-edit-heading">
                <div>
                    <span class="admin-eyebrow">Administrace · uživatelé</span>
                    <h1>Upravit účet</h1>
                    <p>Změň přihlašovací jméno, heslo nebo přístupovou roli.</p>
                </div>
                <span class="admin-user-edit-name">${safeUsername}</span>
            </div>
            <section class="admin-user-edit-card" aria-labelledby="admin-user-edit-section-title">
                <div class="admin-user-edit-card-heading">
                    <h2 id="admin-user-edit-section-title">Přístupové údaje</h2>
                    <p>Změna hesla je volitelná. Pokud pole necháš prázdné, stávající heslo zůstane beze změny.</p>
                </div>
                <form class="admin-user-edit-form" action="/admin/users/update" method="POST">
                    <input type="hidden" name="_csrf" value="${csrfToken}">
                    <input type="hidden" name="oldUsername" value="${safeUsername}">
                    <div class="admin-user-edit-fields">
                        <label class="admin-user-edit-field" for="newUsername">
                            <span>Uživatelské jméno</span>
                            <input id="newUsername" type="text" name="newUsername" value="${safeUsername}" autocomplete="username" required>
                        </label>
                        <label class="admin-user-edit-field" for="newPassword">
                            <span>Nové heslo</span>
                            <input id="newPassword" type="password" name="newPassword" autocomplete="new-password" placeholder="Ponechte prázdné pro beze změny">
                            <small class="admin-user-edit-help">Heslo se změní pouze tehdy, když zadáš nové.</small>
                        </label>
                        <label class="admin-user-edit-field" for="newRole">
                            <span>Přístupová role</span>
                            <select id="newRole" name="newRole">
                                <option value="user" ${user.role !== 'admin' ? 'selected' : ''}>Běžný uživatel</option>
                                <option value="admin" ${user.role === 'admin' ? 'selected' : ''}>Administrátor</option>
                            </select>
                        </label>
                    </div>
                    ${isEditingOwnAccount ? '<p class="admin-user-edit-self-warning">⚠️ Upravuješ vlastní účet. Systém ti nedovolí odebrat si roli administrátora.</p>' : ''}
                    <div class="admin-user-edit-actions">
                        <a class="admin-user-edit-cancel" href="/admin/users">Zrušit</a>
                        <button class="admin-user-edit-submit" type="submit">Uložit změny</button>
                    </div>
                </form>
            </section>
        </main>
    </body>
    </html>`);
});

// Uložení úpravy
// Uložení úpravy (Přidáno slovo 'async')
router.post('/users/update', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { oldUsername, newUsername, newPassword, newRole } = req.body;
    let users = await Users.findAll();

    const idx = users.findIndex(u => u.username === oldUsername);
    if (idx === -1) return res.send("Uživatel nenalezen.");

    // Aktualizace v users.json
    users[idx].username = newUsername;

    // PŘIDÁNO: Skutečné zašifrování hesla pomocí bcryptu
    if (newPassword && newPassword.trim() !== "") {
        users[idx].password = await bcrypt.hash(newPassword, 10);
        delete users[idx].passwordReset;
    }

    if (oldUsername === req.session.user && newRole !== 'admin') {
        // Pokud se snažíš odebrat práva sám sobě, systém to ignoruje a nechá ti admina
        users[idx].role = 'admin';
    } else if (newRole) {
        users[idx].role = newRole;
    }

    await Users.updateAll(users);

    // Pokud se změnilo jméno, přepíšeme ho v tipech (Hloubková synchronizace)
    if (oldUsername !== newUsername) {
        // Aktualizace Tips
        let tips = await Tips.findAll();
        if (tips && tips[oldUsername]) {
            tips[newUsername] = tips[oldUsername];
            delete tips[oldUsername];
            await Tips.replaceAll(tips);
        }
        // Aktualizace TableTips
        let tableTips = await TableTips.findAll();
        if (tableTips && tableTips[oldUsername]) {
            tableTips[newUsername] = tableTips[oldUsername];
            delete tableTips[oldUsername];
            await TableTips.replaceAll(tableTips);
        }
    }
    await logAdminAction(req.session.user, "ÚPRAVA_UŽIVATELE", `Úprava účtu: ${oldUsername} -> ${newUsername}, Nová role: ${newRole || 'beze změny'}`);
    res.redirect('/admin/users');
});

router.get('/toggleLocked/:id', requireAdmin, async (req, res) => {
    const matchId = parseInt(req.params.id);
    const matches = await Matches.findAll();
    const match = matches.find(m => m.id === matchId);
    if (!match) return renderErrorHtml(res, "Tenhle zápas v rozpisu neexistuje – asi ho odpískali od stolu.", 404);

    // Provede změnu stavu zámku (true na false a naopak)
    match.locked = !match.locked;

    if (match.locked) {
        await removeTipsForDeletedMatch(matchId);
    }

    await Matches.replaceAll(matches);
    await logAdminAction(req.session.user, "ZÁMEK_ZÁPASU", `Zápas ID ${matchId} byl manuálně ${match.locked ? 'UZAMČEN' : 'ODEMČEN'}`);
    res.redirect(`/admin?liga=${encodeURIComponent(match.liga)}&season=${encodeURIComponent(match.season)}`);
});

// ==========================================
// HROMADNÉ ZAMKNUTÍ/ODEMKNUTÍ ZÁPASŮ (všechny v lize/sezóně)
// ==========================================
router.post('/matches/bulk-lock', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { liga, season, action} = req.body;
    
    if (!liga || !season || !action) {
        return renderErrorHtml(res, "Chybí povinné parametry (liga, sezóna nebo akce) – poslal jsi prázdný zápis o utkání.", 400);
    }
    
    if (action !== 'lock' && action !== 'unlock') {
        return renderErrorHtml(res, "Neplatná akce. Rozhodčí uznává jen 'lock' nebo 'unlock', nic jiného.", 400);
    }
    
    try {
        // Načtení všech zápasů
        let matches = await Matches.findAll();
        const shouldLock = action === 'lock';
        
        // Filtrování zápasů podle ligy a sezóny
        let affectedCount = 0;
        
        for (const match of matches) {
            if (match.liga === liga && match.season === season) {
                // Normalizace locked hodnoty - může být boolean true/false, string "true"/"on", nebo undefined
                const isCurrentlyLocked = match.locked === true || match.locked === 'true' || match.locked === 'on' || match.locked === 1;
                
                // Pokud měníme na zamčeno a zápas není již zamčen, zamkneme ho
                // Pokud měníme na odemčeno a zápas je zamčen, odemkneme ho
                if (isCurrentlyLocked !== shouldLock) {
                    match.locked = shouldLock;
                    affectedCount++;
                    
                    // Pokud zamykáme, odstraníme tipy POUZE pokud zápas NENÍ vyhodnocený
                    // (u vyhodnocených zápasů ponecháme tipy pro historii)
                    if (shouldLock && !match.result) {
                        await removeTipsForDeletedMatch(match.id);
                    }
                }
            }
        }
        
        // Uložení změn
        await Matches.replaceAll(matches);
        
        const actionText = shouldLock ? 'UZAMČENY' : 'ODEMČENY';
        await logAdminAction(req.session.user, "HROMADNÝ_ZÁMEK", `${affectedCount} zápasů v lize ${liga} (${season}) bylo ${actionText}`);

        // Přesměrování - použij redirectUrl pokud je poskytnut, jinak na admin
        const redirectUrl = req.body.redirectUrl || `/admin?liga=${encodeURIComponent(liga)}&season=${encodeURIComponent(season)}`;
        res.redirect(redirectUrl);
        
    } catch (error) {
        console.error('Chyba při hromadném zamknutí/odemknutí:', error);
        return renderErrorHtml(res, `Zpracování v kabině selhalo: ${error.message}`, 500);
    }
});

// ==========================================
// HROMADNÉ SMAZÁNÍ NEVYHODNOCENÝCH ZÁPASŮ
// ==========================================
router.post('/matches/bulk-delete', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { liga, season} = req.body;
    
    if (!liga || !season) {
        return renderErrorHtml(res, "Chybí povinné parametry (liga nebo sezóna) – poslal jsi prázdný zápis o utkání.", 400);
    }
    
    try {
        // Načtení všech zápasů
        let matches = await Matches.findAll();
        let deletedCount = 0;
        let preservedCount = 0;
        
        // Filtrování a mazání pouze nevyhodnocených zápasů
        const matchesToKeep = matches.filter(match => {
            if (match.liga === liga && match.season === season) {
                // Pokud zápas má výsledek (je vyhodnocený), ponecháme ho
                if (match.result) {
                    preservedCount++;
                    return true;
                }
                // Pokud zápas nemá výsledek, smažeme ho (nevrátíme ho do nového pole)
                deletedCount++;
                return false;
            }
            // Zápasy z jiných lig/sezón ponecháme
            return true;
        });
        
        // Uložení změn - pouze pokud se něco změnilo
        if (deletedCount > 0) {
            await Matches.replaceAll(matchesToKeep);
            
            await logAdminAction(req.session.user, "HROMADNÉ_SMAZÁNÍ",
                `Smazeno ${deletedCount} nevyhodnocených zápasů v lize ${liga} (${season}), zachováno ${preservedCount} vyhodnocených`);
        }

        // Přesměrování - použij redirectUrl pokud je poskytnut, jinak na admin
        const redirectUrl = req.body.redirectUrl || `/admin?liga=${encodeURIComponent(liga)}&season=${encodeURIComponent(season)}`;
        res.redirect(redirectUrl);
        
    } catch (error) {
        console.error('Chyba při hromadném mazání:', error);
        return renderErrorHtml(res, `Zpracování v kabině selhalo: ${error.message}`, 500);
    }
});

// ==========================================
// STRÁNKA PRO HROMADNÉ ZAMKNUTÍ/ODEMKNUTÍ
// ==========================================
router.get('/matches/bulk-lock', requireAdmin, async (req, res) => {
    try {
        const { liga, season } = getBulkMatchSelection(req.query);

        // Načtení dat
        const allMatches = await Matches.findAll();
        const allTeams = await Teams.findAll();
        const allowedLeagues = await AllowedLeagues.findAll() || [];
        const currentSeason = await ChosenSeason.findAll();

        // Získání všech dostupných sezón ze zápasů a týmů
        const seasonsFromMatches = allMatches.map(m => m.season).filter(Boolean);
        const seasonsFromTeams = allTeams.map(t => t.season).filter(Boolean);
        const allSeasons = [...new Set([...seasonsFromMatches, ...seasonsFromTeams])].sort();

        // Získání lig ze zápasů a týmů, pokud je AllowedLeagues prázdné
        const leaguesFromMatches = [...new Set(allMatches.map(m => m.liga).filter(Boolean))];
        const leaguesFromTeams = [...new Set(allTeams.map(t => t.liga).filter(Boolean))];
        const allowedLeaguesArray = Array.isArray(allowedLeagues) ? allowedLeagues : [];
        const allLeagues = [...new Set([...leaguesFromMatches, ...leaguesFromTeams, ...allowedLeaguesArray])].sort();
    
    // Pokud není vybrána liga, zobrazíme formulář pro výběr
    if (!liga || !season) {
        const html = `
        <!DOCTYPE html>
        <html lang="cs">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
            <title>Hromadné zamknutí/odemknutí zápasů</title>
            <link rel="stylesheet" href="/css/styles.css">
            <link rel="icon" href="/images/logo.png">
        </head>
        <body class="admin_site">
            <header class="header">
                <div class="header-main">
                    <div class="logo_title">
                        <img alt="Logo" class="image_logo" src="/images/logo.png">
                        <h1 id="title">Hromadné zamknutí/odemknutí</h1>
                    </div>
                    <div class="header-user">
                        <a href="/admin" class="history-btn">← Zpět na admin</a>
                    </div>
                </div>
                </div>
                <div style="display:flex; gap:10px;">
                    <a href="/admin" style="color: orangered">Zpět do menu</a>
                </div>
            </header>

            <main class="main_page" style="flex-direction: column; align-items: center;">
                <div class="stats-container" style="width: 100%; max-width: 600px;">
                    <h2 style="color: orangered;">Výběr ligy a sezóny</h2>
                    <p style="color: lightgrey; margin-bottom: 20px;">
                        Zde můžeš hromadně zamknout nebo odemknout všechny zápasy v dané lize a sezóně.
                    </p>
                    
                    <form method="GET" action="/admin/matches/bulk-lock" style="display: flex; flex-direction: column; gap: 15px;">
                        <label style="display: flex; flex-direction: column; color: orangered;">
                            Sezóna:
                            <select name="season" id="seasonSelect" required style="padding: 10px; background-color: #222; border: 1px solid orangered; color: white;">
                                ${allSeasons.length > 0 ? allSeasons.map(s => `<option value="${escapeHtml(String(s))}" ${s === currentSeason ? 'selected' : ''}>${escapeHtml(String(s))}</option>`).join('') : '<option value="">Žádné sezóny</option>'}
                            </select>
                        </label>

                        <label style="display: flex; flex-direction: column; color: orangered;">
                            Liga:
                            <select name="liga" id="leagueSelect" required style="padding: 10px; background-color: #222; border: 1px solid orangered; color: white;">
                                ${allLeagues.length > 0 ? allLeagues.map(l => `<option value="${escapeHtml(String(l))}" ${l === allLeagues[0] ? 'selected' : ''}>${escapeHtml(String(l))}</option>`).join('') : '<option value="">Žádné ligy</option>'}
                            </select>
                        </label>

                        <button type="submit" class="login_button" style="width: 100%; margin-top: 10px;">Pokračovat</button>
                    </form>
                </div>
            </main>
        </body>
        <script id="matches-data" type="application/json">${JSON.stringify(allMatches)}</script>
        <script>
            const allMatches = JSON.parse(document.getElementById('matches-data').textContent);
            const seasonSelect = document.getElementById('seasonSelect');
            const leagueSelect = document.getElementById('leagueSelect');

            function filterLeaguesBySeason() {
                const selectedSeason = seasonSelect.value;
                const leaguesInSeason = [...new Set(allMatches.filter(m => m.season === selectedSeason).map(m => m.liga))].sort();

                leagueSelect.innerHTML = leaguesInSeason.length > 0
                    ? leaguesInSeason.map(l => '<option value="' + l + '">' + l + '</option>').join('')
                    : '<option value="">Žádné ligy</option>';
            }

            seasonSelect.addEventListener('change', filterLeaguesBySeason);
            filterLeaguesBySeason(); // Inicializace při načtení
        </script>
        </html>`;
        return res.send(html);
    }
    
    // Zobrazení přehledu zápasů pro vybranou ligu a sezónu
    const htmlLiga = escapeHtml(liga);
    const htmlSeason = escapeHtml(season);
    const filteredMatches = allMatches.filter(m => m.liga === liga && m.season === season);
    
    // Helper funkce pro kontrolu zamčení - musí odpovídat POST endpointu
    const isMatchLocked = (m) => m.locked === true || m.locked === 'true' || m.locked === 'on' || m.locked === 1;
    
    const lockedCount = filteredMatches.filter(isMatchLocked).length;
    const unevaluatedCount = filteredMatches.filter(m => !m.result).length;
    const unlockedCount = filteredMatches.length - lockedCount;
    
    const html = `
    <!DOCTYPE html>
    <html lang="cs">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <title>Hromadné zamknutí - ${htmlLiga}</title>
        <link rel="stylesheet" href="/css/styles.css">
        <link rel="icon" href="/images/logo.png">
    </head>
    <body class="admin_site">
        <header class="header">
            <div class="header-main">
                <div class="logo_title">
                    <img alt="Logo" class="image_logo" src="/images/logo.png">
                    <h1 id="title">Hromadné zamknutí/odemknutí</h1>
                </div>
                <div class="header-user">
                    <a href="/admin" class="history-btn">← Zpět na admin</a>
                </div>
            </div>
        </header>

        <main class="main_page" style="flex-direction: column; align-items: center;">
            <div class="stats-container" style="width: 100%; max-width: 700px;">
                <h2 style="color: orangered;">${htmlLiga} - ${htmlSeason}</h2>
                
                <div style="display: flex; gap: 20px; margin: 20px 0; justify-content: center;">
                    <div style="background: rgba(0,255,0,0.1); border: 1px solid #00ff00; padding: 15px;  text-align: center;">
                        <div style="font-size: 24px; color: #00ff00; font-weight: bold;">${unlockedCount}</div>
                        <div style="color: lightgrey;">Odemčených</div>
                    </div>
                    <div style="background: rgba(255,0,0,0.1); border: 1px solid #ff0000; padding: 15px;  text-align: center;">
                        <div style="font-size: 24px; color: #ff0000; font-weight: bold;">${lockedCount}</div>
                        <div style="color: lightgrey;">Zamčených</div>
                    </div>
                    <div style="background: rgba(255,165,0,0.1); border: 1px solid orange; padding: 15px;  text-align: center;">
                        <div style="font-size: 24px; color: orange; font-weight: bold;">${filteredMatches.length}</div>
                        <div style="color: lightgrey;">Celkem</div>
                    </div>
                </div>
                
                <p style="color: lightgrey; margin-bottom: 20px; text-align: center;">
                    Vyber akci pro všechny zápasy v této lize a sezóně:
                </p>
                
                <div style="display: flex; gap: 15px; justify-content: center; flex-wrap: wrap;">
                    <form method="POST" action="/admin/matches/bulk-lock" onsubmit="return confirm('Opravdu chceš ZAMKNOUT všech ${unlockedCount} odemčených zápasů?');">
                        <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                        <input type="hidden" name="liga" value="${htmlLiga}">
                        <input type="hidden" name="season" value="${htmlSeason}">
                        <input type="hidden" name="action" value="lock">
                        <input type="hidden" name="redirectUrl" value="/admin/matches/bulk-lock?liga=${encodeURIComponent(liga)}&season=${encodeURIComponent(season)}">
                        <button type="submit" class="action-btn delete-btn" style="font-size: 16px; padding: 15px 30px;" ${unlockedCount === 0 ? 'disabled style="opacity:0.5;"' : ''}>
                            🔒 Zamknout vše (${unlockedCount})
                        </button>
                    </form>
                    
                    <form method="POST" action="/admin/matches/bulk-lock" onsubmit="return confirm('Opravdu chceš ODEMKNOUT všech ${lockedCount} zamčených zápasů?');">
                        <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                        <input type="hidden" name="liga" value="${htmlLiga}">
                        <input type="hidden" name="season" value="${htmlSeason}">
                        <input type="hidden" name="action" value="unlock">
                        <input type="hidden" name="redirectUrl" value="/admin/matches/bulk-lock?liga=${encodeURIComponent(liga)}&season=${encodeURIComponent(season)}">
                        <button type="submit" class="action-btn edit-btn" style="font-size: 16px; padding: 15px 30px;" ${lockedCount === 0 ? 'disabled style="opacity:0.5;"' : ''}>
                            🔓 Odemknout vše (${lockedCount})
                        </button>
                    </form>
                    
                    <form method="POST" action="/admin/matches/bulk-delete" onsubmit="return confirm('⚠️ POZOR! Opravdu chceš SMAZAT všech ${unevaluatedCount} NEVYHODNOCENÝCH zápasů?\\n\\nVyhodnocené zápasy zůstanou zachovány.');">
                        <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                        <input type="hidden" name="liga" value="${htmlLiga}">
                        <input type="hidden" name="season" value="${htmlSeason}">
                        <input type="hidden" name="redirectUrl" value="/admin/matches/bulk-lock?liga=${encodeURIComponent(liga)}&season=${encodeURIComponent(season)}">
                        <button type="submit" class="action-btn delete-btn" style="font-size: 16px; padding: 15px 30px; background: #8B0000; border-color: #ff0000;" ${unevaluatedCount === 0 ? 'disabled style="opacity:0.5;"' : ''}>
                            🗑️ Smazat nevyhodnocené (${unevaluatedCount})
                        </button>
                    </form>
                </div>
                
                <div style="margin-top: 30px; padding: 15px; background: rgba(255,69,0,0.1); border: 1px dashed orangered; ">
                    <h4 style="color: orangered; margin: 0 0 10px 0;">⚠️ Upozornění</h4>
                    <p style="color: lightgrey; font-size: 14px; margin: 0;">
                        Zamknutí zápasů způsobí, že uživatelé nebudou moci zadávat ani měnit tipy.
                        <br>Již existující tipy u zamčených zápasů budou zachovány, ale nebude možné je měnit.
                        <br><strong>Smazání:</strong> Smažou se pouze nevyhodnocené zápasy (bez výsledku). Vyhodnocené zápasy zůstanou.
                    </p>
                </div>
                
                <div style="margin-top: 20px; text-align: center;">
                    <a href="/admin/matches/bulk-lock" class="action-btn" style="background-color: #333; border: 1px solid orangered;">← Změnit ligu/sezónu</a>
                </div>
            </div>
        </main>
    </body>
    </html>`;

    res.send(html);
    } catch (error) {
        console.error('Chyba při načítání bulk-lock stránky:', error);
        return renderErrorHtml(res, `Načtení stránky dostalo ránu pukem: ${error.message}`, 500);
    }
});

// ==========================================
// SPRÁVA TEMPLATŮ PRO PLAYOFF (VÝPIS A TVORBA)
// ==========================================
router.get('/playoff/templates', requireAdmin, async (req, res) => {
    const templates = await PlayoffTemplates.findAll() || {};

    let templatesListHTML;
    if (Object.keys(templates).length === 0) {
        templatesListHTML = '<p style="color: gray;">Zatím nejsou vytvořeny žádné formáty.</p>';
    } else {
        templatesListHTML = Object.keys(templates).map(key => `
            <div style="background: #1a1a1a; padding: 15px; margin-bottom: 10px; border: 1px solid #333; display: flex; justify-content: space-between; align-items: center;">
                <div>
                    <strong style="color: orangered; font-size: 1.2em;">${templates[key].label}</strong> <span style="color: gray;">(${key})</span>
                </div>
                <div style="display: flex; gap: 10px;">
                    <a href="/admin/playoff/templates/edit/${key}" class="action-btn edit-btn">Upravit</a>
                    <form action="/admin/playoff/templates/delete/${key}" method="POST" style="display:inline;" onsubmit="return confirm('Opravdu smazat formát ${key}?');">
                        <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                        <button type="submit" class="action-btn delete-btn">Smazat</button>
                    </form>
                </div>
            </div>
        `).join('');
    }

    res.send(`
        <!DOCTYPE html>
        <html lang="cs">
        <head><meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <title>Editor formátů</title>
        <link rel="stylesheet" href="/css/styles.css">
        <link rel="icon" href="/images/logo.png"/>
        </head>
        <body class="admin_site">
            <h1>Správa formátů playoff</h1>
            <div style="background: #1a1a1a; padding: 20px; border: 1px solid #333; margin-bottom: 20px;">
                <h2>Vytvořit nový formát</h2>
                <form action="/admin/playoff/templates/save" method="POST">
                    <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                    <label>Kód formátu (bez mezer, např. spengler_6): <input type="text" name="key" required class="league-select" style="width: 250px;"></label><br><br>
                    <label>Název (pro lidi): <input type="text" name="label" required class="league-select" style="width: 250px;"></label><br><br>
                    <label>JSON struktura sloupců (viz manuál):<br>
                        <textarea name="structure" style="width:100%; height:150px; background:#000; color:lime; font-family:monospace; padding: 10px;">[
  { "title": "Čtvrtfinále", "slots": ["qf1", "qf2"], "gap": "60px" },
  { "title": "Semifinále", "slots": ["sf1", "sf2"], "gap": "30px" },
  { "title": "Finále", "slots": ["fin"], "gap": "30px" }
]</textarea>
                    </label><br><br>
                    <label>Scénáře přiřazení týmů (JSON pole):<br>
                        <textarea name="scenarios" style="width:100%; height:100px; background:#000; color:lime; font-family:monospace; padding: 10px;">[
  { "id": "standard", "label": "🏆 Standardní playoff (1vs8, 2vs7, 3vs6, 4vs5...)" },
  { "id": "top4", "label": "🥇 Top 4 playoff (1vs4, 2vs3)" }
]</textarea>
                    </label><br><br>
                    <label>Parent-child vztahy slotů (JSON objekt):<br>
                        <textarea name="slotParents" style="width:100%; height:100px; background:#000; color:lime; font-family:monospace; padding: 10px;">{
  "qf1": ["playin1_winner"],
  "qf2": ["playin2_winner"],
  "qf3": [],
  "qf4": [],
  "sf1": ["qf1_winner", "qf2_winner"],
  "sf2": ["qf3_winner", "qf4_winner"],
  "fin": ["sf1_winner", "sf2_winner"]
}</textarea>
                    </label><br>
                    <button type="submit" class="action-btn edit-btn" style="margin-top: 10px;">Uložit nový formát</button>
                </form>
            </div>
            
            <h2>Stávající formáty</h2>
            ${templatesListHTML}

            <br>
            <a href="/admin/playoff" class="back-link">← Zpět na Playoff</a>
        </body></html>
    `);
});

router.post('/playoff/templates/save', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const { key, label, structure, scenarios, slotParents } = req.body;
    let templates = await PlayoffTemplates.findAll() || {};

    try {
        const templateData = { 
            label, 
            columns: JSON.parse(structure) 
        };
        
        if (scenarios && scenarios.trim()) {
            templateData.scenarios = JSON.parse(scenarios);
        }
        
        if (slotParents && slotParents.trim()) {
            templateData.slotParents = JSON.parse(slotParents);
        }
        
        templates[key] = templateData;
        await PlayoffTemplates.replaceAll(templates);
        res.redirect('/admin/playoff/templates');
    } catch (e) {
        console.error('Chyba při ukládání playoff šablony:', e);
        res.status(400).send("Chyba v JSON struktuře!");
    }
});

// ==========================================
// UPRAVIT EXISTUJÍCÍ FORMÁT
// ==========================================
router.get('/playoff/templates/edit/:key', requireAdmin, async (req, res) => {
    const key = req.params.key;
    const templates = await PlayoffTemplates.findAll() || {};

    const template = templates[key];
    if (!template) return res.status(404).send("Formát nenalezen.");

    // Převedeme zpět na text, aby šel editovat
    // DŮLEŽITÉ: Escapovat pro HTML, aby se nezničil obsah textarea
    const jsonString = JSON.stringify(template.columns, null, 2);
    const escapedJsonString = jsonString
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');

    const scenariosString = template.scenarios ? JSON.stringify(template.scenarios, null, 2) : '';
    const escapedScenariosString = scenariosString
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');

    const slotParentsString = template.slotParents ? JSON.stringify(template.slotParents, null, 2) : '';
    const escapedSlotParentsString = slotParentsString
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');

    res.send(`
        <!DOCTYPE html>
        <html lang="cs">
        <head><meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
        <title>Upravit formát</title>
        <link rel="stylesheet" href="/css/styles.css">
        <link rel="icon" href="/images/logo.png"/>
        </head>
        <body class="admin_site">
            <h1>Upravit formát playoff: <span style="color: orangered;">${key}</span></h1>
            <div style="background: #1a1a1a; padding: 20px; border: 1px solid #333; margin-bottom: 20px;">
                <form action="/admin/playoff/templates/edit/${key}" method="POST">
                    <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                    <label>Název (pro lidi): <br><input type="text" name="label" value="${template.label}" required class="league-select" style="width: 300px; margin-top: 5px;"></label><br><br>
                    <label>JSON struktura sloupců:<br>
                        <textarea name="structure" style="width:100%; height:300px; background:#000; color:lime; font-family:monospace; padding: 10px; margin-top: 5px;">${escapedJsonString}</textarea>
                    </label><br><br>
                    <label>Scénáře přiřazení týmů (JSON pole):<br>
                        <textarea name="scenarios" style="width:100%; height:100px; background:#000; color:lime; font-family:monospace; padding: 10px; margin-top: 5px;">${escapedScenariosString}</textarea>
                    </label><br><br>
                    <label>Parent-child vztahy slotů (JSON objekt):<br>
                        <textarea name="slotParents" style="width:100%; height:100px; background:#000; color:lime; font-family:monospace; padding: 10px; margin-top: 5px;">${escapedSlotParentsString}</textarea>
                    </label><br>
                    <button type="submit" class="action-btn edit-btn" style="margin-top: 15px;">Uložit změny</button>
                </form>
            </div>
            <a href="/admin/playoff/templates" class="back-link">← Zpět na seznam formátů</a>
        </body></html>
    `);
});

router.post('/playoff/templates/edit/:key', express.urlencoded({ extended: true, limit: '5mb' }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }

    const key = req.params.key;
    const { label, structure, scenarios, slotParents } = req.body;
    let templates = await PlayoffTemplates.findAll() || {};

    if (!templates[key]) return res.status(404).send("Formát nenalezen.");

    try {
        console.log('[Playoff Edit] Parsing JSON structure...');
        // Dekódovat HTML entity zpět na původní znaky (protože textarea escapuje speciální znaky)
        const decodedStructure = structure
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#039;/g, "'");
        templates[key].label = label;
        templates[key].columns = JSON.parse(decodedStructure);
        
        if (scenarios && scenarios.trim()) {
            const decodedScenarios = scenarios
                .replace(/&amp;/g, '&')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/&quot;/g, '"')
                .replace(/&#039;/g, "'");
            templates[key].scenarios = JSON.parse(decodedScenarios);
        } else {
            delete templates[key].scenarios;
        }
        
        if (slotParents && slotParents.trim()) {
            const decodedSlotParents = slotParents
                .replace(/&amp;/g, '&')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/&quot;/g, '"')
                .replace(/&#039;/g, "'");
            templates[key].slotParents = JSON.parse(decodedSlotParents);
        } else {
            delete templates[key].slotParents;
        }
        
        await PlayoffTemplates.replaceAll(templates);
        res.redirect('/admin/playoff/templates');
    } catch (e) {
        console.error('[Playoff Edit] JSON parse error:', e.message);
        console.error('[Playoff Edit] Structure received:', structure?.substring(0, 200));
        res.status(400).send(`Chyba v JSON struktuře: ${escapeHtml(e.message)}`);
    }
});

// ==========================================
// SMAZAT FORMÁT
// ==========================================
router.post('/playoff/templates/delete/:key', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    
    const key = req.params.key;
    let templates = await PlayoffTemplates.findAll() || {};

    if (templates[key]) {
        delete templates[key];
        await PlayoffTemplates.replaceAll(templates);
    }
    res.redirect('/admin/playoff/templates');
});

// ==========================================
// KONTROLA A OPRAVA STATISTIK
// ==========================================
router.post('/verify-stats', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    // CSRF kontrola
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).json({ success: false, message: 'Neplatný CSRF token' });
    }
    
    try {
        const { season, liga } = req.body;
        
        if (!season || !liga) {
            return res.json({ success: false, message: 'Chybí sezóna nebo liga.' });
        }
        
        await evaluateAndAssignPoints(liga, season);
        
        await logAdminAction(req.session.user, "KONTROLA_STATISTIK", `Kontrola a oprava statistik pro ${liga} - ${season}`);
        
        res.json({ 
            success: true, 
            message: `✅ Statistiky pro ${liga} - ${season} byly zkontrolovány a případně opraveny.` 
        });
        
    } catch (error) {
        console.error('Chyba při kontrole statistik:', error);
        res.json({ 
            success: false, 
            message: `❌ Chyba při kontrole statistik: ${error.message}` 
        });
    }
});
router.get('/transfer-data', requireAdmin, async (req, res) => {
    try {
        // Získání všech dostupných sezón
        const matches = await Matches.findAll();
        const teams = await Teams.findAll();
        const allSeasons = [...new Set([
            ...matches.map(m => m.season).filter(Boolean),
            ...teams.map(t => t.season).filter(Boolean)
        ])].sort();
        
        const currentSeason = await ChosenSeason.findAll();
        
        // Sezóny kromě aktuální
        const availableSeasons = allSeasons.filter(s => s !== currentSeason);
        
        // Získání všech lig pro výběr
        const allLeagues = [...new Set([
            ...matches.map(m => m.liga).filter(Boolean),
            ...teams.map(t => t.liga).filter(Boolean)
        ])].sort();
        
        let html = `
<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
    <title>Převod dat z minulého roku</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
</head>
<body class="usersite">
    <header class="header">
        <div class="header-main">
            <div class="logo_title">
                <img class="image_logo" src="/images/logo.png" alt="Logo">
                <h1 id="title">Tipovačka</h1>
            </div>
            <div class="header-user">
                <a href="/admin" class="history-btn">← Zpět na admin panel</a>
            </div>
        </div>
    </header>
    
    <main class="admin_site">
        <div class="transfer-container">
            <h1>🔄 Převod dat z minulého roku</h1>
            <p style="color: #ccc; margin-bottom: 20px;">Zde můžete vybrat data z předchozích sezón pro převod do aktuální sezóny "${currentSeason}".</p>
            
            <div class="warning-box">
                <strong>⚠️ UPOZORNĚNÍ:</strong><br>
                Tato operace zkopíruje vybraná data ze staré sezóny do aktuální sezóny. 
                Duplicitní data budou přepsána. Doporučuje se vytvořit zálohu před převodem.
            </div>
            
            <form method="POST" action="/admin/transfer-data" id="transferForm">
                <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                
                <div class="transfer-section">
                    <h3>📅 Zdrojová sezóna</h3>
                    <select name="sourceSeason" class="season-select" required>
                        <option value="">-- Vyberte zdrojovou sezónu --</option>
                        ${availableSeasons.map(season => `
                            <option value="${season}">${season}</option>
                        `).join('')}
                    </select>
                </div>
                
                <div class="transfer-section">
                    <h3>🏆 Výběr lig</h3>
                    <div class="checkbox-group">
                        ${allLeagues.map(league => `
                            <div class="checkbox-item">
                                <input type="checkbox" id="league_${league}" name="selectedLeagues" value="${league}">
                                <label for="league_${league}">
                                    <strong>${league}</strong><br>
                                    <small>Přenést pouze data z této ligy</small>
                                </label>
                            </div>
                        `).join('')}
                    </div>
                </div>
                
                <div class="transfer-section">
                    <h3>⚽ Zápasy a týmy</h3>
                    <div class="checkbox-group">
                        <div class="checkbox-item">
                            <input type="checkbox" id="transferMatches" name="transferMatches" value="true">
                            <label for="transferMatches">
                                <strong>Zápasy</strong><br>
                                <small>Všechny zápasy včetně výsledků</small>
                            </label>
                        </div>
                        <div class="checkbox-item">
                            <input type="checkbox" id="transferTeams" name="transferTeams" value="true">
                            <label for="transferTeams">
                                <strong>Týmy</strong><br>
                                <small>Všechny týmy včetně skupin</small>
                            </label>
                        </div>
                    </div>
                </div>
                
                <div class="transfer-section">
                    <h3>🏆 Playoff a soutěže</h3>
                    <div class="checkbox-group">
                        <div class="checkbox-item">
                            <input type="checkbox" id="transferPlayoff" name="transferPlayoff" value="true">
                            <label for="transferPlayoff">
                                <strong>Playoff data</strong><br>
                                <small>Konfigurace a výsledky playoff</small>
                            </label>
                        </div>
                        <div class="checkbox-item">
                            <input type="checkbox" id="transferPlayoffTemplates" name="transferPlayoffTemplates" value="true">
                            <label for="transferPlayoffTemplates">
                                <strong>Playoff šablony</strong><br>
                                <small>Šablony formátů playoff</small>
                            </label>
                        </div>
                    </div>
                </div>

                <div class="transfer-section">
                    <h3>⚖️ Pravidla tabulek</h3>
                    <div class="checkbox-group">
                        <div class="checkbox-item">
                            <input type="checkbox" id="transferStandingsRules" name="transferStandingsRules" value="true">
                            <label for="transferStandingsRules">
                                <strong>Pravidla pořadí</strong><br>
                                <small>Přenést nastavení průběžné, konečné a křížové tabulky pro vybrané ligy</small>
                            </label>
                        </div>
                    </div>
                </div>
                
                <div class="transfer-section">
                    <h3>🔒 Nastavení lig</h3>
                    <div class="checkbox-group">
                        <div class="checkbox-item">
                            <input type="checkbox" id="transferLeagueStatus" name="transferLeagueStatus" value="true">
                            <label for="transferLeagueStatus">
                                <strong>Lockovací mechanismy</strong><br>
                                <small>Uzamčení tipování tabulek</small>
                            </label>
                        </div>
                        <div class="checkbox-item">
                            <input type="checkbox" id="transferTeamBonuses" name="transferTeamBonuses" value="true">
                            <label for="transferTeamBonuses">
                                <strong>Bonusy týmů</strong><br>
                                <small>Bonusové body pro týmy</small>
                            </label>
                        </div>
                        <div class="checkbox-item">
                            <input type="checkbox" id="transferTableTips" name="transferTableTips" value="true">
                            <label for="transferTableTips">
                                <strong>Tipy na tabulky</strong><br>
                                <small>Uživatelské tipy na konečné pořadí</small>
                            </label>
                        </div>
                    </div>
                </div>
                
                <div class="transfer-section">
                    <h3>💰 Přestupy</h3>
                    <div class="checkbox-group">
                        <div class="checkbox-item">
                            <input type="checkbox" id="transferTransfers" name="transferTransfers" value="true">
                            <label for="transferTransfers">
                                <strong>Přestupové okno</strong><br>
                                <small>Nastavení a data přestupů</small>
                            </label>
                        </div>
                    </div>
                </div>
                
                <button type="submit" class="btn-transfer" id="transferBtn">
                    🔄 Spustit převod dat
                </button>
            </form>
        </div>
    </main>
    
    <script>
        document.getElementById('transferForm').addEventListener('submit', function(e) {
            const checkboxes = document.querySelectorAll('input[type="checkbox"]:checked');
            const sourceSeason = document.querySelector('select[name="sourceSeason"]').value;
            const leagueCheckboxes = document.querySelectorAll('input[name="selectedLeagues"]:checked');
            const transferMatches = document.querySelector('#transferMatches').checked;
            const transferTeams = document.querySelector('#transferTeams').checked;
            const transferStandingsRules = document.querySelector('#transferStandingsRules').checked;
            
            if (!sourceSeason) {
                e.preventDefault();
                alert('Prosím vyberte zdrojovou sezónu.');
                return;
            }
            
            if ((transferMatches || transferTeams || transferStandingsRules) && leagueCheckboxes.length === 0) {
                e.preventDefault();
                alert('Pro převod zápasů, týmů nebo pravidel pořadí musíte vybrat alespoň jednu ligu.');
                return;
            }
            
            if (checkboxes.length === 0) {
                e.preventDefault();
                alert('Prosím vyberte alespoň jednu položku k převodu.');
                return;
            }
            
            const confirmMsg = 'Opravdu chcete převést vybraná data ze sezóny ' + sourceSeason + ' do aktuální sezóny?\\n\\n' +
                              'Tato operace může přepsat existující data v aktuální sezóně.\\n' +
                              'Doporučuje se vytvořit zálohu před pokračováním.';
                              
            if (!confirm(confirmMsg)) {
                e.preventDefault();
            }
        });
        
        // Zabránit odeslání formuláře při stisku Enter v selectu
        document.querySelector('select[name="sourceSeason"]').addEventListener('keypress', function(e) {
            if (e.key === 'Enter') {
                e.preventDefault();
            }
        });
    </script>
</body>
</html>`;
        
        res.send(html);
        
    } catch (error) {
        console.error('Chyba při načítání stránky převodu dat:', error);
        res.status(500).send('Chyba při načítání stránky');
    }
});

router.post('/transfer-data', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    try {
        // CSRF kontrola
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).send('Neplatný CSRF token');
        }
        
        const { selectedLeagues, transferMatches, transferTeams, transferPlayoff, transferPlayoffTemplates, 
                transferLeagueStatus, transferTeamBonuses, transferTableTips, transferTransfers,
                transferStandingsRules } = req.body;
        const sourceSeason = escapeHtml(req.body.sourceSeason);
        
        if (!sourceSeason) {
            return res.status(400).json({ success: false, message: 'Zdrojová sezóna není vybrána.' });
        }
        
        // Zpracování vybraných lig
        const leaguesToTransfer = Array.isArray(selectedLeagues) ? selectedLeagues : [selectedLeagues].filter(Boolean);
        
        if (transferMatches === 'true' || transferTeams === 'true') {
            if (leaguesToTransfer.length === 0) {
                return res.status(400).json({ success: false, message: 'Pro převod zápasů a týmů musíte vybrat alespoň jednu ligu.' });
            }
        }
        
        const currentSeason = await ChosenSeason.findAll();
        const transferResults = [];
        
        if (transferMatches === 'true') {
            try {
                const sourceMatches = await Matches.findMany({ season: sourceSeason });
                // Filtrování zápasů podle vybraných lig
                const filteredMatches = sourceMatches.filter(match => leaguesToTransfer.includes(match.liga));
                const matchesToTransfer = filteredMatches.map(match => ({
                    ...match,
                    season: currentSeason,
                    _id: undefined // Odstraníme MongoDB _id pro vytvoření nových dokumentů
                }));
                
                if (matchesToTransfer.length > 0) {
                    // Nejprve smažeme existující zápasy v aktuální sezóně pro vybrané ligy
                    await Matches.deleteMany({ season: currentSeason, liga: { $in: leaguesToTransfer } });
                    // Pak vložíme nové
                    await Matches.insertMany(matchesToTransfer);
                    transferResults.push(`✅ Přeneseno ${matchesToTransfer.length} zápasů z lig: ${leaguesToTransfer.join(', ')}`);
                } else {
                    transferResults.push(`⚠️ V sezóně ${sourceSeason} nebyly nalezeny žádné zápasy z vybraných lig`);
                }
            } catch (error) {
                transferResults.push(`❌ Chyba při převodu zápasů: ${error.message}`);
            }
        }

        if (transferStandingsRules === 'true') {
            try {
                if (leaguesToTransfer.length === 0) {
                    return res.status(400).json({
                        success: false,
                        message: 'Pro převod pravidel pořadí musíte vybrat alespoň jednu ligu.'
                    });
                }
                const allSeasonData = await Leagues.findAll();
                const sourceLeagues = allSeasonData[sourceSeason]?.leagues || [];
                const selectedSourceLeagues = sourceLeagues.filter(league =>
                    leaguesToTransfer.includes(league.name)
                );
                if (!allSeasonData[currentSeason]) allSeasonData[currentSeason] = { leagues: [] };
                if (!Array.isArray(allSeasonData[currentSeason].leagues)) {
                    allSeasonData[currentSeason].leagues = [];
                }
                selectedSourceLeagues.forEach(sourceLeague => {
                    const targetLeague = allSeasonData[currentSeason].leagues.find(
                        league => league.name === sourceLeague.name
                    );
                    if (targetLeague) {
                        Object.assign(targetLeague, copyStandingsRules(sourceLeague, targetLeague));
                    } else {
                        allSeasonData[currentSeason].leagues.push(copyStandingsRules(sourceLeague, sourceLeague));
                    }
                });
                const saved = await Leagues.replaceAll(allSeasonData);
                if (!saved) {
                    transferResults.push('❌ Chyba při převodu pravidel pořadí: Uložení do databáze selhalo.');
                } else {
                    transferResults.push(
                        `✅ Přenesena pravidla pořadí pro ${selectedSourceLeagues.length} lig`
                    );
                }
            } catch (error) {
                transferResults.push(`❌ Chyba při převodu pravidel pořadí: ${error.message}`);
            }
        }
        
        // 2. Převod definic lig (DŮLEŽITÉ!)
        if (transferMatches === 'true' || transferTeams === 'true') {
            try {
                const allSeasonData = await Leagues.findAll();
                if (allSeasonData[sourceSeason] && allSeasonData[sourceSeason].leagues) {
                    // Získáme ligy ze zdrojové sezóny
                    const sourceLeagues = allSeasonData[sourceSeason].leagues;
                    // Filtrování podle vybraných lig
                    const leaguesToCopy = sourceLeagues.filter(l => leaguesToTransfer.includes(l.name));
                    
                    if (leaguesToCopy.length > 0) {
                        // Vytvoříme strukturu pro cílovou sezónu
                        if (!allSeasonData[currentSeason]) {
                            allSeasonData[currentSeason] = { leagues: [] };
                        }
                        if (!allSeasonData[currentSeason].leagues) {
                            allSeasonData[currentSeason].leagues = [];
                        }
                        
                        // Přidáme/aktualizujeme ligy
                        for (const league of leaguesToCopy) {
                            const existingIndex = allSeasonData[currentSeason].leagues.findIndex(
                                l => l.name === league.name
                            );
                            if (existingIndex >= 0) {
                                // Aktualizujeme existující
                                allSeasonData[currentSeason].leagues[existingIndex] = { ...league };
                            } else {
                                // Přidáme novou
                                allSeasonData[currentSeason].leagues.push({ ...league });
                            }
                        }
                        
                        await Leagues.replaceAll(allSeasonData);
                        transferResults.push(`✅ Přeneseny definice ${leaguesToCopy.length} lig: ${leaguesToCopy.map(l => l.name).join(', ')}`);
                    }
                } else {
                    transferResults.push(`⚠️ V sezóně ${sourceSeason} nebyly nalezeny definic lig`);
                }
            } catch (error) {
                transferResults.push(`❌ Chyba při převodu definic lig: ${error.message}`);
            }
        }
        
        // 3. Převod týmů
        if (transferTeams === 'true') {
            try {
                const sourceTeams = await Teams.findMany({ season: sourceSeason });
                // Filtrování týmů podle vybraných lig
                const filteredTeams = sourceTeams.filter(team => leaguesToTransfer.includes(team.liga));
                const teamsToTransfer = filteredTeams.map(team => ({
                    ...team,
                    season: currentSeason,
                    _id: undefined
                }));
                
                if (teamsToTransfer.length > 0) {
                    // Nejprve smažeme existující týmy v aktuální sezóně pro vybrané ligy
                    await Teams.deleteMany({ season: currentSeason, liga: { $in: leaguesToTransfer } });
// Pak vložíme nové
                    await Teams.insertMany(teamsToTransfer);
                    transferResults.push(`✅ Přeneseno ${teamsToTransfer.length} týmů z lig: ${leaguesToTransfer.join(', ')}`);
                } else {
                    transferResults.push(`⚠️ V sezóně ${sourceSeason} nebyly nalezeny žádné týmy z vybraných lig`);
                }
            } catch (error) {
                transferResults.push(`❌ Chyba při převodu týmů: ${error.message}`);
            }
        }
        
        // 3. Převod playoff dat
        if (transferPlayoff === 'true') {
            try {
                const playoffData = await Playoff.findAll();
                if (playoffData[sourceSeason]) {
                    const updatedPlayoff = { ...playoffData };
                    updatedPlayoff[currentSeason] = playoffData[sourceSeason];
                    await Playoff.replaceAll(updatedPlayoff);
                    transferResults.push(`✅ Přenesena playoff data`);
                } else {
                    transferResults.push(`⚠️ V sezóně ${sourceSeason} nebyla nalezena playoff data`);
                }
            } catch (error) {
                transferResults.push(`❌ Chyba při převodu playoff dat: ${error.message}`);
            }
        }
        
        // 4. Převod playoff šablon
        if (transferPlayoffTemplates === 'true') {
            try {
                const templatesData = await PlayoffTemplates.findAll();
                let templatesFound = false;
                const updatedTemplates = { ...templatesData };
                
                for (const league of leaguesToTransfer) {
                    // Hledej klíče které obsahují název ligy
                    const matchingKeys = Object.keys(templatesData).filter(key => 
                        key.toLowerCase().includes(league.toLowerCase())
                    );
                    
                    if (matchingKeys.length > 0) {
                        templatesFound = true;
                        // Přidej šablony pro novou sezónu s ligovým prefixem
                        for (const key of matchingKeys) {
                            const newKey = key.replace(/_\d+$/, ''); // Odstraň starý suffix
                            updatedTemplates[`${newKey}_${currentSeason}`] = templatesData[key];
                        }
                        console.log(`✅ Found ${matchingKeys.length} templates for league: ${league}`);
                    }
                }
                
                if (templatesFound) {
                    await PlayoffTemplates.replaceAll(updatedTemplates);
                    transferResults.push(`✅ Přeneseny playoff šablony pro ligy: ${leaguesToTransfer.join(', ')}`);
                } else {
                    transferResults.push(`⚠️ V sezóně ${sourceSeason} nebyly nalezeny playoff šablony pro vybrané ligy`);
                }
            } catch (error) {
                transferResults.push(`❌ Chyba při převodu playoff šablon: ${error.message}`);
            }
        }
        
        // 5. Převod lockovacích mechanismů
        if (transferLeagueStatus === 'true') {
            try {
                const leagueStatusData = await LeagueStatus.findAll();
                if (leagueStatusData[sourceSeason]) {
                    const updatedLeagueStatus = { ...leagueStatusData };
                    updatedLeagueStatus[currentSeason] = leagueStatusData[sourceSeason];
                    await LeagueStatus.replaceAll(updatedLeagueStatus);
                    transferResults.push(`✅ Přeneseny lockovací mechanismy`);
                } else {
                    transferResults.push(`⚠️ V sezóně ${sourceSeason} nebyly nalezeny lockovací mechanismy`);
                }
            } catch (error) {
                transferResults.push(`❌ Chyba při převodu lockovacích mechanismů: ${error.message}`);
            }
        }
        
        // 6. Převod bonusů týmů
        if (transferTeamBonuses === 'true') {
            try {
                const bonusesData = await TeamBonuses.findAll();
                if (bonusesData[sourceSeason]) {
                    const updatedBonuses = { ...bonusesData };
                    updatedBonuses[currentSeason] = bonusesData[sourceSeason];
                    await TeamBonuses.replaceAll(updatedBonuses);
                    transferResults.push(`✅ Přeneseny bonusy týmů`);
                } else {
                    transferResults.push(`⚠️ V sezóně ${sourceSeason} nebyly nalezeny bonusy týmů`);
                }
            } catch (error) {
                transferResults.push(`❌ Chyba při převodu bonusů týmů: ${error.message}`);
            }
        }
        
        // 7. Převod tipů na tabulky
        if (transferTableTips === 'true') {
            try {
                const tableTipsData = await TableTips.findAll();
                if (tableTipsData[sourceSeason]) {
                    const updatedTableTips = { ...tableTipsData };
                    updatedTableTips[currentSeason] = tableTipsData[sourceSeason];
                    await TableTips.replaceAll(updatedTableTips);
                    transferResults.push(`✅ Přeneseny tipy na tabulky`);
                } else {
                    transferResults.push(`⚠️ V sezóně ${sourceSeason} nebyly nalezeny tipy na tabulky`);
                }
            } catch (error) {
                transferResults.push(`❌ Chyba při převodu tipů na tabulky: ${error.message}`);
            }
        }
        
        // 8. Převod přestupů
        if (transferTransfers === 'true') {
            try {
                const transfersData = await Transfers.findAll();
                if (transfersData[sourceSeason]) {
                    const updatedTransfers = { ...transfersData };
                    updatedTransfers[currentSeason] = transfersData[sourceSeason];
                    await Transfers.replaceAll(updatedTransfers);
                    transferResults.push(`✅ Přeneseny přestupy`);
                } else {
                    transferResults.push(`⚠️ V sezóně ${sourceSeason} nebyly nalezeny přestupy`);
                }
            } catch (error) {
                transferResults.push(`❌ Chyba při převodu přestupů: ${error.message}`);
            }
        }
        
        await logAdminAction(req.session.user, "PREVOD_DAT", 
            `Převod dat ze sezóny "${sourceSeason}" do "${currentSeason}". Výsledky: ${transferResults.join(', ')}`);
        
        // Vrátíme HTML stránku s výsledky
        let resultsHtml = `
<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
    <title>Výsledky převodu dat</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
</head>
<body class="usersite">
    <header class="header">
        <div class="header-main">
            <div class="logo_title">
                <img class="image_logo" src="/images/logo.png" alt="Logo">
                <h1 id="title">Tipovačka</h1>
            </div>
            <div class="header-user">
                <a href="/admin" class="history-btn">← Zpět na admin panel</a>
            </div>
        </div>
    </header>
    
    <main class="admin_site">
        <div class="results-container">
            <h1>🎉 Převod dat dokončen</h1>
            <p style="color: #ccc; margin-bottom: 20px;">
                Převod dat ze sezóny <strong>${escapeHtml(sourceSeason)}</strong> do aktuální sezóny <strong>${escapeHtml(currentSeason)}</strong> byl dokončen.
            </p>
            
            <h3>📋 Výsledky převodu:</h3>
            <div class="results-list">
`;
        
        transferResults.forEach(result => {
            let cssClass = 'result-success';
            if (result.includes('⚠️')) cssClass = 'result-warning';
            if (result.includes('❌')) cssClass = 'result-error';
            
            resultsHtml += `<div class="result-item ${cssClass}">${escapeHtml(result)}</div>`;
        });
        
        resultsHtml += `
            </div>
            
            <div style="text-align: center; margin-top: 30px;">
                <a href="/admin/transfer-data" class="btn-back">🔄 Další převod</a>
                <a href="/admin" class="btn-back">🏠 Admin panel</a>
            </div>
        </div>
    </main>
</body>
</html>`;
        
        res.send(resultsHtml);
        
    } catch (error) {
        console.error('Chyba při převodu dat:', error);
        res.status(500).json({
            success: false,
            message: `Chyba při převodu dat: ${error.message}`
        });
    }
});

// Jednorázová oprava sezón na 25/26 pro týmy bez sezóny
router.get('/fix-season-25-26', requireAdmin, async (req, res) => {
    try {
        const teams = await Teams.findAll();
        let fixedCount = 0;
        let alreadyHasSeason = 0;
        let errors = [];
        
        for (const team of teams) {
            // Hledej týmy bez season nebo s undefined/empty season
            if (!team.season || team.season === 'undefined' || team.season === '' || team.season === null) {
                try {
                    await Teams.updateOne({ id: team.id }, { season: '25/26' });
                    fixedCount++;
                } catch (err) {
                    errors.push(`${team.name}: ${err.message}`);
                }
            } else {
                alreadyHasSeason++;
            }
        }
        
        await logAdminAction(req.session.user, "OPRAVA_SEZON", 
            `Nastaveno ${fixedCount} týmů na sezónu 25/26, ${alreadyHasSeason} již mělo sezónu`);
        
        res.send(`
<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Oprava sezón - Výsledek</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
    <style>
        body { background-color: #121212; color: white; font-family: Arial, sans-serif; padding: 20px; }
        .container { max-width: 800px; margin: 0 auto; background: #1a1a1a; padding: 30px;  }
        h1 { color: orangered; }
        .stats { background: #222; padding: 15px;  margin: 20px 0; }
        .stat-row { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #333; }
        .btn { display: inline-block; background: orangered; color: black; padding: 10px 20px; 
               text-decoration: none;  margin-top: 20px; font-weight: bold; }
        .btn:hover { background: #ff6633; }
        .success { color: #28a745; }
        .info { color: #17a2b8; }
        .error { color: #dc3545; }
    </style>
</head>
<body>
    <div class="container">
        <h1>✅ Oprava sezón dokončena</h1>
        
        <div class="stats">
            <div class="stat-row">
                <span>Celkem týmů v databázi:</span>
                <strong>${teams.length}</strong>
            </div>
            <div class="stat-row">
                <span class="success">Nastaveno na 25/26:</span>
                <strong class="success">${fixedCount}</strong>
            </div>
            <div class="stat-row">
                <span class="info">Již mělo sezónu:</span>
                <strong class="info">${alreadyHasSeason}</strong>
            </div>
            ${errors.length > 0 ? `
            <div class="stat-row">
                <span class="error">Chyby:</span>
                <strong class="error">${errors.length}</strong>
            </div>
            ` : ''}
        </div>
        
        ${errors.length > 0 ? `
        <div style="background: #330000; padding: 15px;  margin: 20px 0;">
            <h3 class="error">Chyby při zpracování:</h3>
            <ul style="color: #ff6666;">
                ${errors.map(e => `<li>${e}</li>`).join('')}
            </ul>
        </div>
        ` : ''}
        
        <p style="color: #aaa; font-size: 0.9em;">
            Týmy bez sezóny byly nastaveny na <strong>25/26</strong>. 
            Nyní by se při přepnutí na sezónu 26/27 neměly zobrazovat žádné týmy z minulé sezóny.
        </p>
        
        <a href="/admin" class="btn">← Zpět na admin panel</a>
    </div>
</body>
</html>`);
        
        console.log(`🔧 Dokončeno: ${fixedCount} týmů nastaveno na 25/26, ${alreadyHasSeason} již mělo sezónu`);
        
    } catch (error) {
        console.error('Chyba při nastavování sezón:', error);
        res.status(500).send(`
<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <title>Chyba</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
</head>
<body style="background: #121212; color: white; padding: 20px;">
    <h1 style="color: #dc3545;">❌ Chyba při nastavování sezón</h1>
    <p>${escapeHtml(error.message)}</p>
    <a href="/admin" style="color: orangered;">← Zpět na admin panel</a>
</body>
</html>`);
    }
});

router.get('/fix-team-seasons', requireAdmin, async (req, res) => {
    try {
        const teams = await Teams.findAll();
        let fixedCount = 0;
        let skippedCount = 0;
        
        for (const team of teams) {
            // Hledej týmy bez season nebo s undefined season
            if (!team.season || team.season === 'undefined' || team.season === '') {
                if (team.stats && Object.keys(team.stats).length > 0) {
                    // Najdi sezónu z stats klíčů
                    const seasonKeys = Object.keys(team.stats);
                    const latestSeason = seasonKeys.sort().pop();
                    await Teams.updateOne({ id: team.id }, { season: latestSeason });
                    fixedCount++;
                } else {
                    skippedCount++;
                }
            }
        }
        
        res.send(`
            <h1>✅ Sezóny týmů opraveny</h1>
            <p>Opraveno ${fixedCount} z ${teams.length} týmů</p>
            <p>Přeskočeno ${skippedCount} týmů (bez stats dat)</p>
            <a href="/admin">← Zpět na admin panel</a>
        `);
        
    } catch (error) {
        console.error('Chyba při opravě sezón týmů:', error);
        res.status(500).send('Chyba při opravě sezón týmů');
    }
});

// Diagnostická routa pro kontrolu všech kolekcí
router.get('/diagnose-seasons', requireAdmin, async (req, res) => {
    try {
        const results = {
            teams: { total: 0, withoutSeason: [], bySeason: {} },
            matches: { total: 0, withoutSeason: [], bySeason: {} },
            leagues: { total: 0, seasons: [], withoutSeason: 0 },
            playoff: { total: 0, seasons: [], withoutSeason: 0 },
            playoffTemplates: { total: 0, seasons: [], withoutSeason: 0 },
            transfers: { total: 0, seasons: [], withoutSeason: 0 },
            tableTips: { total: 0, seasons: [], withoutSeason: 0 },
            teamBonuses: { total: 0, seasons: [], withoutSeason: 0 },
            leagueStatus: { total: 0, seasons: [], withoutSeason: 0 }
        };
        
        // 1. Kontrola týmů
        const teams = await Teams.findAll();
        results.teams.total = teams.length;
        teams.forEach(t => {
            if (!t.season || t.season === 'undefined' || t.season === '' || t.season === null) {
                results.teams.withoutSeason.push({ id: t.id, name: t.name, liga: t.liga });
            } else {
                results.teams.bySeason[t.season] = (results.teams.bySeason[t.season] || 0) + 1;
            }
        });
        
        // 2. Kontrola zápasů
        const matches = await Matches.findAll();
        results.matches.total = matches.length;
        matches.forEach(m => {
            if (!m.season || m.season === 'undefined' || m.season === '' || m.season === null) {
                results.matches.withoutSeason.push({ id: m.id, liga: m.liga, homeTeamId: m.homeTeamId, awayTeamId: m.awayTeamId });
            } else {
                results.matches.bySeason[m.season] = (results.matches.bySeason[m.season] || 0) + 1;
            }
        });
        
        // 3. Kontrola lig (objekt se sezónami jako klíči)
        const leaguesData = await Leagues.findAll();
        const leagueKeys = Object.keys(leaguesData).filter(k => k !== '_id');
        results.leagues.total = leagueKeys.length;
        results.leagues.seasons = leagueKeys;
        results.leagues.withoutSeason = leagueKeys.filter(k => !k.includes('/')).length;
        
        // 4. Kontrola playoff
        const playoffData = await Playoff.findAll();
        const playoffKeys = Object.keys(playoffData).filter(k => k !== '_id');
        results.playoff.total = playoffKeys.length;
        results.playoff.seasons = playoffKeys;
        results.playoff.withoutSeason = playoffKeys.filter(k => !k.includes('/')).length;
        
        // 5. Kontrola playoffTemplates
        const templatesData = await PlayoffTemplates.findAll();
        const templateKeys = Object.keys(templatesData).filter(k => k !== '_id');
        results.playoffTemplates.total = templateKeys.length;
        results.playoffTemplates.seasons = templateKeys;
        
        // 6. Kontrola transfers
        const transfersData = await Transfers.findAll();
        const transferKeys = Object.keys(transfersData).filter(k => k !== '_id');
        results.transfers.total = transferKeys.length;
        results.transfers.seasons = transferKeys;
        results.transfers.withoutSeason = transferKeys.filter(k => !k.includes('/')).length;
        
        // 7. Kontrola tableTips
        const tableTipsData = await TableTips.findAll();
        const tipsKeys = Object.keys(tableTipsData).filter(k => k !== '_id');
        results.tableTips.total = tipsKeys.length;
        results.tableTips.seasons = tipsKeys;
        results.tableTips.withoutSeason = tipsKeys.filter(k => !k.includes('/')).length;
        
        // 8. Kontrola teamBonuses
        const bonusesData = await TeamBonuses.findAll();
        const bonusKeys = Object.keys(bonusesData).filter(k => k !== '_id');
        results.teamBonuses.total = bonusKeys.length;
        results.teamBonuses.seasons = bonusKeys;
        results.teamBonuses.withoutSeason = bonusKeys.filter(k => !k.includes('/')).length;
        
        // 9. Kontrola leagueStatus
        const statusData = await LeagueStatus.findAll();
        const statusKeys = Object.keys(statusData).filter(k => k !== '_id');
        results.leagueStatus.total = statusKeys.length;
        results.leagueStatus.seasons = statusKeys;
        results.leagueStatus.withoutSeason = statusKeys.filter(k => !k.includes('/')).length;
        
        // Generování HTML reportu
        const generateSection = (title, data, isArray = false) => {
            if (isArray) {
                return `
                <div class="section">
                    <h3>${title} (${data.total})</h3>
                    <p><strong>Bez sezóny:</strong> ${data.withoutSeason.length} záznamů</p>
                    ${data.withoutSeason.length > 0 ? `
                    <div class="details">
                        <ul>
                            ${data.withoutSeason.map(item => `<li>${JSON.stringify(item)}</li>`).join('')}
                        </ul>
                    </div>
                    ` : ''}
                    <p><strong>Podle sezón:</strong></p>
                    <ul>
                        ${Object.entries(data.bySeason).map(([season, count]) => `<li>${season}: ${count}</li>`).join('')}
                    </ul>
                </div>
                `;
            } else {
                const hasInvalid = data.seasons && data.seasons.some(s => !s.includes('/') && s !== '_id');
                return `
                <div class="section">
                    <h3>${title} (${data.total} klíčů)</h3>
                    <p><strong>Sezóny:</strong> ${data.seasons ? data.seasons.join(', ') : 'N/A'}</p>
                    ${data.withoutSeason > 0 || hasInvalid ? `<p class="warning">⚠️ Nalezeny klíče bez formátu sezóny (např. "25/26")</p>` : ''}
                </div>
                `;
            }
        };
        
        res.send(`
<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <title>Diagnostika sezón</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
    <style>
        body { background: #121212; color: white; padding: 20px; }
        .container { max-width: 1200px; margin: 0 auto; }
        h1 { color: orangered; }
        .section { background: #1a1a1a; padding: 15px; margin: 10px 0;  }
        .section h3 { margin-top: 0; color: #00d4ff; }
        .warning { color: #ff4444; font-weight: bold; }
        .details { background: #0d0d0d; padding: 10px;  max-height: 200px; overflow-y: auto; }
        .details ul { margin: 0; padding-left: 20px; }
        .details li { color: #ff9999; font-size: 0.9em; }
        .btn { display: inline-block; background: orangered; color: black; padding: 10px 20px; 
               text-decoration: none;  margin-top: 20px; font-weight: bold; }
    </style>
</head>
<body>
    <div class="container">
        <h1>🔍 Diagnostika sezón v databázi</h1>
        
        ${generateSection('Týmy', results.teams, true)}
        ${generateSection('Zápasy', results.matches, true)}
        ${generateSection('Ligy', results.leagues)}
        ${generateSection('Playoff', results.playoff)}
        ${generateSection('Playoff šablony', results.playoffTemplates)}
        ${generateSection('Přestupy', results.transfers)}
        ${generateSection('Tipy na tabulky', results.tableTips)}
        ${generateSection('Bonusy týmů', results.teamBonuses)}
        ${generateSection('Status lig', results.leagueStatus)}
        
        <a href="/admin/fix-season-25-26" class="btn">Opravit týmy bez sezóny</a>
        <a href="/admin" class="btn">← Zpět na admin</a>
    </div>
</body>
</html>`);
        
    } catch (error) {
        console.error('Chyba při diagnostice:', error);
        res.status(500).send('Chyba při diagnostice: ' + escapeHtml(error.message));
    }
});

// NOVÁ ROUTA: Oprava týmů bez season - nastaví aktuální chosenSeason
router.get('/fix-teams-season', requireAdmin, async (req, res) => {
    try {
        const teams = await Teams.findAll();
        const currentSeason = await ChosenSeason.findAll();
        let fixedCount = 0;
        let alreadyHasSeason = 0;
        
        for (const team of teams) {
            if (!team.season) {
                team.season = currentSeason;
                fixedCount++;
            } else {
                alreadyHasSeason++;
            }
        }
        
        if (fixedCount > 0) {
            await Teams.replaceAll(teams);
        }
        
        await logAdminAction(req.session.user, "OPRAVA_SEZON", 
            `Nastaveno ${fixedCount} týmů na sezónu ${currentSeason}, ${alreadyHasSeason} již mělo sezónu`);
        
        res.send(`
<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <title>Oprava sezón týmů</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
    <style>
        body { background: #121212; color: white; padding: 20px; font-family: Arial, sans-serif; }
        .container { max-width: 800px; margin: 50px auto; background: #1a1a1a; padding: 30px;  }
        h1 { color: orangered; }
        .success { color: #00d4ff; font-size: 1.2em; }
        .stats { margin: 20px 0; padding: 15px; background: #0d0d0d;  }
        .btn { display: inline-block; background: orangered; color: black; padding: 10px 20px; 
               text-decoration: none;  margin-top: 20px; font-weight: bold; }
    </style>
</head>
<body>
    <div class="container">
        <h1>🔧 Oprava sezón týmů</h1>
        <p class="success">✅ Dokončeno!</p>
        <div class="stats">
            <p><strong>Aktuální sezóna:</strong> ${currentSeason}</p>
            <p><strong>Opravených týmů:</strong> ${fixedCount}</p>
            <p><strong>Týmů již se sezónou:</strong> ${alreadyHasSeason}</p>
            <p><strong>Celkem týmů:</strong> ${teams.length}</p>
        </div>
        <a href="/admin" class="btn">← Zpět na admin</a>
    </div>
</body>
</html>`);
        
        console.log(`🔧 Dokončeno: ${fixedCount} týmů nastaveno na ${currentSeason}, ${alreadyHasSeason} již mělo sezónu`);

    } catch (error) {
        console.error('Chyba při nastavování sezón:', error);
        res.status(500).send('Chyba: ' + escapeHtml(error.message));
    }
});

// ==========================================
// SPRÁVA HRÁČŮ (Players)
// ==========================================

// GET - Zobrazit soupisku týmu
router.get('/players/:teamId', requireAdmin, async (req, res) => {
    try {
        const teamId = parseInt(req.params.teamId);
        const chosenSeason = await ChosenSeason.findAll();
        const selectedSeason = req.session.adminSeason || chosenSeason;

        const teams = await Teams.findAll();
        const team = teams.find(t => t.id === teamId && t.season === selectedSeason);

        if (!team) {
            return res.status(404).send('Tým nenalezen');
        }

        // Načtení hráčů týmu pro vybranou sezónu
        const allPlayers = await Players.findAll();
        const teamPlayers = allPlayers.filter(p =>
            p.teamId === teamId &&
            p.season === selectedSeason &&
            p.liga === team.liga
        ).sort((a, b) => (a.number || 999) - (b.number || 999));

        // Stavy hráčů
        const statusColors = {
            'active': '#28a745',
            'injured': '#ffc107',
            'suspended': '#dc3545',
            'loan': '#fd7e14',
            'retired': '#6c757d'
        };

        const statusLabels = {
            'active': '🟢 Aktivní',
            'injured': '🟡 Zraněný',
            'suspended': '🔴 Suspendován',
            'loan': '🟠 Hostování',
            'retired': '⚫ Konec kariéry'
        };

        let html = `
<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>Soupiska - ${team.name}</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
    <style>
        body { background: #121212; color: white; padding: 20px; }
        .container { max-width: 1200px; margin: 0 auto; }
        .header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; }
        .player-table { width: 100%; border-collapse: collapse; background: #1a1a1a; }
        .player-table th, .player-table td { padding: 12px; text-align: left; border-bottom: 1px solid #333; }
        .player-table th { background: #2a2a2a; color: orangered; }
        .player-table tr:hover { background: #252525; }
        .status-badge { padding: 4px 8px; font-size: 0.85em; font-weight: bold; }
        .btn { display: inline-block; padding: 8px 16px; background: orangered; color: white; text-decoration: none; margin-right: 10px; }
        .btn:hover { background: #ff6633; }
        .btn-secondary { background: #444; }
        .btn-secondary:hover { background: #555; }
        .btn-danger { background: #dc3545; }
        .btn-danger:hover { background: #c82333; }
        .modal { display: none; position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.8); z-index: 1000; }
        .modal-content { background: #1a1a1a; padding: 20px; max-width: 500px; margin: 100px auto; border: 1px solid #444; }
        .form-group { margin-bottom: 15px; }
        .form-group label { display: block; margin-bottom: 5px; color: #aaa; }
        .form-group input, .form-group select, .form-group textarea { width: 100%; padding: 8px; background: #111; border: 1px solid #444; color: white; }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>👥 Soupiska: ${team.name} (${selectedSeason})</h1>
            <div>
                <a href="/admin/transfers/manage?liga=${encodeURIComponent(team.liga)}" class="btn btn-secondary">← Zpět na přestupy</a>
                <button class="btn" onclick="openAddModal()">+ Přidat hráče</button>
                <button class="btn btn-secondary" onclick="openBulkAddModal()">📋 Hromadně přidat</button>
            </div>
        </div>

        <table class="player-table">
            <thead>
                <tr>
                    <th>Číslo</th>
                    <th>Jméno</th>
                    <th>Post</th>
                    <th>Stav</th>
                    <th>Detaily</th>
                    <th>Akce</th>
                </tr>
            </thead>
            <tbody>
                ${teamPlayers.length === 0 ? '<tr><td colspan="6" style="text-align: center; color: #888;">Žádní hráči v soupisce</td></tr>' : ''}
                ${teamPlayers.map(player => `
                    <tr>
                        <td><strong>${player.number || '-'}</strong></td>
                        <td>${player.name}</td>
                        <td>${player.position || '-'}</td>
                        <td style="text-align: center;"><span class="status-badge" style="background: ${statusColors[player.status] || '#888'}; color: white;">${statusLabels[player.status] || player.status}</span></td>
                        <td style="color: #888; font-size: 0.9em;">${player.statusDetails || '-'}</td>
                        <td>
                            <button class="btn btn-secondary" style="padding: 4px 8px; font-size: 0.85em;" onclick="openEditModal('${player._id}')">✏️</button>
                            <button class="btn btn-secondary" style="padding: 4px 8px; font-size: 0.85em;" onclick="openTransferModal('${player._id}', '${player.name}')">🔄 Přestup</button>
                            ${player.status === 'loan' ? `<button class="btn btn-warning" style="padding: 4px 8px; font-size: 0.85em;" onclick="endLoan('${player._id}')">🏠 Ukončit hostování</button>` : ''}
                            <button class="btn btn-danger" style="padding: 4px 8px; font-size: 0.85em;" onclick="deletePlayer('${player._id}')">🗑️</button>
                        </td>
                    </tr>
                `).join('')}
            </tbody>
        </table>
    </div>

    <!-- Modal pro přidání/editaci hráče -->
    <div id="playerModal" class="modal">
        <div class="modal-content">
            <h2 id="modalTitle" style="color: orangered; margin-bottom: 15px;">Přidat hráče</h2>
            <form id="playerForm">
                <input type="hidden" id="playerId">
                <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                <div class="form-group">
                    <label>Jméno hráče *</label>
                    <input type="text" name="name" required>
                </div>
                <div class="form-group">
                    <label>Číslo dresu</label>
                    <input type="number" name="number" min="0" max="99">
                </div>
                <div class="form-group">
                    <label>Post</label>
                    <select name="position">
                        <option value="">-- Vyberte --</option>
                        <option value="Útočník">Útočník</option>
                        <option value="Obránce">Obránce</option>
                        <option value="Brankář">Brankář</option>
                        <option value="Centr">Centr</option>
                        <option value="Křídlo">Křídlo</option>
                        <option value="Jiné">Jiné</option>
                    </select>
                </div>
                <div class="form-group">
                    <label>Stav</label>
                    <select name="status">
                        <option value="active">🟢 Aktivní</option>
                        <option value="injured">🟡 Zraněný</option>
                        <option value="suspended">🔴 Suspendován</option>
                        <option value="loan">🟠 Hostování</option>
                        <option value="retired">⚫ Konec kariéry</option>
                    </select>
                </div>
                <div class="form-group">
                    <label>Detaily stavu (nepovinné)</label>
                    <textarea name="statusDetails" rows="2" placeholder="např. zraněno koleno, do 3 týdnů"></textarea>
                </div>
                <div style="display: flex; gap: 10px; margin-top: 20px;">
                    <button type="submit" class="btn">Uložit</button>
                    <button type="button" class="btn btn-secondary" onclick="closeModal()">Zrušit</button>
                </div>
            </form>
        </div>
    </div>

    <!-- Modal pro přestup hráče -->
    <div id="transferModal" class="modal">
        <div class="modal-content">
            <h2 style="color: orangered; margin-bottom: 15px;">🔄 Přestup hráče</h2>
            <form id="transferForm">
                <input type="hidden" id="transferPlayerId">
                <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                <div class="form-group">
                    <label>Hráč</label>
                    <input type="text" id="transferPlayerName" readonly style="background: #333;">
                </div>
                <div class="form-group">
                    <label>Z týmu</label>
                    <input type="text" value="${team.name}" readonly style="background: #333;">
                </div>
                <div class="form-group">
                    <label>Typ akce *</label>
                    <select name="transferType" id="transferType" onchange="toggleTransferOptions()">
                        <option value="permanent">Trvalý přestup</option>
                        <option value="loan">Hostování</option>
                        <option value="retired">Konec kariéry</option>
                        <option value="other">Jiný tým (mimo ligu)</option>
                    </select>
                </div>
                <div class="form-group" id="toTeamGroup">
                    <label>Do týmu *</label>
                    <select name="toTeamId" id="toTeamId">
                        <option value="">-- Vyberte cílový tým --</option>
                        ${teams.filter(t => t.id !== teamId && t.season === selectedSeason)
                            .sort((a, b) => a.liga.localeCompare(b.liga) || a.name.localeCompare(b.name))
                            .map(t =>
                            `<option value="${t.id}">${t.name} (${t.liga})</option>`
                        ).join('')}
                    </select>
                </div>
                <div class="form-group" id="otherTeamGroup" style="display: none;">
                    <label>Název týmu *</label>
                    <input type="text" name="otherTeamName" placeholder="Např. HC Kometa Brno, NHL tým, atd.">
                </div>
                <div style="display: flex; gap: 10px; margin-top: 20px;">
                    <button type="submit" class="btn">Provést přestup</button>
                    <button type="button" class="btn btn-secondary" onclick="closeTransferModal()">Zrušit</button>
                </div>
            </form>
        </div>
    </div>

    <!-- Modal pro hromadné přidání hráčů -->
    <div id="bulkAddModal" class="modal">
        <div class="modal-content" style="max-width: 600px;">
            <h2 style="color: orangered; margin-bottom: 15px;">📋 Hromadně přidat hráče</h2>
            <form id="bulkAddForm">
                <input type="hidden" name="_csrf" value="${req.session.csrfToken || ''}">
                <div class="form-group">
                    <label>Seznam hráčů (každý na nový řádek, formát: Jméno nebo Jméno,Post nebo Jméno,Post,Číslo)</label>
                    <textarea name="players" rows="15" placeholder="Jan Novák,Útočník,68
Petr Svoboda,Obránce,12
Tomáš Dvořák,Útočník
Martin Černý,Brankář,30"></textarea>
                </div>
                <div class="form-group">
                    <label>Výchozí post (pokud není uveden)</label>
                    <select name="defaultPosition">
                        <option value="">-- Vyberte --</option>
                        <option value="Útočník">Útočník</option>
                        <option value="Obránce">Obránce</option>
                        <option value="Brankář">Brankář</option>
                        <option value="Centr">Centr</option>
                        <option value="Křídlo">Křídlo</option>
                        <option value="Jiné">Jiné</option>
                    </select>
                </div>
                <div style="display: flex; gap: 10px; margin-top: 20px;">
                    <button type="submit" class="btn">Přidat hráče</button>
                    <button type="button" class="btn btn-secondary" onclick="closeBulkAddModal()">Zrušit</button>
                </div>
            </form>
        </div>
    </div>

    <script>
        function toggleTransferOptions() {
            const transferType = document.getElementById('transferType').value;
            const toTeamGroup = document.getElementById('toTeamGroup');
            const otherTeamGroup = document.getElementById('otherTeamGroup');
            const toTeamId = document.getElementById('toTeamId');

            if (transferType === 'other') {
                toTeamGroup.style.display = 'none';
                toTeamId.required = false;
                otherTeamGroup.style.display = 'block';
            } else if (transferType === 'retired') {
                toTeamGroup.style.display = 'none';
                toTeamId.required = false;
                otherTeamGroup.style.display = 'none';
            } else {
                toTeamGroup.style.display = 'block';
                toTeamId.required = true;
                otherTeamGroup.style.display = 'none';
            }
        }

        function openAddModal() {
            document.getElementById('modalTitle').textContent = 'Přidat hráče';
            document.getElementById('playerForm').reset();
            document.getElementById('playerId').value = '';
            document.getElementById('playerModal').style.display = 'block';
        }

        function openEditModal(playerId) {
            document.getElementById('modalTitle').textContent = 'Upravit hráče';
            document.getElementById('playerId').value = playerId;
            // Načíst data hráče
            fetch('/admin/api/player/' + playerId)
                .then(res => res.json())
                .then(data => {
                    console.log('Načtená data hráče:', data);
                    if (!data || data.error) {
                        alert('Chyba: ' + (data.error || 'Neznámá chyba'));
                        return;
                    }
                    document.querySelector('[name="name"]').value = data.name || '';
                    document.querySelector('[name="number"]').value = data.number || '';
                    document.querySelector('[name="position"]').value = data.position || '';
                    document.querySelector('[name="status"]').value = data.status || 'active';
                    document.querySelector('[name="statusDetails"]').value = data.statusDetails || '';
                    document.getElementById('playerModal').style.display = 'block';
                })
                .catch(err => {
                    console.error('Chyba při načítání hráče:', err);
                    alert('Chyba při načítání dat hráče: ' + err.message);
                });
        }

        function closeModal() {
            document.getElementById('playerModal').style.display = 'none';
        }

        function openTransferModal(playerId, playerName) {
            document.getElementById('transferPlayerId').value = playerId;
            document.getElementById('transferPlayerName').value = playerName;
            document.getElementById('transferModal').style.display = 'block';
        }

        function closeTransferModal() {
            document.getElementById('transferModal').style.display = 'none';
        }

        function openBulkAddModal() {
            document.getElementById('bulkAddModal').style.display = 'block';
        }

        function closeBulkAddModal() {
            document.getElementById('bulkAddModal').style.display = 'none';
        }

        function deletePlayer(playerId) {
            if (confirm('Opravdu smazat tohoto hráče?')) {
                fetch('/admin/players/' + playerId, {
                    method: 'DELETE',
                    headers: {
                        'Content-Type': 'application/json',
                        'x-csrf-token': '${req.session.csrfToken || ''}'
                    }
                })
                    .then(res => {
                        if (!res.ok) {
                            return res.json().then(err => {
                                alert('Chyba při mazání: ' + (err.error || 'Neznámá chyba'));
                                console.error('Delete error:', err);
                            });
                        }
                        location.reload();
                    })
                    .catch(err => {
                        alert('Chyba při mazání: ' + err.message);
                        console.error('Delete error:', err);
                    });
            }
        }

        function endLoan(playerId) {
            if (confirm('Opravdu ukončit hostování tohoto hráče?')) {
                fetch('/admin/players/end-loan/' + playerId, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'x-csrf-token': '${req.session.csrfToken || ''}'
                    },
                    body: JSON.stringify({ _csrf: '${req.session.csrfToken || ''}' })
                })
                    .then(res => {
                        if (!res.ok) {
                            return res.json().then(err => {
                                alert('Chyba při ukončování hostování: ' + (err.error || 'Neznámá chyba'));
                                console.error('End loan error:', err);
                            });
                        }
                        location.reload();
                    })
                    .catch(err => {
                        alert('Chyba při ukončování hostování: ' + err.message);
                        console.error('End loan error:', err);
                    });
            }
        }

        document.getElementById('playerForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const playerId = document.getElementById('playerId').value;
            const formData = new FormData(e.target);
            const data = Object.fromEntries(formData);
            data.teamId = ${teamId};
            data.season = '${selectedSeason}';
            data.liga = '${team.liga}';

            const url = playerId ? '/admin/players/' + playerId : '/admin/players';
            const method = playerId ? 'PUT' : 'POST';

            try {
                const res = await fetch(url, {
                    method: method,
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data)
                });

                const result = await res.json();

                if (res.ok) {
                    closeModal();
                    location.reload();
                } else {
                    alert('Chyba při ukládání: ' + (result.error || 'Neznámá chyba'));
                }
            } catch (error) {
                console.error('Chyba při ukládání:', error);
                alert('Chyba při ukládání: ' + error.message);
            }
        });

        document.getElementById('bulkAddForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const formData = new FormData(e.target);
            const data = Object.fromEntries(formData);
            data.teamId = ${teamId};
            data.season = '${selectedSeason}';
            data.liga = '${team.liga}';

            try {
                const res = await fetch('/admin/players/bulk', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data)
                });

                const result = await res.json();

                if (res.ok) {
                    alert('Přidáno ' + result.added + ' hráčů');
                    closeBulkAddModal();
                    location.reload();
                } else {
                    alert('Chyba při hromadném přidávání: ' + (result.error || 'Neznámá chyba'));
                }
            } catch (error) {
                console.error('Chyba při hromadném přidávání:', error);
                alert('Chyba při hromadném přidávání: ' + error.message);
            }
        });

        document.getElementById('transferForm').addEventListener('submit', async (e) => {
            e.preventDefault();
            const formData = new FormData(e.target);
            const data = Object.fromEntries(formData);
            data.playerId = document.getElementById('transferPlayerId').value;

            try {
                const res = await fetch('/admin/players/transfer', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'x-csrf-token': '${req.session.csrfToken || ''}'
                    },
                    body: JSON.stringify(data)
                });

                const result = await res.json();

                if (res.ok) {
                    closeTransferModal();
                    alert('Přestup proveden a zapsán do přestupů!');
                    location.reload();
                } else {
                    alert('Chyba při přestupu: ' + (result.error || 'Neznámá chyba'));
                }
            } catch (error) {
                console.error('Chyba při přestupu:', error);
                alert('Chyba při přestupu: ' + error.message);
            }
        });
    </script>
</body>
</html>`;

        res.send(html);
    } catch (error) {
        console.error('Chyba při načítání soupisky:', error);
        res.status(500).send('Chyba: ' + escapeHtml(error.message));
    }
});

// POST - Přidat hráče
router.post('/players', express.json(), requireAdmin, async (req, res) => {
    try {
        const { name, number, position, status, statusDetails, teamId, season, liga, _csrf } = req.body;

        if (!_csrf || _csrf !== req.session.csrfToken) {
            return res.status(403).json({ error: 'Neplatný CSRF token' });
        }

        if (!name || !teamId || !season || !liga) {
            return res.status(400).json({ error: 'Chybí povinná pole' });
        }

        const newPlayer = {
            name,
            number: number ? parseInt(number) : null,
            position: position || null,
            status: status || 'active',
            statusDetails: statusDetails || null,
            teamId: parseInt(teamId),
            season,
            liga,
            createdAt: new Date(),
            updatedAt: new Date()
        };

        await Players.insertOne(newPlayer);
        await logAdminAction(req.session.user, "HRÁČ_PŘIDAT", `Přidán hráč ${name} do týmu ${teamId}`);

        res.json({ success: true, player: newPlayer });
    } catch (error) {
        console.error('Chyba při přidávání hráče:', error);
        res.status(500).json({ error: 'Chyba serveru: ' + error.message });
    }
});

// POST - Hromadně přidat hráče
router.post('/players/bulk', express.json(), requireAdmin, async (req, res) => {
    try {
        const { players, defaultPosition, teamId, season, liga, _csrf } = req.body;

        if (!_csrf || _csrf !== req.session.csrfToken) {
            return res.status(403).json({ error: 'Neplatný CSRF token' });
        }

        if (!players || !teamId || !season || !liga) {
            return res.status(400).json({ error: 'Chybí povinná pole' });
        }

        // Valid positions
        const validPositions = ['Útočník', 'Obránce', 'Brankář', 'Centr', 'Křídlo', 'Jiné'];

        // Parse players text - each line: "Name" or "Name,Position" or "Name,Position,Number"
        const lines = players.split('\n').map(line => line.trim()).filter(line => line.length > 0);
        const playersToAdd = [];
        const errors = [];

        for (const line of lines) {
            const parts = line.split(',').map(p => p.trim());
            const name = parts[0];
            let position = parts[1] || defaultPosition || null;
            let number = parts[2] ? parseInt(parts[2]) : null;

            if (!name) {
                continue;
            }

            // Validate position
            if (position && !validPositions.includes(position)) {
                errors.push(`Neplatný post "${position}" pro hráče "${name}". Platné posty: ${validPositions.join(', ')}`);
                continue;
            }

            // Validate number
            if (number !== null && (isNaN(number) || number < 0 || number > 99)) {
                errors.push(`Neplatné číslo "${parts[2]}" pro hráče "${name}". Číslo musí být 0-99.`);
                continue;
            }

            playersToAdd.push({
                name,
                number: number || null,
                position: position || null,
                status: 'active',
                statusDetails: null,
                teamId: parseInt(teamId),
                season,
                liga,
                createdAt: new Date(),
                updatedAt: new Date()
            });
        }

        if (errors.length > 0) {
            return res.status(400).json({ error: 'Chyby při parsování: ' + errors.join('; ') });
        }

        if (playersToAdd.length === 0) {
            return res.status(400).json({ error: 'Žádní hráči k přidání' });
        }

        // Insert all players
        for (const player of playersToAdd) {
            await Players.insertOne(player);
        }

        await logAdminAction(req.session.user, "HRÁČI_HROMADNĚ_PŘIDAT", `Hromadně přidáno ${playersToAdd.length} hráčů do týmu ${teamId}`);

        res.json({ success: true, added: playersToAdd.length, players: playersToAdd });
    } catch (error) {
        console.error('Chyba při hromadném přidávání hráčů:', error);
        res.status(500).json({ error: 'Chyba serveru: ' + error.message });
    }
});

// PUT - Upravit hráče
router.put('/players/:id', express.json(), requireAdmin, async (req, res) => {
    try {
        const playerId = req.params.id;
        const { name, number, position, status, statusDetails, _csrf } = req.body;

        if (!_csrf || _csrf !== req.session.csrfToken) {
            return res.status(403).json({ error: 'Neplatný CSRF token' });
        }

        // Nejprve najít hráče, abychom získali linkedPlayerId
        const existingPlayer = await Players.findOne(playerId);
        if (!existingPlayer) {
            return res.status(404).json({ error: 'Hráč nenalezen' });
        }

        const updateData = {
            name,
            number: number ? parseInt(number) : null,
            position: position || null,
            status: status || 'active',
            statusDetails: statusDetails || null,
            updatedAt: new Date()
        };

        let updated;
        try {
            updated = await Players.updateOne({ _id: new ObjectId(playerId) }, updateData);
        } catch (e) {
            // Fallback - najít hráče a aktualizovat jiným způsobem
            const allPlayers = await Players.findAll();
            const playerIndex = allPlayers.findIndex(p => String(p._id) === String(playerId));
            if (playerIndex !== -1) {
                const player = allPlayers[playerIndex];
                Object.assign(player, updateData);
                await Players.replaceAll(allPlayers);
                updated = player;
            }
        }

        // Pokud má propojeného hráče, aktualizovat ho (jen jméno, číslo, pozice)
        if (existingPlayer.linkedPlayerId) {
            const linkedUpdateData = {
                name,
                number: number ? parseInt(number) : null,
                position: position || null,
                updatedAt: new Date()
            };
            try {
                await Players.updateOne({ _id: new ObjectId(existingPlayer.linkedPlayerId) }, linkedUpdateData);
            } catch (e) {
                console.error('Chyba při aktualizaci propojeného hráče:', e);
            }
        }

        // Pokud updateOne vrátil null, zkusíme fallback
        if (!updated) {
            const allPlayers = await Players.findAll();
            const playerIndex = allPlayers.findIndex(p => String(p._id) === String(playerId));
            if (playerIndex !== -1) {
                const player = allPlayers[playerIndex];
                Object.assign(player, updateData);
                await Players.replaceAll(allPlayers);
                updated = player;
            }
        }

        if (!updated) {
            return res.status(404).json({ error: 'Hráč nenalezen' });
        }

        await logAdminAction(req.session.user, "HRÁČ_UPRAVIT", `Upraven hráč ${name}`);

        res.json({ success: true, player: updated });
    } catch (error) {
        console.error('Chyba při úpravě hráče:', error);
        res.status(500).json({ error: 'Chyba serveru: ' + error.message });
    }
});

// DELETE - Smazat hráče
router.delete('/players/:id', requireAdmin, async (req, res) => {
    try {
        const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
        if (!csrfToken || csrfToken !== req.session.csrfToken) {
            return res.status(403).json({ error: 'Neplatný CSRF token' });
        }

        const playerId = req.params.id;

        // Nejprve najít hráče, abychom získali linkedPlayerId
        const player = await Players.findOne(playerId);
        if (!player) {
            return res.status(404).json({ error: 'Hráč nenalezen' });
        }

        // Pokud má propojeného hráče, smazat ho
        if (player.linkedPlayerId) {
            try {
                await Players.deleteOne(player.linkedPlayerId);
            } catch (e) {
                console.error('Chyba při mazání propojeného hráče:', e);
            }
        }

        // Smazat původního hráče
        const deleted = await Players.deleteOne(playerId);

        if (!deleted) {
            return res.status(404).json({ error: 'Hráč nenalezen' });
        }

        await logAdminAction(req.session.user, "HRÁČ_SMAZAT", `Smazán hráč ${deleted.name}`);

        res.json({ success: true });
    } catch (error) {
        console.error('Chyba při mazání hráče:', error);
        res.status(500).json({ error: 'Chyba serveru: ' + error.message });
    }
});

// POST - Přestup hráče (s automatickým zápisem do přestupů)
router.post('/players/transfer', express.json(), requireAdmin, async (req, res) => {
    try {
        const { playerId, toTeamId, transferType, otherTeamName, _csrf } = req.body;

        if (!_csrf || _csrf !== req.session.csrfToken) {
            return res.status(403).json({ error: 'Neplatný CSRF token' });
        }

        // Načíst hráče - zkusíme najít přes _id s ObjectId konverzí
        const { ObjectId } = require('mongodb');
        let player;

        try {
            player = await Players.findOne({ _id: new ObjectId(playerId) });
        } catch (e) {
            console.error('Chyba při hledání hráče:', e);
        }

        if (!player) {
            // Fallback - zkusíme najít přes všechny hráče a porovnat string _id
            const allPlayers = await Players.findAll();
            player = allPlayers.find(p => String(p._id) === String(playerId));
        }

        if (!player) {
            return res.status(404).json({ error: 'Hráč nenalezen, playerId: ' + playerId });
        }

        const fromTeamId = player.teamId;
        const fromTeam = (await Teams.findAll()).find(t => t.id === fromTeamId);

        if (!fromTeam) {
            return res.status(404).json({ error: 'Původní tým nenalezen' });
        }

        // Zpracování podle typu akce
        if (transferType === 'retired') {
            // Konec kariéry - změnit status a zapsat do přestupů
            player.status = 'retired';
            player.statusDetails = 'Konec kariéry';
            player.updatedAt = new Date();

            // Aktualizovat hráče
            try {
                await Players.updateOne({ _id: new ObjectId(playerId) }, player);
            } catch (e) {
                const allPlayers = await Players.findAll();
                const playerIndex = allPlayers.findIndex(p => String(p._id) === String(playerId));
                if (playerIndex !== -1) {
                    allPlayers[playerIndex] = player;
                    await Players.replaceAll(allPlayers);
                }
            }

            // Zapsat do přestupů (pouze jako odchod)
            let transfersData = await Transfers.findAll();
            if (!transfersData || Object.keys(transfersData).length === 0) transfersData = {};

            const season = player.season;
            const liga = player.liga;

            if (!transfersData[season]) transfersData[season] = {};
            if (!transfersData[season][liga]) transfersData[season][liga] = {};

            const fromTeamStr = String(fromTeamId);

            if (!transfersData[season][liga][fromTeamStr]) {
                transfersData[season][liga][fromTeamStr] = { specIn: [], specOut: [], confIn: [], confOut: [] };
            }

            // Přidat do confOut
            if (!transfersData[season][liga][fromTeamStr].confOut.includes(player.name)) {
                transfersData[season][liga][fromTeamStr].confOut.push(player.name);
            }

            await Transfers.replaceAll(transfersData);

            await logAdminAction(req.session.user, "HRÁČ_KONEC_KARIÉRY", `Hráč ${player.name} ukončil kariéru`);
            return res.json({ success: true, message: 'Hráč byl označen jako konec kariéry' });
        }

        if (transferType === 'other') {
            // Jiný tým mimo ligu - smazat hráče a zapsat do přestupů
            if (!otherTeamName || otherTeamName.trim() === '') {
                return res.status(400).json({ error: 'Název týmu je povinný' });
            }

            // Smazat hráče ze soupisky
            const deleted = await Players.deleteOne(playerId);
            if (!deleted) {
                return res.status(404).json({ error: 'Hráč nenalezen' });
            }

            // Zapsat do přestupů (pouze jako odchod)
            let transfersData = await Transfers.findAll();
            if (!transfersData || Object.keys(transfersData).length === 0) transfersData = {};

            const season = player.season;
            const liga = player.liga;

            if (!transfersData[season]) transfersData[season] = {};
            if (!transfersData[season][liga]) transfersData[season][liga] = {};

            const fromTeamStr = String(fromTeamId);

            if (!transfersData[season][liga][fromTeamStr]) {
                transfersData[season][liga][fromTeamStr] = { specIn: [], specOut: [], confIn: [], confOut: [] };
            }

            // Přidat do confOut
            if (!transfersData[season][liga][fromTeamStr].confOut.includes(player.name)) {
                transfersData[season][liga][fromTeamStr].confOut.push(player.name);
            }

            await Transfers.replaceAll(transfersData);

            await logAdminAction(req.session.user, "HRÁČ_PŘESTUP_JINÝ", `Hráč ${player.name} přestoupil do ${otherTeamName.trim()}`);
            return res.json({ success: true, message: `Hráč přestoupil do ${otherTeamName.trim()}` });
        }

        // Standardní přestup/hostování
        const toTeamIdNum = parseInt(toTeamId);
        const toTeam = (await Teams.findAll()).find(t => t.id === toTeamIdNum);

        if (!toTeam) {
            return res.status(404).json({ error: 'Cílový tým nenalezen' });
        }

        // Rozlišení mezi trvalým přestupem a hostováním
        if (transferType === 'loan') {
            // Hostování - hráč v původním týmu má stav hostování, vytvoříme kopii pro cílový tým
            player.status = 'loan';
            player.statusDetails = `Hostuje do ${toTeam.name}`;
            player.updatedAt = new Date();

            try {
                await Players.updateOne({ _id: new ObjectId(playerId) }, player);
            } catch (e) {
                const allPlayers = await Players.findAll();
                const playerIndex = allPlayers.findIndex(p => String(p._id) === String(playerId));
                if (playerIndex !== -1) {
                    allPlayers[playerIndex] = player;
                    await Players.replaceAll(allPlayers);
                }
            }

            // Vytvořit kopii hráče pro cílový tým
            const loanPlayer = {
                ...player,
                _id: undefined, // Nové _id se vygeneruje automaticky
                teamId: toTeamIdNum,
                status: 'active',
                statusDetails: `Hostování z ${fromTeam.name}`,
                linkedPlayerId: playerId, // Propojení s původním hráčem
                updatedAt: new Date()
            };

            const insertedLoanPlayer = await Players.insertOne(loanPlayer);

            // Aktualizovat původního hráče s propojením na kopii
            player.linkedPlayerId = String(insertedLoanPlayer._id);
            try {
                await Players.updateOne({ _id: new ObjectId(playerId) }, player);
            } catch (e) {
                const allPlayers = await Players.findAll();
                const playerIndex = allPlayers.findIndex(p => String(p._id) === String(playerId));
                if (playerIndex !== -1) {
                    allPlayers[playerIndex] = player;
                    await Players.replaceAll(allPlayers);
                }
            }
        } else {
            // Trvalý přestup - smazat hráče ze soupisky
            const deleted = await Players.deleteOne(playerId);
            if (!deleted) {
                return res.status(404).json({ error: 'Hráč nenalezen' });
            }
        }

        // Zapsat do přestupů
        let transfersData = await Transfers.findAll();
        if (!transfersData || Object.keys(transfersData).length === 0) transfersData = {};

        const season = player.season;
        const liga = player.liga;

        if (!transfersData[season]) transfersData[season] = {};
        if (!transfersData[season][liga]) transfersData[season][liga] = {};

        const fromTeamStr = String(fromTeamId);
        const toTeamStr = String(toTeamIdNum);

        if (!transfersData[season][liga][fromTeamStr]) {
            transfersData[season][liga][fromTeamStr] = { specIn: [], specOut: [], confIn: [], confOut: [] };
        }
        if (!transfersData[season][liga][toTeamStr]) {
            transfersData[season][liga][toTeamStr] = { specIn: [], specOut: [], confIn: [], confOut: [] };
        }

        // Všechny přestupy používají confIn/confOut
        const playerName = transferType === 'loan' ? `${player.name} (loan)` : player.name;

        // Kontrola duplicity v confOut
        if (!transfersData[season][liga][fromTeamStr].confOut.includes(playerName)) {
            transfersData[season][liga][fromTeamStr].confOut.push(playerName);
        }

        // Kontrola duplicity v confIn
        if (!transfersData[season][liga][toTeamStr].confIn.includes(playerName)) {
            transfersData[season][liga][toTeamStr].confIn.push(playerName);
        }

        await Transfers.replaceAll(transfersData);

        await logAdminAction(req.session.user, "HRÁČ_PŘESTUP", `Přestup hráče ${player.name} z ${fromTeam.name} do ${toTeam.name}`);

        res.json({ success: true, message: 'Přestup proveden' });
    } catch (error) {
        console.error('Chyba při přestupu hráče:', error);
        res.status(500).json({ error: 'Chyba serveru: ' + error.message });
    }
});

// POST - Ukončit hostování
router.post('/players/end-loan/:id', express.json(), requireAdmin, async (req, res) => {
    try {
        const playerId = req.params.id;
        const { _csrf } = req.body;

        if (!_csrf || _csrf !== req.session.csrfToken) {
            return res.status(403).json({ error: 'Neplatný CSRF token' });
        }

        // Najít hráče
        const player = await Players.findOne(playerId);
        if (!player) {
            return res.status(404).json({ error: 'Hráč nenalezen' });
        }

        // Pokud nemá propojeného hráče, není to hostování
        if (!player.linkedPlayerId) {
            return res.status(400).json({ error: 'Hráč není na hostování' });
        }

        // Smazat kopii hráče v cílovém týmu
        try {
            await Players.deleteOne(player.linkedPlayerId);
        } catch (e) {
            console.error('Chyba při mazání kopie hráče:', e);
        }

        // Vrátit původnímu hráči status aktivní
        player.status = 'active';
        player.statusDetails = null;
        player.linkedPlayerId = null;
        player.updatedAt = new Date();

        try {
            await Players.updateOne({ _id: new ObjectId(playerId) }, player);
        } catch (e) {
            const allPlayers = await Players.findAll();
            const playerIndex = allPlayers.findIndex(p => String(p._id) === String(playerId));
            if (playerIndex !== -1) {
                allPlayers[playerIndex] = player;
                await Players.replaceAll(allPlayers);
            }
        }

        await logAdminAction(req.session.user, "HRÁČ_KONEC_HOSTOVÁNÍ", `Ukončeno hostování hráče ${player.name}`);

        res.json({ success: true, message: 'Hostování ukončeno' });
    } catch (error) {
        console.error('Chyba při ukončování hostování:', error);
        res.status(500).json({ error: 'Chyba serveru: ' + error.message });
    }
});

// API endpoint pro získání hráče (pro AJAX)
router.get('/api/player/:id', requireAdmin, async (req, res) => {
    try {
        const playerId = req.params.id;
        let player;

        // Zkusíme najít přes všechny hráče - tohle by mělo fungovat spolehlivě
        const allPlayers = await Players.findAll();
        let playersArray = allPlayers;
        if (!Array.isArray(allPlayers)) {
            // Možná to vrací objekt s klíčem 'players'
            if (allPlayers.players && Array.isArray(allPlayers.players)) {
                playersArray = allPlayers.players;
            }
        }

        player = playersArray.find(p => String(p._id) === String(playerId));

        if (!player) {
            return res.status(404).json({ error: 'Hráč nenalezen' });
        }

        res.json(player);
    } catch (error) {
        console.error('Chyba při načítání hráče:', error);
        res.status(500).json({ error: 'Chyba serveru' });
    }
});

// ==========================================
// AUDIT LOG - PROHLÍŽENÍ LOGŮ AKCÍ
// ==========================================
router.get('/audit-log', requireAdmin, async (req, res) => {
    try {
        require('../models/AuditLog');
        const { AuditLogs } = require('../utils/mongoDataAccess');

        // Filtry z query parametrů
        const { username, action, entity, limit = '100', showUserLogs = 'false', showResolved = 'false' } = req.query;

        let logs = await AuditLogs.findAll();

        // Seřadit podle data (nejnovější nahoře)
        logs = logs.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

        // Defaultně skrýt user logy, pokud není checkbox zaškrtnut
        if (showUserLogs !== 'true') {
            logs = logs.filter(log => log.userRole === 'admin');
        }

        // Defaultně skrýt vyřešené critical logy, pokud není checkbox zaškrtnut
        if (showResolved !== 'true') {
            logs = logs.filter(log => !log.resolved);
        }

        // Aplikovat filtry
        if (username) {
            logs = logs.filter(log => log.username === username);
        }
        if (action) {
            logs = logs.filter(log => log.action === action);
        }
        if (entity) {
            logs = logs.filter(log => log.entity === entity);
        }

        // Limit
        logs = logs.slice(0, parseInt(limit));

        // Získat unikátní hodnoty pro filtry
        const allLogs = await AuditLogs.findAll();
        const usernames = [...new Set(allLogs.map(log => log.username))].sort();
        const actions = [...new Set(allLogs.map(log => log.action))].sort();
        const entities = [...new Set(allLogs.map(log => log.entity))].sort();

        let html = `<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Audit Log - Admin</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
    <style>
        .audit-log-container {
            padding: 20px;
            max-width: 1400px;
            margin: 0 auto;
        }
        .audit-filters {
            background: rgba(0, 212, 255, 0.1);
            padding: 20px;
            border-radius: 8px;
            margin-bottom: 20px;
            border: 1px solid #00d4ff;
        }
        .audit-filters form {
            display: flex;
            gap: 15px;
            flex-wrap: wrap;
            align-items: flex-end;
        }
        .audit-filters .form-group {
            flex: 1;
            min-width: 150px;
        }
        .audit-filters label {
            color: #aaa;
            font-size: 0.9em;
            display: block;
            margin-bottom: 5px;
        }
        .audit-filters select, .audit-filters input {
            width: 100%;
            padding: 8px;
            background: #222;
            color: white;
            border: 1px solid #444;
            border-radius: 4px;
        }
        .audit-filters button {
            padding: 8px 20px;
            background: #00d4ff;
            color: #000;
            border: none;
            border-radius: 4px;
            cursor: pointer;
            font-weight: bold;
        }
        .audit-table {
            width: 100%;
            border-collapse: collapse;
            background: #1a1a1a;
            border-radius: 8px;
            overflow: hidden;
        }
        .audit-table th, .audit-table td {
            padding: 12px;
            text-align: left;
            border-bottom: 1px solid #333;
        }
        .audit-table th {
            background: #222;
            color: #00d4ff;
            font-weight: bold;
        }
        .audit-table tr:hover {
            background: #252525;
        }
        .audit-table .timestamp {
            color: #888;
            font-size: 0.85em;
            min-width: 150px;
        }
        .audit-table .username {
            color: #ffd700;
            font-weight: bold;
            min-width: 120px;
        }
        .audit-table .action {
            color: #00d4ff;
            font-weight: bold;
            min-width: 100px;
        }
        .audit-table .entity {
            color: #ff4500;
            min-width: 100px;
        }
        .audit-table .details {
            color: #aaa;
            font-size: 0.9em;
            max-width: 400px;
            word-break: break-word;
        }
        .audit-table .ip {
            color: #666;
            font-size: 0.85em;
            min-width: 120px;
        }
        .action-badge {
            display: inline-block;
            padding: 2px 8px;
            border-radius: 4px;
            font-size: 0.8em;
            font-weight: bold;
        }
        .action-create { background: #28a745; color: white; }
        .action-update { background: #ffc107; color: black; }
        .action-delete { background: #dc3545; color: white; }
        .action-login { background: #17a2b8; color: white; }
        .action-logout { background: #6c757d; color: white; }
        .action-default { background: #444; color: white; }
        .severity-badge {
            display: inline-block;
            padding: 2px 8px;
            border-radius: 4px;
            font-size: 0.8em;
            font-weight: bold;
        }
        .severity-info { background: #17a2b8; color: white; }
        .severity-warning { background: #ffc107; color: black; }
        .severity-error { background: #dc3545; color: white; }
        .severity-critical { background: #721c24; color: white; }
    </style>
    <script>
        async function resolveLog(logId) {
            if (!confirm('Opravdu chceš označit tento critical error jako vyřešený?')) {
                return;
            }
            
            try {
                const response = await fetch('/admin/audit-log/' + logId + '/resolve', {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                    }
                });
                
                if (response.ok) {
                    location.reload();
                } else {
                    alert('Chyba při označování logu jako vyřešený');
                }
            } catch (error) {
                console.error('Chyba:', error);
                alert('Chyba při označování logu jako vyřešený');
            }
        }
    </script>
</head>
<body class="admin-panel">
    <div class="audit-log-container">
        <h1 style="color: #00d4ff; margin-bottom: 20px;">📋 Audit Log</h1>
        
        <div class="audit-filters">
            <form method="GET">
                <div class="form-group">
                    <label>Uživatel:</label>
                    <select name="username">
                        <option value="">Všichni</option>
                        ${usernames.map(u => `<option value="${u}" ${username === u ? 'selected' : ''}>${u}</option>`).join('')}
                    </select>
                </div>
                <div class="form-group">
                    <label>Akce:</label>
                    <select name="action">
                        <option value="">Všechny</option>
                        ${actions.map(a => `<option value="${a}" ${action === a ? 'selected' : ''}>${a}</option>`).join('')}
                    </select>
                </div>
                <div class="form-group">
                    <label>Entita:</label>
                    <select name="entity">
                        <option value="">Všechny</option>
                        ${entities.map(e => `<option value="${e}" ${entity === e ? 'selected' : ''}>${e}</option>`).join('')}
                    </select>
                </div>
                <div class="form-group">
                    <label>Limit:</label>
                    <select name="limit">
                        <option value="50" ${limit === '50' ? 'selected' : ''}>50</option>
                        <option value="100" ${limit === '100' ? 'selected' : ''}>100</option>
                        <option value="500" ${limit === '500' ? 'selected' : ''}>500</option>
                        <option value="1000" ${limit === '1000' ? 'selected' : ''}>1000</option>
                    </select>
                </div>
                <div class="form-group" style="flex: 0; min-width: auto; margin-bottom: 0;">
                    <label style="display: flex; align-items: center; gap: 5px; margin-bottom: 0;">
                        <input type="checkbox" name="showUserLogs" value="true" ${showUserLogs === 'true' ? 'checked' : ''} style="width: auto; margin: 0;">
                        Zobrazit user logy
                    </label>
                </div>
                <div class="form-group" style="flex: 0; min-width: auto; margin-bottom: 0;">
                    <label style="display: flex; align-items: center; gap: 5px; margin-bottom: 0;">
                        <input type="checkbox" name="showResolved" value="true" ${showResolved === 'true' ? 'checked' : ''} style="width: auto; margin: 0;">
                        Zobrazit vyřešené
                    </label>
                </div>
                <button type="submit">Filtrovat</button>
                <a href="/admin/audit-log" style="padding: 8px 20px; background: #444; color: white; text-decoration: none; border-radius: 4px; margin-left: 10px;">Reset</a>
            </form>
        </div>

        <table class="audit-table">
            <thead>
                <tr>
                    <th>Čas</th>
                    <th>Uživatel</th>
                    <th>Akce</th>
                    <th>Entita</th>
                    <th>ID entity</th>
                    <th>Role</th>
                    <th>Severity</th>
                    <th>Stav</th>
                    <th>Detaily</th>
                    <th>IP adresa</th>
                    <th>Akce</th>
                </tr>
            </thead>
            <tbody>
                ${logs.map(log => {
                    const actionClass = {
                        'create': 'action-create',
                        'update': 'action-update',
                        'delete': 'action-delete',
                        'login': 'action-login',
                        'logout': 'action-logout'
                    }[log.action] || 'action-default';

                    const severityClass = {
                        'info': 'severity-info',
                        'warning': 'severity-warning',
                        'error': 'severity-error',
                        'critical': 'severity-critical'
                    }[log.severity] || 'severity-info';

                    const detailsStr = typeof log.details === 'object'
                        ? JSON.stringify(log.details, null, 2).substring(0, 200) + (JSON.stringify(log.details).length > 200 ? '...' : '')
                        : String(log.details || '');

                    return `
                        <tr ${log.resolved ? 'style="opacity: 0.5;"' : ''}>
                            <td class="timestamp">${new Date(log.timestamp).toLocaleString('cs-CZ')}</td>
                            <td class="username">${log.username}</td>
                            <td class="action"><span class="action-badge ${actionClass}">${log.action}</span></td>
                            <td class="entity">${log.entity}</td>
                            <td>${log.entityId || '-'}</td>
                            <td>${log.userRole || '-'}</td>
                            <td><span class="severity-badge ${severityClass}">${log.severity || 'info'}</span></td>
                            <td>${log.success === false ? '❌' : '✅'}</td>
                            <td class="details">${detailsStr}</td>
                            <td class="ip">${log.ip || '-'}</td>
                            <td>
                                ${log.severity === 'critical' && !log.resolved ? 
                                    `<button onclick="resolveLog('${log.id}')" style="padding: 4px 8px; background: #28a745; color: white; border: none; border-radius: 4px; cursor: pointer; font-size: 0.8em;">✓ Vyřešit</button>` : 
                                    (log.resolved ? '<span style="color: #28a745;">✓ Vyřešeno</span>' : '-')
                                }
                            </td>
                        </tr>
                    `;
                }).join('')}
            </tbody>
        </table>

        ${logs.length === 0 ? '<p style="text-align: center; color: #888; padding: 40px;">Žádné záznamy v audit logu.</p>' : ''}
        
        <div style="margin-top: 20px; color: #888; font-size: 0.9em;">
            Celkem záznamů: ${logs.length} ${limit !== '1000' ? `(zobrazeno limit ${limit})` : ''}
        </div>

        <div style="margin-top: 30px;">
            <a href="/admin" style="padding: 10px 20px; background: #444; color: white; text-decoration: none; border-radius: 4px;">← Zpět na admin</a>
        </div>
    </div>
</body>
</html>`;

        res.send(html);
    } catch (error) {
        console.error('Chyba při načítání audit logu:', error);
        res.status(500).send('Chyba při načítání audit logu');
    }
});

// Endpoint pro označení logu jako vyřešený
router.post('/audit-log/:id/resolve', requireAdmin, async (req, res) => {
    try {
        const AuditLog = require('../models/AuditLog');
        const logId = req.params.id;
        
        const resolvedLog = await AuditLog.markAsResolved(logId);
        
        if (resolvedLog) {
            res.json({ success: true, message: 'Log označen jako vyřešený' });
        } else {
            res.status(404).json({ success: false, message: 'Log nenalezen' });
        }
    } catch (error) {
        console.error('Chyba při označování logu jako vyřešený:', error);
        res.status(500).json({ success: false, message: 'Chyba při označování logu' });
    }
});

router.get('/image-gallery', requireAdmin, (req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="cs">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Galerie generovaných obrázků - Admin</title>
  <link rel="stylesheet" href="/css/styles.css">
  <style>
    .gallery-page { max-width: 1500px; margin: 0 auto; padding: 24px; }
    .gallery-toolbar { display:flex; align-items:center; gap:12px; margin-bottom:20px; }
    .gallery-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(320px,1fr)); gap:18px; }
    .gallery-card { background:#111827; border:1px solid rgba(255,255,255,.12); border-radius:12px; overflow:hidden; }
    .gallery-card h3 { margin:0; padding:12px 14px; font-size:16px; border-bottom:1px solid rgba(255,255,255,.08); }
    .gallery-card img { display:block; width:100%; min-height:220px; object-fit:contain; background:#080a0d; }
    .gallery-error { padding:30px 14px; color:#ff7777; min-height:220px; }
  </style>
</head>
<body class="usersite">
<main class="gallery-page">
  <div class="gallery-toolbar">
    <a href="/admin" class="btn btn-secondary">← Zpět do adminu</a>
    <button id="generateGallery" class="btn btn-primary">🎨 Vygenerovat všechny obrázky</button>
  </div>
  <div id="galleryGrid" class="gallery-grid">
    <div class="gallery-card"><h3>Přehled není vygenerovaný</h3><div class="gallery-error">Klikni na tlačítko pro vytvoření všech ukázkových obrázků.</div></div>
  </div>
</main>
<script>
const csrfToken = ${JSON.stringify(req.session.csrfToken || '')};
document.getElementById('generateGallery').addEventListener('click', async () => {
  const button = document.getElementById('generateGallery');
  button.disabled = true;
  button.textContent = 'Generuji...';
  try {
    const response = await fetch('/admin/image-gallery/generate', {
      method: 'POST',
      headers: {'Content-Type':'application/json','X-CSRF-Token':csrfToken},
      body: JSON.stringify({_csrf:csrfToken})
    });
    const data = await response.json();
    if (!response.ok) {
      document.getElementById('galleryGrid').innerHTML =
        '<div class="gallery-card"><h3>Chyba</h3><div class="gallery-error">' + String(data.error || 'Generování selhalo').replace(/[<>]/g, '') + '</div></div>';
      return;
    }
    const grid = document.getElementById('galleryGrid');
    grid.innerHTML = data.images.map(image => {
      const title = String(image.title).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
      const content = image.error
        ? '<div class="gallery-error">' + String(image.error).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])) + '</div>'
        : '<img src="' + (image.url || ('data:image/png;base64,' + image.dataBase64)) + '" alt="' + title + '">';
      return '<article class="gallery-card"><h3>' + title + '</h3>' + content + '</article>';
    }).join('');
  } catch (error) {
    document.getElementById('galleryGrid').innerHTML =
      '<div class="gallery-card"><h3>Chyba</h3><div class="gallery-error">' + String(error.message).replace(/[<>]/g, '') + '</div></div>';
  } finally {
    button.disabled = false;
    button.textContent = '🎨 Vygenerovat všechny obrázky';
  }
});
</script>
</body>
</html>`);
});

router.post('/image-gallery/generate', requireAdmin, express.json({ limit: '10mb' }), async (req, res) => {
    try {
        const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
        if (!csrfToken || csrfToken !== req.session.csrfToken) {
            return res.status(403).json({ error: 'Neplatný CSRF token' });
        }

        const fileUtils = require('../utils/fileUtils');
        const notificationService = require('./notificationService');
        const teams = await Teams.findAll();
        const seasonTeams = teams
            .filter(team => team.season === '25/26')
            .sort((a, b) => Number(a.id) - Number(b.id));
        const allMatches = await Matches.findAll();
        const realPlayoffMatches = (allMatches || [])
            .filter(match => match.season === '25/26' && match.liga === 'TELH' && match.isPlayoff);
        const allPlayoffData = await Playoff.findAll();
        const realPlayoffSlots = allPlayoffData?.['25/26']?.TELH || {};

        const homeTeam = seasonTeams[0] || { id: 1, name: 'Ukázkový tým A', liga: 'TELH', isCustom: true };
        const awayTeam = seasonTeams[1] || { id: 2, name: 'Ukázkový tým B', liga: 'TELH', isCustom: true };
        const sampleLiga = homeTeam.liga || awayTeam.liga || 'TELH';
        const allPlayers = await Players.findAll();
        const playersArray = Array.isArray(allPlayers)
            ? allPlayers
            : (allPlayers?.players && Array.isArray(allPlayers.players) ? allPlayers.players : []);
        const samplePlayer = playersArray
            .filter(player => player.season === '25/26' && Number(player.teamId) === Number(homeTeam.id))
            .sort((a, b) => (Number(a.number) || 999) - (Number(b.number) || 999))[0];
        const samplePlayerName = samplePlayer?.name || 'Ukázkový hráč';
        const transferData = await Transfers.findAll();
        const realTransferName = transferData?.['26/27']?.TELH?.['1']?.confIn?.[0] || samplePlayerName;
        const imageDirectory = path.join(__dirname, '../data/images');
        const galleryFiles = fs.existsSync(imageDirectory)
            ? fs.readdirSync(imageDirectory).filter(file => /\.(jpg|jpeg|png|gif|webp)$/i.test(file))
            : [];
        const samplePlayerPhotoPath = galleryFiles.length
            ? path.join(imageDirectory, galleryFiles[0])
            : null;
        const branding = {
            bgColor: '#1a1a1a',
            bgImage: null,
            textColor: '#ffffff',
            accentColor: '#ff4500',
            watermarkColor: '#888888',
            watermarkText: 'Tipovačka',
            withWatermark: true
        };

        const images = [];
        const addBuffer = async (title, generator) => {
            try {
                const buffer = await generator();
                if (!buffer) {
                    images.push({ title, error: 'Generátor nevrátil obrázek' });
                    return;
                }
                images.push({ title, dataBase64: buffer.toString('base64') });
            } catch (error) {
                images.push({ title, error: error.message });
            }
        };

        await addBuffer('Notifikace · zápas / versus', () =>
            notificationService.createVersusImage(homeTeam, awayTeam, null));
        await addBuffer('Notifikace · výsledek zápasu', () =>
            notificationService.createVersusImage(homeTeam, awayTeam, null, 4, 2, null, true));
        await addBuffer('Notifikace · výsledek zápasu (hosté)', () =>
            notificationService.createVersusImage(homeTeam, awayTeam, null, 2, 4, null, true));
        try {
            // Ukázka "kola": preferujeme nadcházející zápasy, jinak jakékoli
            const upcomingMatches = (allMatches || [])
                .filter(m => !m.result && !m.postponed && !m.locked)
                .slice(0, 6);
            const roundMatches = upcomingMatches.length
                ? upcomingMatches
                : (allMatches || []).slice(0, 6);
            const firstDt = roundMatches[0]?.datetime;
            const roundTime = firstDt && String(firstDt).length >= 16
                ? String(firstDt).slice(11, 16)
                : '19:00';
            const roundUrl = await notificationService.createRoundImage(roundMatches, teams, {
                kicker: 'KOLO',
                title: roundTime,
                meta: 'Ukázkové kolo'
            });
            if (!roundUrl) {
                images.push({ title: 'Notifikace · kolo', error: 'Generátor nevrátil soubor' });
            } else {
                images.push({ title: 'Notifikace · kolo', url: roundUrl });
            }
        } catch (error) {
            images.push({ title: 'Notifikace · kolo', error: error.message });
        }
        try {
            const winnerUrl = await notificationService.createLeagueWinnerImage(homeTeam, sampleLiga, branding);
            if (!winnerUrl) {
                images.push({ title: 'Notifikace · vítěz ligy', error: 'Generátor nevrátil soubor' });
            } else {
                images.push({ title: 'Notifikace · vítěz ligy', url: winnerUrl });
            }
        } catch (error) {
            images.push({ title: 'Notifikace · vítěz ligy', error: error.message });
        }
        await addBuffer('Export · zápas / versus', () =>
            notificationService.createVersusImageForExport(homeTeam, awayTeam, branding));
        await addBuffer('Export · výsledek', () =>
            fileUtils.createMatchImage(homeTeam, awayTeam, 4, 2, 'KONEČNÝ VÝSLEDEK', true, {
                homeWins: 3,
                awayWins: 1
            }, branding));
        await addBuffer('Export · výsledek (hosté)', () =>
            fileUtils.createMatchImage(homeTeam, awayTeam, 2, 4, 'KONEČNÝ VÝSLEDEK', true, {
                homeWins: 1,
                awayWins: 3
            }, branding));
        await addBuffer('Export · přestup', () =>
            fileUtils.createTransferImage(homeTeam, awayTeam, realTransferName, true, samplePlayerPhotoPath, null, null, branding));
        await addBuffer('Export · vítěz', () =>
            fileUtils.createWinnerImage(homeTeam, 'VÍTĚZ LIGY', true, { showTrophy: true }, branding));

        const standingsData = [homeTeam, awayTeam].map((team, index) => {
            const stats = team.stats?.['25/26'] || {};
            return {
                name: team.name,
                group: team.group || 'A',
                wins: stats.wins || 0,
                otWins: stats.otWins || 0,
                otLosses: stats.otLosses || 0,
                losses: stats.losses || 0,
                gf: stats.gf || 0,
                ga: stats.ga || 0,
                points: stats.points || (index === 0 ? 29 : 25)
            };
        });
        await addBuffer('Export · tabulka', () =>
            fileUtils.createStandingsImage(standingsData, `Tabulka ${sampleLiga}`, true, {
                isPlayoff: false,
                quarterfinal: 4,
                playin: 2,
                relegation: 2
            }, branding));

        const statistics = [
            { username: 'Tipující A', correct: 42, total: 50, totalRegular: 34, totalPlayoff: 16, tableCorrect: 8, tableDeviation: 2 },
            { username: 'Tipující B', correct: 38, total: 50, totalRegular: 34, totalPlayoff: 16, tableCorrect: 7, tableDeviation: 4 }
        ];
        await addBuffer('Export · statistiky', () =>
            fileUtils.createStatisticsImage(statistics, 'Ukázkové statistiky', true, branding));

        await addBuffer('Export · playoff', () =>
            fileUtils.createPlayoffBracketImage({
                playoffData: Object.keys(realPlayoffSlots).length
                    ? realPlayoffSlots
                    : { fin: `series-${realPlayoffMatches[0]?.id || 538}` },
                matches: realPlayoffMatches,
                teams: seasonTeams,
                selectedLiga: sampleLiga,
                title: `Playoff · ${sampleLiga}`,
                standings: []
            }, true, branding));

        if (homeTeam.logo) {
            try {
                const customUrl = await notificationService.processCustomImageForNotification(`/logoteamu/${homeTeam.logo}`);
                images.push({ title: 'Notifikace · vlastní obrázek', url: customUrl });
            } catch (error) {
                images.push({ title: 'Notifikace · vlastní obrázek', error: error.message });
            }
        }

        res.json({ images });
    } catch (error) {
        console.error('[image-gallery] Chyba:', error);
        res.status(500).json({ error: 'Galerii obrázků se nepodařilo vygenerovat.' });
    }
});

// noinspection JSUnusedLocalSymbols
// Globální error handler na admin routy (Express striktně vyžaduje 4 parametry: err, req, res, next)
router.use(async (err, req, res, _next) => {
    console.error('Globální chyba v admin routeru:', err);
    try {
        await logAdminAction(req.session?.user || 'anonymous', "ADMIN_ERROR", `Globální chyba: ${err.message}`, 'admin', null, req, 'error', false);
    } catch (logErr) {
        console.error('Chyba při logování admin chyby:', logErr);
    }
    renderErrorHtml(res, 'V admin kabině něco ruplo při zpracování požadavku. Chyba je zapsaná v protokolu.', 500);
});


// ==========================================
// SPRÁVA ZÁLOH A SNAPSHOTŮ
// ==========================================
router.get('/backups', requireAdmin, async (req, res) => {
    try {
        const snapshots = listAvailableSnapshots();
        const csrfToken = req.session.csrfToken || '';

        let tableRows;
        if (snapshots.length === 0) {
            tableRows = '<tr><td colspan="6" style="text-align: center; color: #888; padding: 20px;">Žádné snapshoty zatím nebyly vytvořeny.</td></tr>';
        } else {
            tableRows = snapshots.map(s => {
                const dateFormatted = new Date(s.createdAt).toLocaleString('cs-CZ');
                const badgeStyle = s.type === 'pre-action'
                    ? 'background: #b02a37; color: white; padding: 3px 8px; border-radius: 4px; font-size: 0.8em; font-weight: bold;'
                    : 'background: #0d6efd; color: white; padding: 3px 8px; border-radius: 4px; font-size: 0.8em; font-weight: bold;';
                const labelText = s.type === 'pre-action' ? '🛡️ Pre-action' : '⏰ Periodic';

                const summaryCounts = [
                    'Uživatelé: ' + (s.counts.users || 0),
                    'Zápasy: ' + (s.counts.matches || 0),
                    'Týmy: ' + (s.counts.teams || 0)
                ].join(', ');

                return `
                <tr style="border-bottom: 1px solid #333;">
                    <td style="padding: 10px;"><span style="${badgeStyle}">${labelText}</span></td>
                    <td style="padding: 10px; font-family: monospace; font-size: 0.9em; color: #eee;">${s.actionLabel || '-'}</td>
                    <td style="padding: 10px; color: #ccc;">${dateFormatted}</td>
                    <td style="padding: 10px; color: #aaa;">${s.sizeFormatted}</td>
                    <td style="padding: 10px; font-size: 0.85em; color: #888;">${summaryCounts}</td>
                    <td style="padding: 10px; text-align: right;">
                        <form method="POST" action="/admin/backups/restore" class="restore-form" data-label="${s.actionLabel || s.filename}" style="display:inline;">
                            <input type="hidden" name="_csrf" value="${csrfToken}">
                            <input type="hidden" name="snapshotPath" value="${encodeURIComponent(s.path)}">
                            <button type="submit" class="btn btn-warning" style="padding: 4px 10px; font-size: 0.85em;">🔄 Obnovit</button>
                        </form>
                    </td>
                </tr>
                `;
            }).join('');
        }

        const html = `
<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
    <title>Správa záloh a snapshotů – Admin</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
    <style>
        .backup-card { background: #1a1a1a; border: 1px solid #333; border-radius: 8px; padding: 20px; margin-bottom: 25px; }
        .backup-table { width: 100%; border-collapse: collapse; margin-top: 15px; }
        .backup-table th { background: #252525; padding: 10px; text-align: left; color: orangered; font-size: 0.9em; }
        .action-row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin-bottom: 15px; }
    </style>
</head>
<body class="admin_site">
    <header class="header">
        <div class="header-main">
            <div class="logo_title">
                <img class="image_logo" src="/images/logo.png" alt="Logo">
                <h1 id="title">Správa záloh a snapshotů</h1>
            </div>
            <div class="header-user">
                <a href="/admin" class="history-btn">← Zpět na admin</a>
            </div>
        </div>
    </header>

    <main style="padding: 20px; max-width: 1100px; margin: 0 auto;">
        <div class="backup-card">
            <h2 style="color: orangered; margin-top: 0;">🛡️ Trojstupňový systém zálohování</h2>
            <p style="color: #ccc; line-height: 1.5;">
                <strong>1. Lokální snapshoty:</strong> Ukládají se automaticky každé 4 hodiny a drží se 30 dní.<br>
                <strong>2. Záchranné Pre-Action snapshoty:</strong> Ukládají se automaticky těsně před každou úpravou či smazáním ligy a drží se 30 dní.<br>
                <strong>3. Externí záloha na GitHub:</strong> Běží automaticky každých 12 hodin do privátního repozitáře <code>Medical-Issues/TELHTipovackaZaloha</code>.
            </p>

            <div class="action-row">
                <form method="POST" action="/admin/backups/create-snapshot" style="display:inline;">
                    <input type="hidden" name="_csrf" value="${csrfToken}">
                    <button type="submit" class="btn btn-primary">💾 Vytvořit okamžitý snapshot</button>
                </form>

                <form method="POST" action="/admin/backups/backup-github" style="display:inline;" onsubmit="return confirm('Spustit okamžitou zálohu do GitHub repozitáře?');">
                    <input type="hidden" name="_csrf" value="${csrfToken}">
                    <button type="submit" class="btn btn-warning">☁️ Odeslat zálohu na GitHub</button>
                </form>
            </div>
        </div>

        <div class="backup-card">
            <h3 style="color: #eee; margin-top: 0;">Dostupné lokální snapshoty (${snapshots.length})</h3>
            <div style="overflow-x: auto;">
                <table class="backup-table">
                    <thead>
                        <tr>
                            <th>Typ</th>
                            <th>Popis / Akce</th>
                            <th>Datum vytvoření</th>
                            <th>Velikost</th>
                            <th>Obsah kolekcí</th>
                            <th style="text-align: right;">Akce</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${tableRows}
                    </tbody>
                </table>
            </div>
        </div>
    </main>
<script id="restore-form-script">
    document.addEventListener('DOMContentLoaded', function() {
        document.querySelectorAll('.restore-form').forEach(function(form) {
            form.addEventListener('submit', function(e) {
                const label = this.getAttribute('data-label') || 'tento snapshot';
                if (!confirm('Opravdu chcete obnovit databázi ze snapshotu (' + label + ')? Současná data budou nahrazena!')) {
                    e.preventDefault();
                }
            });
        });
    });
    </script>
</body>
</html>
        `;

        res.send(html);
    } catch (err) {
        console.error('Chyba při zobrazení snapshotů:', err);
        res.status(500).send('Chyba: ' + escapeHtml(err.message));
    }
});

router.post('/backups/create-snapshot', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }

    try {
        await createLocalSnapshot('periodic', 'manual_admin', req.session.user || 'admin');
        await logAdminAction(req.session.user, "MANUÁLNÍ_SNAPSHOT", 'Vytvořen manuální snapshot databáze', 'admin', null, req);
        res.redirect('/admin/backups');
    } catch (err) {
        res.status(500).send('Chyba při tvorbě snapshotu: ' + escapeHtml(err.message));
    }
});

router.post('/backups/backup-github', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }

    try {
        const result = await backupToGitHub(req.session.user || 'admin');
        await logAdminAction(req.session.user, "GITHUB_ZÁLOHA", 'Spuštěna manuální záloha do GitHub repozitáře (' + result.uploadedCount + ' souborů)', 'admin', null, req);
        res.redirect('/admin/backups');
    } catch (err) {
        res.status(500).send('Chyba při záloze na GitHub: ' + escapeHtml(err.message));
    }
});

router.post('/backups/restore', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }

    const { snapshotPath } = req.body;
    if (!snapshotPath) {
        return res.status(400).send('Chybí cesta k souboru snapshotu');
    }

    try {
        const decodedPath = decodeURIComponent(snapshotPath);
        const result = await restoreFromLocalSnapshot(decodedPath);
        await logAdminAction(req.session.user, "OBNOVA_ZE_SNAPSHOTU", 'Obnovena databáze ze snapshotu: ' + path.basename(decodedPath), 'admin', null, req, 'warning');
        res.send('<h2>✅ Databáze byla úspěšně obnovena!</h2><p>Počty obnovených záznamů: ' + JSON.stringify(result.restoredCounts) + '</p><br><a href="/admin/backups">Zpět na správu záloh</a> | <a href="/admin">Zpět do administrace</a>');
    } catch (err) {
        res.status(500).send('Chyba při obnově databáze: ' + escapeHtml(err.message));
    }
});

// ============================================================================
// 🔐 SPRÁVA TIPŮ (samostatně zaheslovaná sekce pro zpětné úpravy tipů)
// ============================================================================
const TIPS_MANAGER_UNLOCK_TTL_MS = 30 * 60 * 1000; // 30 minut neaktivity
const TIPS_MANAGER_MAX_ATTEMPTS = 5;
const TIPS_MANAGER_LOCK_DURATION_MS = 5 * 60 * 1000; // 5 minut při překročení pokusů

function escapeTipsHtml(value = '') {
    return escapeHtml(String(value ?? ''));
}

async function verifyTipsManagerPassword(input) {
    if (typeof input !== 'string' || input.length === 0) return false;
    if (process.env.TIPS_ADMIN_PASSWORD_HASH) {
        return bcrypt.compare(input, process.env.TIPS_ADMIN_PASSWORD_HASH);
    }
    if (process.env.TIPS_ADMIN_PASSWORD) {
        const expectedDigest = crypto.createHash('sha256').update(process.env.TIPS_ADMIN_PASSWORD).digest();
        const inputDigest = crypto.createHash('sha256').update(input).digest();
        return crypto.timingSafeEqual(expectedDigest, inputDigest);
    }
    // Bez nakonfigurovaného hesla v env (.env) sekce zůstává uzamčená
    console.warn('[admin/tips] TIPS_ADMIN_PASSWORD_HASH ani TIPS_ADMIN_PASSWORD není nastaveno — Správa tipů je zablokovaná.');
    return false;
}

function isTipsManagerUnlocked(req) {
    const unlockedAt = req.session?.tipsManagerUnlockedAt;
    if (typeof unlockedAt === 'number' && (Date.now() - unlockedAt) < TIPS_MANAGER_UNLOCK_TTL_MS) {
        req.session.tipsManagerUnlockedAt = Date.now();
        return true;
    }
    if (req.session) {
        delete req.session.tipsManagerUnlockedAt;
    }
    return false;
}

function buildTipsManagerRedirectUrl({ season = '', liga = '', user = '', tab = 'matches', msg = '', err = '', anchor = '' } = {}) {
    const params = new URLSearchParams();
    if (season) params.set('season', season);
    if (liga) params.set('liga', liga);
    if (user) params.set('user', user);
    if (tab && tab !== 'matches') params.set('tab', tab);
    if (msg) params.set('msg', msg);
    if (err) params.set('err', err);
    const qs = params.toString();
    return `/admin/tips${qs ? `?${qs}` : ''}${anchor ? `#${anchor}` : ''}`;
}

function sortSeasonKeysDesc(seasons = []) {
    return [...new Set(seasons.filter(Boolean))].sort((a, b) => {
        const [a1 = 0, a2 = 0] = String(a).split('/').map(Number);
        const [b1 = 0, b2 = 0] = String(b).split('/').map(Number);
        if (Number.isFinite(a1) && Number.isFinite(b1) && (b1 !== a1 || b2 !== a2)) {
            return b1 - a1 || b2 - a2;
        }
        return String(b).localeCompare(String(a), 'cs');
    });
}

function computeMatchTipPoints(match, tip) {
    if (!match?.result || !match.result.winner || !tip) return null;

    if (match.isPlayoff && Number(match.bo) === 1) {
        const realHome = Number(match.result.scoreHome ?? 0);
        const realAway = Number(match.result.scoreAway ?? 0);
        let tipHome = Number(tip.scoreHome ?? tip.scoreH ?? tip.homeGoals ?? 0);
        let tipAway = Number(tip.scoreAway ?? tip.scoreA ?? tip.awayGoals ?? 0);

        if (match.result?.sideSwap === true) {
            const temp = tipHome;
            tipHome = tipAway;
            tipAway = temp;
        }
        if (Number.isNaN(tipHome) || Number.isNaN(tipAway)) return 0;

        const realOutcome = Math.sign(realHome - realAway);
        const tipOutcome = Math.sign(tipHome - tipAway);
        if (realOutcome !== tipOutcome) return 0;

        if (tipHome === realHome && tipAway === realAway) return 5;
        const delta = Math.abs(tipHome - realHome) + Math.abs(tipAway - realAway);
        if (delta === 1) return 4;
        if (delta === 2) return 3;
        return 1;
    }

    if (match.isPlayoff && Number(match.bo) > 1) {
        if (tip.winner !== match.result.winner) return 0;
        const realLoserWins = match.result.winner === 'home'
            ? Number(match.result.scoreAway ?? 0)
            : Number(match.result.scoreHome ?? 0);
        const tipLoserWins = Number.isFinite(Number(tip.loserWins)) ? Number(tip.loserWins) : -1;
        return tipLoserWins === realLoserWins ? 3 : 1;
    }

    if (!match.isPlayoff) {
        let evaluatedWinner = tip.winner;
        if (match.result?.sideSwap === true) {
            evaluatedWinner = tip.winner === 'home' ? 'away' : 'home';
        }
        return evaluatedWinner === match.result.winner ? 1 : 0;
    }

    return null;
}

function renderTipsManagerUnlockPage(req, { errorMsg = '', season = '', liga = '', user = '', tab = 'matches' } = {}) {
    const lockUntil = req.session?.tipsManagerLockUntil || 0;
    const isRateLocked = lockUntil > Date.now();
    const waitSeconds = isRateLocked ? Math.ceil((lockUntil - Date.now()) / 1000) : 0;

    return `<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>🔐 Správa tipů – Ověření heslem</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
    <style>
        .tips-lock-card {
            max-width: 480px;
            margin: 60px auto;
            background: rgba(15, 23, 42, 0.92);
            border: 1px solid rgba(251, 146, 60, 0.35);
            border-radius: 16px;
            padding: 32px;
            box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
            color: #f1f5f9;
        }
        .tips-lock-card h1 {
            margin: 0 0 8px 0;
            font-size: 1.6rem;
            color: #fb923c;
        }
        .tips-lock-card p {
            color: #94a3b8;
            font-size: 0.95rem;
            line-height: 1.5;
            margin-bottom: 20px;
        }
        .tips-alert-err {
            background: rgba(239, 68, 68, 0.16);
            border: 1px solid rgba(239, 68, 68, 0.5);
            color: #fecaca;
            padding: 12px 14px;
            border-radius: 10px;
            margin-bottom: 16px;
            font-size: 0.9rem;
        }
        .tips-input {
            width: 100%;
            box-sizing: border-box;
            padding: 12px 14px;
            border-radius: 10px;
            border: 1px solid rgba(148, 163, 184, 0.35);
            background: rgba(2, 6, 23, 0.75);
            color: #f8fafc;
            font-size: 1rem;
            margin-bottom: 16px;
        }
        .tips-input:focus {
            outline: none;
            border-color: #fb923c;
        }
    </style>
</head>
<body class="usersite">
    <main class="admin_site">
        <div class="tips-lock-card">
            <h1>🔐 Správa tipů</h1>
            <p>Tato sekce umožňuje zpětně přidávat, upravovat a mazat tipy uživatelů. Pro vstup zadejte samostatné heslo pro správu tipů.</p>
            ${errorMsg ? `<div class="tips-alert-err">${escapeTipsHtml(errorMsg)}</div>` : ''}
            ${isRateLocked ? `<div class="tips-alert-err">Příliš mnoho neúspěšných pokusů. Zkuste to znovu za ${waitSeconds} s.</div>` : ''}
            <form method="POST" action="/admin/tips/unlock">
                <input type="hidden" name="_csrf" value="${escapeTipsHtml(req.session.csrfToken || '')}">
                <input type="hidden" name="season" value="${escapeTipsHtml(season)}">
                <input type="hidden" name="liga" value="${escapeTipsHtml(liga)}">
                <input type="hidden" name="user" value="${escapeTipsHtml(user)}">
                <input type="hidden" name="tab" value="${escapeTipsHtml(tab)}">
                <label for="tipsPassword" style="display:block; margin-bottom:8px; font-weight:600; color:#e2e8f0;">Heslo pro správu tipů</label>
                <input type="password" id="tipsPassword" name="password" class="tips-input" placeholder="Zadejte heslo..." autofocus required ${isRateLocked ? 'disabled' : ''}>
                <div style="display:flex; gap:12px; align-items:center; justify-content:space-between; flex-wrap:wrap;">
                    <button type="submit" class="btn btn-warning" ${isRateLocked ? 'disabled' : ''}>🔓 Odemknout správu tipů</button>
                    <a href="/admin" class="btn btn-secondary">← Zpět do Adminu</a>
                </div>
            </form>
        </div>
    </main>
</body>
</html>`;
}

router.get('/tips', requireAdmin, async (req, res) => {
    try {
        const requestedSeason = typeof req.query.season === 'string' ? req.query.season : '';
        const requestedLiga = typeof req.query.liga === 'string' ? req.query.liga : '';
        const requestedUser = typeof req.query.user === 'string' ? req.query.user : '';
        const requestedTab = req.query.tab === 'table' ? 'table' : 'matches';

        if (!isTipsManagerUnlocked(req)) {
            return res.send(renderTipsManagerUnlockPage(req, {
                errorMsg: typeof req.query.err === 'string' ? req.query.err : '',
                season: requestedSeason,
                liga: requestedLiga,
                user: requestedUser,
                tab: requestedTab
            }));
        }

        const [users, matches, teams, allSeasonData, chosenSeason, tableTipsData, leagueStatusData] = await Promise.all([
            Users.findAll(),
            Matches.findAll(),
            Teams.findAll(),
            Leagues.findAll(),
            ChosenSeason.findAll(),
            TableTips.findAll(),
            LeagueStatus.findAll()
        ]);

        const seasonSet = new Set();
        if (chosenSeason && chosenSeason !== 'Neurčeno') seasonSet.add(chosenSeason);
        teams.forEach(t => { if (t.season) seasonSet.add(t.season); });
        matches.forEach(m => { if (m.season) seasonSet.add(m.season); });
        Object.keys(allSeasonData || {}).forEach(k => { if (k !== '_id') seasonSet.add(k); });
        Object.keys(tableTipsData || {}).forEach(k => { if (k !== '_id') seasonSet.add(k); });
        users.forEach(u => {
            Object.keys(u.tips || {}).forEach(s => seasonSet.add(s));
        });

        const allSeasons = sortSeasonKeysDesc([...seasonSet]);
        const selectedSeason = (requestedSeason && allSeasons.includes(requestedSeason))
            ? requestedSeason
            : (req.session.adminSeason && allSeasons.includes(req.session.adminSeason)
                ? req.session.adminSeason
                : (chosenSeason && allSeasons.includes(chosenSeason) ? chosenSeason : (allSeasons[0] || '')));

        const definedLeagues = (allSeasonData?.[selectedSeason]?.leagues || []).map(l => l.name);
        const leagueSet = new Set(definedLeagues);
        teams.filter(t => t.season === selectedSeason && t.liga).forEach(t => leagueSet.add(t.liga));
        matches.filter(m => m.season === selectedSeason && m.liga).forEach(m => leagueSet.add(m.liga));
        Object.keys(tableTipsData?.[selectedSeason] || {}).forEach(l => leagueSet.add(l));
        users.forEach(u => {
            Object.keys(u.tips?.[selectedSeason] || {}).forEach(l => leagueSet.add(l));
        });
        const allLeagues = [...leagueSet];
        const selectedLiga = (requestedLiga && allLeagues.includes(requestedLiga))
            ? requestedLiga
            : (allLeagues[0] || '');

        const tipUsers = users
            .filter(u => u.username && u.username.toLowerCase() !== 'admin')
            .sort((a, b) => a.username.localeCompare(b.username, 'cs'));

        const selectedUserObj = (requestedUser && tipUsers.find(u => u.username === requestedUser))
            || tipUsers[0]
            || null;
        const selectedUsername = selectedUserObj ? selectedUserObj.username : '';

        const teamById = new Map();
        teams.forEach(t => {
            if (t && typeof t.id !== 'undefined') {
                teamById.set(Number(t.id), t);
            }
        });

        const filteredMatches = matches
            .filter(m => m.season === selectedSeason && m.liga === selectedLiga)
            .sort((a, b) => {
                const da = new Date(a.datetime || a.date || 0).getTime();
                const db = new Date(b.datetime || b.date || 0).getTime();
                if (Number.isFinite(da) && Number.isFinite(db) && da !== db) return da - db;
                return Number(a.id) - Number(b.id);
            });

        const userMatchTips = selectedUserObj?.tips?.[selectedSeason]?.[selectedLiga] || [];
        const userStats = selectedUserObj?.stats?.[selectedSeason]?.[selectedLiga] || {};

        const leagueObj = (allSeasonData?.[selectedSeason]?.leagues || []).find(l => l.name === selectedLiga) || {
            name: selectedLiga,
            isMultigroup: false
        };
        const isMultigroup = !!leagueObj.isMultigroup;
        let teamsInLiga = teams.filter(t => t.season === selectedSeason && t.liga === selectedLiga && t.active === true);
        if (teamsInLiga.length === 0) {
            teamsInLiga = teams.filter(t => t.season === selectedSeason && t.liga === selectedLiga);
        }

        const groupedTeams = {};
        teamsInLiga.forEach(t => {
            const gKey = isMultigroup ? String(t.group || 1) : 'default';
            if (!groupedTeams[gKey]) groupedTeams[gKey] = [];
            groupedTeams[gKey].push(t);
        });
        const sortedGroupKeys = Object.keys(groupedTeams).sort((a, b) => {
            if (a === 'default') return -1;
            if (b === 'default') return 1;
            return Number(a) - Number(b);
        });

        const rawUserTableTip = selectedUsername ? (tableTipsData?.[selectedSeason]?.[selectedLiga]?.[selectedUsername] ?? null) : null;
        const tableTipsLocked = leagueStatusData?.[selectedSeason]?.[selectedLiga]?.tableTipsLocked || false;

        const msg = typeof req.query.msg === 'string' ? req.query.msg : '';
        const err = typeof req.query.err === 'string' ? req.query.err : '';

        const matchRowsHtml = filteredMatches.map(match => {
            const matchId = Number(match.id);
            const homeTeam = teamById.get(Number(match.homeTeamId));
            const awayTeam = teamById.get(Number(match.awayTeamId));
            const homeName = homeTeam?.name || match.homeTeam || 'Domácí';
            const awayName = awayTeam?.name || match.awayTeam || 'Hosté';

            const tip = userMatchTips.find(t => Number(t.matchId) === matchId) || null;
            const tipPoints = computeMatchTipPoints(match, tip);

            let dateStr = '-';
            if (match.datetime || match.date) {
                const d = new Date(match.datetime || match.date);
                if (!Number.isNaN(d.getTime())) {
                    dateStr = d.toLocaleString('cs-CZ', {
                        timeZone: 'Europe/Prague',
                        day: '2-digit',
                        month: '2-digit',
                        year: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit'
                    });
                }
            }

            const isPlayoff = !!match.isPlayoff;
            const bo = Number(match.bo) || (isPlayoff ? 7 : 1);
            const matchTypeLabel = !isPlayoff ? 'Základní část' : (bo === 1 ? 'Playoff BO1' : `Playoff Série BO${bo}`);

            let statusHtml = '<span class="tip-badge tip-badge-wait">⏳ Bez výsledku</span>';
            if (match.result && match.result.winner) {
                const decisionLabel = match.result.decidedIn === DECIDED_IN.SO
                    ? 'SN'
                    : match.result.decidedIn === DECIDED_IN.OT
                        ? 'OT'
                        : match.result.ot
                            ? 'OT/SN'
                            : match.result.overtimeSplitUnavailable
                                ? '?'
                                : '';
                const rScore = (match.result.scoreHome !== undefined && match.result.scoreAway !== undefined)
                    ? `${match.result.scoreHome}:${match.result.scoreAway}${decisionLabel ? ` ${decisionLabel}` : ''}`
                    : (match.result.winner === 'home' ? homeName : awayName);
                statusHtml = `<span class="tip-badge tip-badge-done">✅ Výsledek: ${escapeTipsHtml(rScore)}</span>`;
            } else if (match.postponed) {
                statusHtml = '<span class="tip-badge tip-badge-warn">⏸️ Odloženo</span>';
            } else if (match.locked) {
                statusHtml = '<span class="tip-badge tip-badge-lock">🔒 Zamčeno</span>';
            }

            const sideSwapBadge = match.result?.sideSwap === true
                ? `<span class="tip-badge tip-badge-warn" title="Zápas má prohozené strany (sideSwap). Tip je uložen z původního pohledu před prohozením.">⚠️ sideSwap</span>`
                : '';

            let currentTipSummary = '<span style="color:#94a3b8;">Netipováno</span>';
            if (tip) {
                if (isPlayoff && bo === 1) {
                    const sH = tip.scoreHome ?? '?';
                    const sA = tip.scoreAway ?? '?';
                    const wLabel = tip.winner === 'home' ? homeName : (tip.winner === 'away' ? awayName : '?');
                    currentTipSummary = `<strong style="color:#38bdf8;">${escapeTipsHtml(sH)}:${escapeTipsHtml(sA)}</strong> <small style="color:#cbd5e1;">(${escapeTipsHtml(wLabel)})</small>`;
                } else if (isPlayoff && bo > 1) {
                    const wLabel = tip.winner === 'home' ? homeName : (tip.winner === 'away' ? awayName : '?');
                    const winsNeeded = Math.floor(bo / 2) + 1;
                    const lw = tip.loserWins ?? 0;
                    const seriesStr = tip.winner === 'home' ? `${winsNeeded}:${lw}` : `${lw}:${winsNeeded}`;
                    currentTipSummary = `<strong style="color:#38bdf8;">${escapeTipsHtml(wLabel)} (${escapeTipsHtml(seriesStr)})</strong>`;
                } else {
                    const wLabel = tip.winner === 'home' ? homeName : (tip.winner === 'away' ? awayName : '?');
                    currentTipSummary = `<strong style="color:#38bdf8;">${escapeTipsHtml(wLabel)}</strong>`;
                }

                if (tipPoints !== null) {
                    currentTipSummary += ` <span class="tip-badge ${tipPoints > 0 ? 'tip-badge-done' : 'tip-badge-zero'}">${tipPoints} b.</span>`;
                }
            }

            let formFieldsHtml;
            if (isPlayoff && bo === 1) {
                const valSH = tip && tip.scoreHome !== undefined && tip.scoreHome !== null ? String(tip.scoreHome) : '';
                const valSA = tip && tip.scoreAway !== undefined && tip.scoreAway !== null ? String(tip.scoreAway) : '';
                formFieldsHtml = `
                    <div class="tip-inline-controls">
                        <label>Skóre:
                            <input type="number" name="scoreHome" min="0" max="99" value="${escapeTipsHtml(valSH)}" placeholder="D" class="tip-num-input" required>
                            <span>:</span>
                            <input type="number" name="scoreAway" min="0" max="99" value="${escapeTipsHtml(valSA)}" placeholder="H" class="tip-num-input" required>
                        </label>
                    </div>
                `;
            } else if (isPlayoff && bo > 1) {
                const maxLoserWins = Math.floor(bo / 2);
                const selectedWinner = tip?.winner || '';
                const selectedLoserWins = Number.isFinite(Number(tip?.loserWins)) ? Number(tip.loserWins) : 0;
                const loserWinsOptions = [];
                for (let lw = 0; lw <= maxLoserWins; lw++) {
                    loserWinsOptions.push(`<option value="${lw}" ${selectedLoserWins === lw ? 'selected' : ''}>${lw} prohraných</option>`);
                }
                formFieldsHtml = `
                    <div class="tip-inline-controls">
                        <select name="winner" class="tip-select" required>
                            <option value="" disabled ${!selectedWinner ? 'selected' : ''}>-- Vybrat vítěze --</option>
                            <option value="home" ${selectedWinner === 'home' ? 'selected' : ''}>${escapeTipsHtml(homeName)} (Domácí)</option>
                            <option value="away" ${selectedWinner === 'away' ? 'selected' : ''}>${escapeTipsHtml(awayName)} (Hosté)</option>
                        </select>
                        <select name="loserWins" class="tip-select" required>
                            ${loserWinsOptions.join('')}
                        </select>
                    </div>
                `;
            } else {
                const selectedWinner = tip?.winner || '';
                formFieldsHtml = `
                    <div class="tip-inline-controls">
                        <select name="winner" class="tip-select" required>
                            <option value="" disabled ${!selectedWinner ? 'selected' : ''}>-- Vybrat vítěze --</option>
                            <option value="home" ${selectedWinner === 'home' ? 'selected' : ''}>${escapeTipsHtml(homeName)} (Domácí)</option>
                            <option value="away" ${selectedWinner === 'away' ? 'selected' : ''}>${escapeTipsHtml(awayName)} (Hosté)</option>
                        </select>
                    </div>
                `;
            }

            const searchText = `${matchId} ${homeName} ${awayName} ${matchTypeLabel}`.toLowerCase();

            return `
            <tr id="match-${matchId}" class="match-tip-row" data-search="${escapeTipsHtml(searchText)}" data-tipped="${tip ? '1' : '0'}">
                <td><code>#${matchId}</code><br><small style="color:#94a3b8;">${escapeTipsHtml(dateStr)}</small></td>
                <td>
                    <div style="font-weight:700; color:#f8fafc;">${escapeTipsHtml(homeName)} <span style="color:#94a3b8; font-weight:400;">vs</span> ${escapeTipsHtml(awayName)}</div>
                    <div style="margin-top:4px; display:flex; gap:6px; flex-wrap:wrap;">
                        <span class="tip-badge tip-badge-type">${escapeTipsHtml(matchTypeLabel)}</span>
                        ${statusHtml}
                        ${sideSwapBadge}
                    </div>
                </td>
                <td>${currentTipSummary}</td>
                <td>
                    <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
                        <form method="POST" action="/admin/tips/match/save" style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; margin:0;">
                            <input type="hidden" name="_csrf" value="${escapeTipsHtml(req.session.csrfToken || '')}">
                            <input type="hidden" name="season" value="${escapeTipsHtml(selectedSeason)}">
                            <input type="hidden" name="liga" value="${escapeTipsHtml(selectedLiga)}">
                            <input type="hidden" name="username" value="${escapeTipsHtml(selectedUsername)}">
                            <input type="hidden" name="matchId" value="${matchId}">
                            ${formFieldsHtml}
                            <button type="submit" class="btn btn-primary" style="padding:6px 12px; font-size:0.85rem;">💾 Uložit</button>
                        </form>
                        ${tip ? `
                        <form method="POST" action="/admin/tips/match/delete" style="margin:0;" onsubmit="return confirm('Opravdu smazat tip uživatele ${escapeTipsHtml(selectedUsername)} na zápas #${matchId}?');">
                            <input type="hidden" name="_csrf" value="${escapeTipsHtml(req.session.csrfToken || '')}">
                            <input type="hidden" name="season" value="${escapeTipsHtml(selectedSeason)}">
                            <input type="hidden" name="liga" value="${escapeTipsHtml(selectedLiga)}">
                            <input type="hidden" name="username" value="${escapeTipsHtml(selectedUsername)}">
                            <input type="hidden" name="matchId" value="${matchId}">
                            <button type="submit" class="btn btn-danger" style="padding:6px 10px; font-size:0.85rem;">🗑️</button>
                        </form>` : ''}
                    </div>
                </td>
            </tr>`;
        }).join('');

        // Sekce tabulky ZČ
        let tableEditorHtml;
        if (sortedGroupKeys.length === 0) {
            tableEditorHtml = `<p style="color:#94a3b8; padding:16px 0;">Pro sezónu <strong>${escapeTipsHtml(selectedSeason)}</strong> a ligu <strong>${escapeTipsHtml(selectedLiga)}</strong> nebyly nalezeny žádné týmy.</p>`;
        } else {
            const groupBlocksHtml = sortedGroupKeys.map(gKey => {
                const teamsInGroup = [...groupedTeams[gKey]];
                let savedOrder = [];
                if (Array.isArray(rawUserTableTip) && !isMultigroup) {
                    savedOrder = rawUserTableTip.map(Number);
                } else if (rawUserTableTip && typeof rawUserTableTip === 'object' && Array.isArray(rawUserTableTip[gKey])) {
                    savedOrder = rawUserTableTip[gKey].map(Number);
                }

                teamsInGroup.sort((a, b) => {
                    const idxA = savedOrder.indexOf(Number(a.id));
                    const idxB = savedOrder.indexOf(Number(b.id));
                    if (idxA === -1 && idxB === -1) return String(a.name).localeCompare(String(b.name), 'cs');
                    if (idxA === -1) return 1;
                    if (idxB === -1) return -1;
                    return idxA - idxB;
                });

                const groupLabel = gKey === 'default' ? 'Celková tabulka' : `Skupina ${gKey}`;
                const initialOrderStr = teamsInGroup.map(t => Number(t.id)).join(',');
                const isGroupLocked = tableTipsLocked === true || (Array.isArray(tableTipsLocked) && tableTipsLocked.includes(gKey));

                return `
                <div class="table-group-card" data-group-container="${escapeTipsHtml(gKey)}">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; flex-wrap:wrap; gap:8px;">
                        <h3 style="margin:0; color:#fb923c;">${escapeTipsHtml(groupLabel)}</h3>
                        <span class="tip-badge ${isGroupLocked ? 'tip-badge-done' : 'tip-badge-wait'}">
                            ${isGroupLocked ? '🔒 Zamčeno (vyhodnocuje se)' : '🔓 Odemčeno'}
                        </span>
                    </div>
                    <input type="hidden" name="order[${escapeTipsHtml(gKey)}]" id="order-input-${escapeTipsHtml(gKey)}" value="${escapeTipsHtml(initialOrderStr)}">
                    <ul class="admin-table-tip-list" id="group-list-${escapeTipsHtml(gKey)}" data-group="${escapeTipsHtml(gKey)}">
                        ${teamsInGroup.map((t, idx) => `
                            <li class="admin-table-tip-item" data-team-id="${Number(t.id)}">
                                <span class="rank-pill">${idx + 1}.</span>
                                <span style="font-weight:600; flex:1;">${escapeTipsHtml(t.name)}</span>
                                <div style="display:flex; gap:6px; align-items:center;">
                                    <label style="font-size:0.8rem; color:#94a3b8;">Pozice:
                                        <select class="tip-select rank-select" style="min-width:64px; padding:4px 8px;">
                                            ${teamsInGroup.map((_, posIdx) => `<option value="${posIdx}" ${posIdx === idx ? 'selected' : ''}>${posIdx + 1}.</option>`).join('')}
                                        </select>
                                    </label>
                                    <button type="button" class="btn btn-secondary move-up-btn" style="padding:4px 9px; font-size:0.8rem;" title="Nahoru">▲</button>
                                    <button type="button" class="btn btn-secondary move-down-btn" style="padding:4px 9px; font-size:0.8rem;" title="Dolů">▼</button>
                                </div>
                            </li>
                        `).join('')}
                    </ul>
                </div>`;
            }).join('');

            tableEditorHtml = `
                <div style="margin-bottom:14px; color:#cbd5e1; font-size:0.92rem;">
                    Stav uloženého tipu tabulky: ${rawUserTableTip ? '<strong style="color:#4ade80;">✅ Uživatel má uložený tip tabulky</strong>' : '<strong style="color:#facc15;">⚠️ Uživatel zatím nemá uložený tip tabulky</strong>'}
                    · Trefené pozice: <strong>${userStats.tableCorrect || 0}</strong> · Odchylka: <strong>${userStats.tableDeviation || 0}</strong>
                </div>
                <form method="POST" action="/admin/tips/table/save" id="adminTableTipForm">
                    <input type="hidden" name="_csrf" value="${escapeTipsHtml(req.session.csrfToken || '')}">
                    <input type="hidden" name="season" value="${escapeTipsHtml(selectedSeason)}">
                    <input type="hidden" name="liga" value="${escapeTipsHtml(selectedLiga)}">
                    <input type="hidden" name="username" value="${escapeTipsHtml(selectedUsername)}">
                    <div style="display:grid; gap:16px;">
                        ${groupBlocksHtml}
                    </div>
                    <div style="display:flex; gap:12px; margin-top:16px; flex-wrap:wrap;">
                        <button type="submit" class="btn btn-primary">💾 Uložit tip tabulky</button>
                    </div>
                </form>
                ${rawUserTableTip ? `
                <form method="POST" action="/admin/tips/table/delete" style="margin-top:10px;" onsubmit="return confirm('Opravdu smazat tip tabulky uživatele ${escapeTipsHtml(selectedUsername)} pro ${escapeTipsHtml(selectedLiga)} (${escapeTipsHtml(selectedSeason)})?');">
                    <input type="hidden" name="_csrf" value="${escapeTipsHtml(req.session.csrfToken || '')}">
                    <input type="hidden" name="season" value="${escapeTipsHtml(selectedSeason)}">
                    <input type="hidden" name="liga" value="${escapeTipsHtml(selectedLiga)}">
                    <input type="hidden" name="username" value="${escapeTipsHtml(selectedUsername)}">
                    <button type="submit" class="btn btn-danger">🗑️ Smazat tip tabulky</button>
                </form>` : ''}
            `;
        }

        const html = `<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>🔐 Správa tipů – Admin</title>
    <link rel="stylesheet" href="/css/styles.css">
    <link rel="icon" href="/images/logo.png">
    <style>
        .tips-container {
            max-width: 1280px;
            margin: 0 auto;
            color: #f1f5f9;
        }
        .tips-topbar {
            display: flex;
            justify-content: space-between;
            align-items: center;
            gap: 12px;
            flex-wrap: wrap;
            margin-bottom: 18px;
            background: rgba(15, 23, 42, 0.85);
            padding: 18px 22px;
            border-radius: 14px;
            border: 1px solid rgba(251, 146, 60, 0.35);
        }
        .tips-filter-card, .tips-panel-card {
            background: rgba(15, 23, 42, 0.85);
            border: 1px solid rgba(148, 163, 184, 0.2);
            border-radius: 14px;
            padding: 18px 22px;
            margin-bottom: 18px;
        }
        .tips-filter-grid {
            display: flex;
            gap: 14px;
            align-items: end;
            flex-wrap: wrap;
        }
        .tips-field {
            display: flex;
            flex-direction: column;
            gap: 6px;
            min-width: 190px;
        }
        .tips-field label {
            font-size: 0.82rem;
            color: #94a3b8;
            font-weight: 600;
        }
        .tip-select, .tip-search-input {
            background: rgba(2, 6, 23, 0.85);
            color: #f8fafc;
            border: 1px solid rgba(148, 163, 184, 0.35);
            border-radius: 8px;
            padding: 8px 10px;
            font-size: 0.9rem;
        }
        .tip-num-input {
            width: 58px;
            background: rgba(2, 6, 23, 0.85);
            color: #f8fafc;
            border: 1px solid rgba(148, 163, 184, 0.35);
            border-radius: 8px;
            padding: 6px 8px;
            text-align: center;
            font-weight: 700;
        }
        .tip-inline-controls {
            display: flex;
            gap: 8px;
            align-items: center;
            flex-wrap: wrap;
        }
        .tips-tabs {
            display: flex;
            gap: 10px;
            margin-bottom: 16px;
            flex-wrap: wrap;
        }
        .tips-stats-strip {
            display: flex;
            gap: 16px;
            flex-wrap: wrap;
            background: rgba(2, 6, 23, 0.55);
            border: 1px solid rgba(148, 163, 184, 0.18);
            border-radius: 10px;
            padding: 12px 16px;
            margin-bottom: 16px;
            font-size: 0.9rem;
        }
        .tips-table {
            width: 100%;
            border-collapse: collapse;
        }
        .tips-table th {
            text-align: left;
            padding: 10px 12px;
            background: rgba(251, 146, 60, 0.15);
            color: #fdba74;
            font-size: 0.85rem;
            border-bottom: 1px solid rgba(251, 146, 60, 0.3);
        }
        .tips-table td {
            padding: 12px;
            border-bottom: 1px solid rgba(148, 163, 184, 0.15);
            vertical-align: middle;
        }
        .tip-badge {
            display: inline-block;
            padding: 2px 8px;
            border-radius: 999px;
            font-size: 0.76rem;
            font-weight: 700;
        }
        .tip-badge-type { background: rgba(56, 189, 248, 0.18); color: #7dd3fc; }
        .tip-badge-done { background: rgba(34, 197, 94, 0.18); color: #86efac; }
        .tip-badge-warn { background: rgba(245, 158, 11, 0.22); color: #fcd34d; }
        .tip-badge-lock { background: rgba(239, 68, 68, 0.18); color: #fca5a5; }
        .tip-badge-wait { background: rgba(148, 163, 184, 0.2); color: #cbd5e1; }
        .tip-badge-zero { background: rgba(239, 68, 68, 0.16); color: #fda4af; }
        .tips-alert-ok {
            background: rgba(34, 197, 94, 0.16);
            border: 1px solid rgba(34, 197, 94, 0.45);
            color: #bbf7d0;
            padding: 12px 16px;
            border-radius: 10px;
            margin-bottom: 16px;
        }
        .tips-alert-err {
            background: rgba(239, 68, 68, 0.16);
            border: 1px solid rgba(239, 68, 68, 0.45);
            color: #fecaca;
            padding: 12px 16px;
            border-radius: 10px;
            margin-bottom: 16px;
        }
        .table-group-card {
            background: rgba(2, 6, 23, 0.5);
            border: 1px solid rgba(148, 163, 184, 0.2);
            border-radius: 12px;
            padding: 14px 16px;
        }
        .admin-table-tip-list {
            list-style: none;
            margin: 0;
            padding: 0;
            display: flex;
            flex-direction: column;
            gap: 8px;
        }
        .admin-table-tip-item {
            display: flex;
            align-items: center;
            gap: 12px;
            background: rgba(15, 23, 42, 0.85);
            border: 1px solid rgba(148, 163, 184, 0.18);
            border-radius: 8px;
            padding: 8px 12px;
        }
        .rank-pill {
            min-width: 28px;
            font-weight: 800;
            color: #fb923c;
        }
    </style>
</head>
<body class="usersite">
    <main class="admin_site">
        <div class="tips-container">
            <div class="tips-topbar">
                <div>
                    <h1 style="margin:0; color:#fb923c;">🔐 Správa tipů</h1>
                    <div style="font-size:0.85rem; color:#94a3b8; margin-top:4px;">Zpětné doplnění, úprava a mazání tipů uživatelů (automaticky přepočítává body).</div>
                </div>
                <div style="display:flex; gap:10px; align-items:center; flex-wrap:wrap;">
                    <form method="POST" action="/admin/tips/lock" style="margin:0;">
                        <input type="hidden" name="_csrf" value="${escapeTipsHtml(req.session.csrfToken || '')}">
                        <button type="submit" class="btn btn-danger">🔒 Zamknout správu tipů</button>
                    </form>
                    <a href="/admin" class="btn btn-secondary">← Zpět do Adminu</a>
                </div>
            </div>

            ${msg ? `<div class="tips-alert-ok">✅ ${escapeTipsHtml(msg)}</div>` : ''}
            ${err ? `<div class="tips-alert-err">❌ ${escapeTipsHtml(err)}</div>` : ''}

            <div class="tips-filter-card">
                <form method="GET" action="/admin/tips" class="tips-filter-grid">
                    <input type="hidden" name="tab" value="${escapeTipsHtml(requestedTab)}">
                    <div class="tips-field">
                        <label for="filterSeason">Sezóna</label>
                        <select id="filterSeason" name="season" class="tip-select" onchange="this.form.submit()">
                            ${allSeasons.map(s => `<option value="${escapeTipsHtml(s)}" ${s === selectedSeason ? 'selected' : ''}>${escapeTipsHtml(s)}</option>`).join('')}
                        </select>
                    </div>
                    <div class="tips-field">
                        <label for="filterLiga">Liga</label>
                        <select id="filterLiga" name="liga" class="tip-select" onchange="this.form.submit()">
                            ${allLeagues.length > 0
                                ? allLeagues.map(l => `<option value="${escapeTipsHtml(l)}" ${l === selectedLiga ? 'selected' : ''}>${escapeTipsHtml(l)}</option>`).join('')
                                : '<option value="">Žádná liga</option>'}
                        </select>
                    </div>
                    <div class="tips-field">
                        <label for="filterUser">Uživatel</label>
                        <select id="filterUser" name="user" class="tip-select" onchange="this.form.submit()">
                            ${tipUsers.length > 0
                                ? tipUsers.map(u => `<option value="${escapeTipsHtml(u.username)}" ${u.username === selectedUsername ? 'selected' : ''}>${escapeTipsHtml(u.username)}</option>`).join('')
                                : '<option value="">Žádný uživatel</option>'}
                        </select>
                    </div>
                    <button type="submit" class="btn btn-primary">🔍 Načíst</button>
                </form>
            </div>

            <div class="tips-tabs">
                <a href="${escapeTipsHtml(buildTipsManagerRedirectUrl({ season: selectedSeason, liga: selectedLiga, user: selectedUsername, tab: 'matches' }))}"
                   class="btn ${requestedTab === 'matches' ? 'btn-warning' : 'btn-secondary'}">⚽ Tipy na zápasy (${filteredMatches.length})</a>
                <a href="${escapeTipsHtml(buildTipsManagerRedirectUrl({ season: selectedSeason, liga: selectedLiga, user: selectedUsername, tab: 'table' }))}"
                   class="btn ${requestedTab === 'table' ? 'btn-warning' : 'btn-secondary'}">📊 Tip tabulky ZČ</a>
            </div>

            ${!selectedUsername ? `
                <div class="tips-panel-card"><p style="color:#94a3b8; margin:0;">Nebyl nalezen žádný tipující uživatel.</p></div>
            ` : `
                <div class="tips-panel-card">
                    <div class="tips-stats-strip">
                        <span>👤 Uživatel: <strong>${escapeTipsHtml(selectedUsername)}</strong></span>
                        <span>🏆 Body ze zápasů: <strong>${userStats.correct || 0}</strong></span>
                        <span>📅 ZČ: <strong>${userStats.correctRegular || 0}/${userStats.totalRegular || 0}</strong></span>
                        <span>🎯 PO BO1: <strong>${userStats.playoffBO1Correct || 0}/${userStats.playoffBO1Tips || 0}</strong></span>
                        <span>🏅 PO Série: <strong>${userStats.playoffBOSeriesCorrect || 0}/${userStats.playoffBOSeriesTips || 0}</strong></span>
                        <span>📊 Tabulka: <strong>${userStats.tableCorrect || 0}</strong> přesně (odchylka ${userStats.tableDeviation || 0})</span>
                    </div>

                    ${requestedTab === 'matches' ? `
                        <div style="display:flex; gap:12px; margin-bottom:14px; flex-wrap:wrap; align-items:center;">
                            <input type="text" id="matchSearchInput" class="tip-search-input" placeholder="🔎 Filtrovat podle týmu nebo ID zápasu..." style="min-width:260px; flex:1;">
                            <select id="matchTippedFilter" class="tip-select">
                                <option value="all">Všechny zápasy</option>
                                <option value="0">Jen netipované</option>
                                <option value="1">Jen tipované</option>
                            </select>
                        </div>
                        ${filteredMatches.length === 0 ? `<p style="color:#94a3b8; margin:0;">V této lize a sezóně nejsou žádné zápasy.</p>` : `
                            <div style="overflow-x:auto;">
                                <table class="tips-table">
                                    <thead>
                                        <tr>
                                            <th>ID / Čas</th>
                                            <th>Zápas & Stav</th>
                                            <th>Aktuální tip</th>
                                            <th>Upravit / Doplnit tip</th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        ${matchRowsHtml}
                                    </tbody>
                                </table>
                            </div>
                        `}
                    ` : tableEditorHtml}
                </div>
            `}
        </div>
    </main>
    <script>
        (function() {
            const searchInput = document.getElementById('matchSearchInput');
            const tippedSelect = document.getElementById('matchTippedFilter');
            function filterMatchRows() {
                const q = (searchInput ? searchInput.value : '').trim().toLowerCase();
                const tf = tippedSelect ? tippedSelect.value : 'all';
                document.querySelectorAll('.match-tip-row').forEach(row => {
                    const text = row.getAttribute('data-search') || '';
                    const isTipped = row.getAttribute('data-tipped') || '0';
                    const matchesText = !q || text.includes(q);
                    const matchesTipped = tf === 'all' || isTipped === tf;
                    row.style.display = (matchesText && matchesTipped) ? '' : 'none';
                });
            }
            if (searchInput) searchInput.addEventListener('input', filterMatchRows);
            if (tippedSelect) tippedSelect.addEventListener('change', filterMatchRows);

            function syncGroupList(list) {
                const gKey = list.getAttribute('data-group');
                const items = Array.from(list.querySelectorAll('.admin-table-tip-item'));
                const ids = [];
                items.forEach((item, idx) => {
                    ids.push(item.getAttribute('data-team-id'));
                    const pill = item.querySelector('.rank-pill');
                    if (pill) pill.textContent = (idx + 1) + '.';
                    const sel = item.querySelector('.rank-select');
                    if (sel) sel.value = String(idx);
                });
                const hiddenInput = document.getElementById('order-input-' + gKey);
                if (hiddenInput) hiddenInput.value = ids.join(',');
            }

            document.querySelectorAll('.admin-table-tip-list').forEach(list => {
                list.addEventListener('click', (e) => {
                    const upBtn = e.target.closest('.move-up-btn');
                    const downBtn = e.target.closest('.move-down-btn');
                    if (!upBtn && !downBtn) return;
                    const item = e.target.closest('.admin-table-tip-item');
                    if (!item) return;
                    if (upBtn && item.previousElementSibling) {
                        list.insertBefore(item, item.previousElementSibling);
                    } else if (downBtn && item.nextElementSibling) {
                        list.insertBefore(item.nextElementSibling, item);
                    }
                    syncGroupList(list);
                });

                list.addEventListener('change', (e) => {
                    const sel = e.target.closest('.rank-select');
                    if (!sel) return;
                    const item = sel.closest('.admin-table-tip-item');
                    const targetIndex = parseInt(sel.value, 10);
                    const items = Array.from(list.querySelectorAll('.admin-table-tip-item'));
                    const currentIndex = items.indexOf(item);
                    if (isNaN(targetIndex) || targetIndex === currentIndex) return;
                    if (targetIndex < currentIndex) {
                        list.insertBefore(item, items[targetIndex]);
                    } else {
                        const refNode = items[targetIndex].nextElementSibling;
                        if (refNode) list.insertBefore(item, refNode);
                        else list.appendChild(item);
                    }
                    syncGroupList(list);
                });
            });
        })();
    </script>
</body>
</html>`;

        res.send(html);
    } catch (err) {
        console.error('Chyba při načítání /admin/tips:', err);
        res.status(500).send('Chyba při načítání správy tipů: ' + escapeHtml(err.message));
    }
});

router.post('/tips/unlock', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }

    const season = typeof req.body.season === 'string' ? req.body.season : '';
    const liga = typeof req.body.liga === 'string' ? req.body.liga : '';
    const user = typeof req.body.user === 'string' ? req.body.user : '';
    const tab = req.body.tab === 'table' ? 'table' : 'matches';

    const lockUntil = req.session?.tipsManagerLockUntil || 0;
    if (lockUntil > Date.now()) {
        return res.redirect(buildTipsManagerRedirectUrl({
            season, liga, user, tab, err: 'Příliš mnoho neúspěšných pokusů. Počkejte prosím.'
        }));
    }

    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const isValid = await verifyTipsManagerPassword(password);

    if (!isValid) {
        req.session.tipsManagerFailedAttempts = (req.session.tipsManagerFailedAttempts || 0) + 1;
        if (req.session.tipsManagerFailedAttempts >= TIPS_MANAGER_MAX_ATTEMPTS) {
            req.session.tipsManagerLockUntil = Date.now() + TIPS_MANAGER_LOCK_DURATION_MS;
            req.session.tipsManagerFailedAttempts = 0;
            await logAdminAction(
                req.session.user,
                'TIPS_MANAGER_LOCKED',
                'Překročen počet neúspěšných pokusů o odemčení správy tipů',
                'admin',
                null,
                req,
                'critical',
                false
            );
        } else {
            await logAdminAction(
                req.session.user,
                'TIPS_MANAGER_UNLOCK_FAILED',
                `Neplatné heslo pro správu tipů (pokus ${req.session.tipsManagerFailedAttempts}/${TIPS_MANAGER_MAX_ATTEMPTS})`,
                'admin',
                null,
                req,
                'warning',
                false
            );
        }
        return res.redirect(buildTipsManagerRedirectUrl({
            season, liga, user, tab, err: 'Nesprávné heslo pro správu tipů.'
        }));
    }

    req.session.tipsManagerFailedAttempts = 0;
    delete req.session.tipsManagerLockUntil;
    req.session.tipsManagerUnlockedAt = Date.now();
    await logAdminAction(req.session.user, 'TIPS_MANAGER_UNLOCK', 'Odemčena sekce Správa tipů', 'admin', null, req);

    return res.redirect(buildTipsManagerRedirectUrl({ season, liga, user, tab }));
});

router.post('/tips/lock', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    delete req.session.tipsManagerUnlockedAt;
    await logAdminAction(req.session.user, 'TIPS_MANAGER_LOCK', 'Uzamčena sekce Správa tipů', 'admin', null, req);
    return res.redirect('/admin/tips');
});

router.post('/tips/match/save', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    if (!isTipsManagerUnlocked(req)) {
        return res.redirect('/admin/tips?err=' + encodeURIComponent('Relace správy tipů vypršela, zadejte heslo znovu.'));
    }

    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const seasonParam = typeof req.body.season === 'string' ? req.body.season : '';
    const ligaParam = typeof req.body.liga === 'string' ? req.body.liga : '';
    const matchId = Number.parseInt(req.body.matchId, 10);

    if (!username || username.toLowerCase() === 'admin' || !Number.isSafeInteger(matchId)) {
        return res.redirect(buildTipsManagerRedirectUrl({
            season: seasonParam, liga: ligaParam, user: username, err: 'Neplatný uživatel nebo ID zápasu.'
        }));
    }

    try {
        const [matches, users] = await Promise.all([Matches.findAll(), Users.findAll()]);
        const match = matches.find(m => Number(m.id) === matchId);
        if (!match) {
            return res.redirect(buildTipsManagerRedirectUrl({
                season: seasonParam, liga: ligaParam, user: username, err: `Zápas #${matchId} nebyl nalezen.`
            }));
        }

        const user = users.find(u => u.username === username);
        if (!user) {
            return res.redirect(buildTipsManagerRedirectUrl({
                season: match.season || seasonParam, liga: match.liga || ligaParam, user: username, err: `Uživatel ${username} nebyl nalezen.`
            }));
        }

        const season = match.season || seasonParam;
        const liga = match.liga || ligaParam;
        const storedMatchId = Number(match.id);
        const isPlayoff = !!match.isPlayoff;
        const bo = Number(match.bo) || (isPlayoff ? 7 : 1);

        let updatedTipFields;
        let tipSummaryText = '';

        if (isPlayoff && bo === 1) {
            const scoreHome = Number.parseInt(req.body.scoreHome, 10);
            const scoreAway = Number.parseInt(req.body.scoreAway, 10);
            if (!Number.isInteger(scoreHome) || !Number.isInteger(scoreAway) || scoreHome < 0 || scoreAway < 0) {
                return res.redirect(buildTipsManagerRedirectUrl({
                    season, liga, user: username, anchor: `match-${storedMatchId}`, err: 'Zadejte platné nezáporné skóre pro Playoff BO1.'
                }));
            }
            if (scoreHome === scoreAway) {
                return res.redirect(buildTipsManagerRedirectUrl({
                    season, liga, user: username, anchor: `match-${storedMatchId}`, err: 'V Playoff BO1 nemůže tip skončit remízou (rozdílné skóre určí vítěze).'
                }));
            }
            const winner = scoreHome > scoreAway ? 'home' : 'away';
            updatedTipFields = { matchId: storedMatchId, winner, scoreHome, scoreAway };
            tipSummaryText = `${scoreHome}:${scoreAway} (${winner})`;
        } else if (isPlayoff && bo > 1) {
            const winner = req.body.winner;
            const loserWins = Number.parseInt(req.body.loserWins, 10);
            const maxLoserWins = Math.floor(bo / 2);
            if (winner !== 'home' && winner !== 'away') {
                return res.redirect(buildTipsManagerRedirectUrl({
                    season, liga, user: username, anchor: `match-${storedMatchId}`, err: 'Vyberte platného vítěze série.'
                }));
            }
            if (!Number.isInteger(loserWins) || loserWins < 0 || loserWins > maxLoserWins) {
                return res.redirect(buildTipsManagerRedirectUrl({
                    season, liga, user: username, anchor: `match-${storedMatchId}`, err: `Počet prohraných zápasů v sérii BO${bo} musí být mezi 0 a ${maxLoserWins}.`
                }));
            }
            updatedTipFields = { matchId: storedMatchId, winner, loserWins };
            tipSummaryText = `${winner}, poražený ${loserWins}`;
        } else {
            const winner = req.body.winner;
            if (winner !== 'home' && winner !== 'away') {
                return res.redirect(buildTipsManagerRedirectUrl({
                    season, liga, user: username, anchor: `match-${storedMatchId}`, err: 'Vyberte platného vítěze zápasu.'
                }));
            }
            updatedTipFields = { matchId: storedMatchId, winner };
            tipSummaryText = winner;
        }

        if (!user.tips) user.tips = {};
        if (!user.tips[season]) user.tips[season] = {};
        if (!Array.isArray(user.tips[season][liga])) user.tips[season][liga] = [];

        const existingIndex = user.tips[season][liga].findIndex(t => Number(t.matchId) === storedMatchId);
        if (existingIndex !== -1) {
            user.tips[season][liga][existingIndex] = updatedTipFields;
        } else {
            user.tips[season][liga].push(updatedTipFields);
        }

        await Users.updateOne({ username }, user);
        await evaluateAndAssignPoints(liga, season);
        await logAdminAction(
            req.session.user,
            'ADMIN_TIP_EDIT',
            `Upraven tip uživatele ${username} na zápas #${storedMatchId} (${match.homeTeam || ''} vs ${match.awayTeam || ''}, ${liga} ${season}): ${tipSummaryText}`,
            'match_tip',
            storedMatchId,
            req
        );

        return res.redirect(buildTipsManagerRedirectUrl({
            season,
            liga,
            user: username,
            anchor: `match-${storedMatchId}`,
            msg: `Tip uživatele ${username} na zápas #${storedMatchId} byl uložen a body přepočítány.`
        }));
    } catch (err) {
        console.error('Chyba při ukládání tipu v /admin/tips/match/save:', err);
        return res.redirect(buildTipsManagerRedirectUrl({
            season: seasonParam, liga: ligaParam, user: username, err: `Chyba při ukládání tipu: ${err.message}`
        }));
    }
});

router.post('/tips/match/delete', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    if (!isTipsManagerUnlocked(req)) {
        return res.redirect('/admin/tips?err=' + encodeURIComponent('Relace správy tipů vypršela, zadejte heslo znovu.'));
    }

    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const seasonParam = typeof req.body.season === 'string' ? req.body.season : '';
    const ligaParam = typeof req.body.liga === 'string' ? req.body.liga : '';
    const matchId = Number.parseInt(req.body.matchId, 10);

    if (!username || username.toLowerCase() === 'admin' || !Number.isSafeInteger(matchId)) {
        return res.redirect(buildTipsManagerRedirectUrl({
            season: seasonParam, liga: ligaParam, user: username, err: 'Neplatný uživatel nebo ID zápasu.'
        }));
    }

    try {
        const [matches, users] = await Promise.all([Matches.findAll(), Users.findAll()]);
        const match = matches.find(m => Number(m.id) === matchId);
        const season = match?.season || seasonParam;
        const liga = match?.liga || ligaParam;
        const user = users.find(u => u.username === username);

        if (!user) {
            return res.redirect(buildTipsManagerRedirectUrl({
                season, liga, user: username, err: `Uživatel ${username} nebyl nalezen.`
            }));
        }

        const existingList = user.tips?.[season]?.[liga];
        if (Array.isArray(existingList)) {
            user.tips[season][liga] = existingList.filter(t => Number(t.matchId) !== matchId);
            await Users.updateOne({ username }, user);
            await evaluateAndAssignPoints(liga, season);
        }

        await logAdminAction(
            req.session.user,
            'ADMIN_TIP_DELETE',
            `Smazán tip uživatele ${username} na zápas #${matchId} (${liga} ${season})`,
            'match_tip',
            matchId,
            req
        );

        return res.redirect(buildTipsManagerRedirectUrl({
            season,
            liga,
            user: username,
            anchor: `match-${matchId}`,
            msg: `Tip uživatele ${username} na zápas #${matchId} byl smazán a body přepočítány.`
        }));
    } catch (err) {
        console.error('Chyba při mazání tipu v /admin/tips/match/delete:', err);
        return res.redirect(buildTipsManagerRedirectUrl({
            season: seasonParam, liga: ligaParam, user: username, err: `Chyba při mazání tipu: ${err.message}`
        }));
    }
});

router.post('/tips/table/save', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    if (!isTipsManagerUnlocked(req)) {
        return res.redirect('/admin/tips?err=' + encodeURIComponent('Relace správy tipů vypršela, zadejte heslo znovu.'));
    }

    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const season = typeof req.body.season === 'string' ? req.body.season : '';
    const liga = typeof req.body.liga === 'string' ? req.body.liga : '';
    const orderMap = req.body.order;

    if (!username || username.toLowerCase() === 'admin' || !season || !liga || !orderMap || typeof orderMap !== 'object') {
        return res.redirect(buildTipsManagerRedirectUrl({
            season, liga, user: username, tab: 'table', err: 'Chybí povinná data pro uložení tipu tabulky.'
        }));
    }

    try {
        const [users, teams, allSeasonData, tableTipsData] = await Promise.all([
            Users.findAll(),
            Teams.findAll(),
            Leagues.findAll(),
            TableTips.findAll()
        ]);

        const user = users.find(u => u.username === username);
        if (!user) {
            return res.redirect(buildTipsManagerRedirectUrl({
                season, liga, user: username, tab: 'table', err: `Uživatel ${username} nebyl nalezen.`
            }));
        }

        const leagueObj = (allSeasonData?.[season]?.leagues || []).find(l => l.name === liga) || { isMultigroup: false };
        const isMultigroup = !!leagueObj.isMultigroup;
        let teamsInLiga = teams.filter(t => t.season === season && t.liga === liga && t.active === true);
        if (teamsInLiga.length === 0) {
            teamsInLiga = teams.filter(t => t.season === season && t.liga === liga);
        }

        const groupedTeams = {};
        teamsInLiga.forEach(t => {
            const gKey = isMultigroup ? String(t.group || 1) : 'default';
            if (!groupedTeams[gKey]) groupedTeams[gKey] = [];
            groupedTeams[gKey].push(t);
        });

        const groupKeys = Object.keys(groupedTeams);
        if (groupKeys.length === 0) {
            return res.redirect(buildTipsManagerRedirectUrl({
                season, liga, user: username, tab: 'table', err: 'Pro tuto ligu nejsou evidovány žádné týmy.'
            }));
        }

        const sanitizedOrder = {};
        for (const gKey of groupKeys) {
            const expectedIds = groupedTeams[gKey].map(t => Number(t.id)).sort((a, b) => a - b);
            const rawVal = orderMap[gKey];
            const parsedIds = String(rawVal || '')
                .split(',')
                .map(s => Number.parseInt(s.trim(), 10))
                .filter(n => Number.isFinite(n));

            const sortedParsed = [...new Set(parsedIds)].sort((a, b) => a - b);
            if (parsedIds.length !== expectedIds.length || sortedParsed.length !== expectedIds.length ||
                !expectedIds.every((id, idx) => id === sortedParsed[idx])) {
                return res.redirect(buildTipsManagerRedirectUrl({
                    season, liga, user: username, tab: 'table', err: `Neplatné pořadí týmů pro skupinu "${gKey}".`
                }));
            }
            sanitizedOrder[gKey] = parsedIds;
        }

        if (!tableTipsData[season]) tableTipsData[season] = {};
        if (!tableTipsData[season][liga]) tableTipsData[season][liga] = {};
        tableTipsData[season][liga][username] = sanitizedOrder;

        await TableTips.replaceAll(tableTipsData);
        await evaluateRegularSeasonTable(season, liga);

        await logAdminAction(
            req.session.user,
            'ADMIN_TABLE_TIP_EDIT',
            `Upraven tip tabulky uživatele ${username} pro ${liga} (${season})`,
            'table_tip',
            null,
            req
        );

        return res.redirect(buildTipsManagerRedirectUrl({
            season,
            liga,
            user: username,
            tab: 'table',
            msg: `Tip tabulky uživatele ${username} pro ${liga} (${season}) byl uložen.`
        }));
    } catch (err) {
        console.error('Chyba při ukládání tipu tabulky v /admin/tips/table/save:', err);
        return res.redirect(buildTipsManagerRedirectUrl({
            season, liga, user: username, tab: 'table', err: `Chyba při ukládání tipu tabulky: ${err.message}`
        }));
    }
});

router.post('/tips/table/delete', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
        return res.status(403).send('Neplatný CSRF token');
    }
    if (!isTipsManagerUnlocked(req)) {
        return res.redirect('/admin/tips?err=' + encodeURIComponent('Relace správy tipů vypršela, zadejte heslo znovu.'));
    }

    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const season = typeof req.body.season === 'string' ? req.body.season : '';
    const liga = typeof req.body.liga === 'string' ? req.body.liga : '';

    if (!username || username.toLowerCase() === 'admin' || !season || !liga) {
        return res.redirect(buildTipsManagerRedirectUrl({
            season, liga, user: username, tab: 'table', err: 'Chybí povinná data pro smazání tipu tabulky.'
        }));
    }

    try {
        const tableTipsData = await TableTips.findAll();
        if (tableTipsData?.[season]?.[liga] && Object.prototype.hasOwnProperty.call(tableTipsData[season][liga], username)) {
            delete tableTipsData[season][liga][username];
            await TableTips.replaceAll(tableTipsData);
        }

        await evaluateRegularSeasonTable(season, liga);

        const user = await Users.findOne({ username });
        if (user?.stats?.[season]?.[liga]) {
            user.stats[season][liga].tableCorrect = 0;
            user.stats[season][liga].tableDeviation = 0;
            await Users.updateOne({ username }, user);
        }

        await logAdminAction(
            req.session.user,
            'ADMIN_TABLE_TIP_DELETE',
            `Smazán tip tabulky uživatele ${username} pro ${liga} (${season})`,
            'table_tip',
            null,
            req
        );

        return res.redirect(buildTipsManagerRedirectUrl({
            season,
            liga,
            user: username,
            tab: 'table',
            msg: `Tip tabulky uživatele ${username} pro ${liga} (${season}) byl smazán.`
        }));
    } catch (err) {
        console.error('Chyba při mazání tipu tabulky v /admin/tips/table/delete:', err);
        return res.redirect(buildTipsManagerRedirectUrl({
            season, liga, user: username, tab: 'table', err: `Chyba při mazání tipu tabulky: ${err.message}`
        }));
    }
});

// ==========================================
// FAQ – SPRÁVA OTÁZEK A ODPOVĚDÍ
// ==========================================
function escapeHtmlFaq(value = '') {
    return String(value).replace(/[&<>"']/g, (char) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[char]));
}

/* FAQ odpověď: čistý text se převede na HTML (odstavce), HTML zůstane jak je (zpětná kompatibilita)*/
function faqAnswerToHtml(raw) {
    const text = String(raw || '').trim();
    if (!text) return '';
    if (/<[a-z][\s\S]*>/i.test(text)) return text;
    const escaped = text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    return escaped
        .split(/\n{2,}/)
        .map(p => `<p>${p.replace(/\n/g, '<br>')}</p>`)
        .join('');
}

// FAQ odpověď pro textarea: HTML → čistý text (editace bez HTML)
function faqHtmlToText(html) {
    return String(html || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

router.get('/faq', requireAdmin, async (req, res) => {
    try {
        const items = (await Faq.findAll() || [])
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
        const csrfToken = req.session.csrfToken || '';

        const itemCards = items.map(item => `
            <div class="faq-card ${item.active === false ? 'faq-card--inactive' : ''}">
                <form method="POST" action="/admin/faq/save" class="faq-form">
                    <input type="hidden" name="_csrf" value="${escapeHtmlFaq(csrfToken)}">
                    <input type="hidden" name="id" value="${escapeHtmlFaq(item.id || '')}">
                    <div class="faq-form__row">
                        <div class="faq-field faq-field--grow">
                            <label>Otázka</label>
                            <input type="text" name="question" value="${escapeHtmlFaq(item.question)}" required>
                        </div>
                        <div class="faq-field faq-field--order">
                            <label>Pořadí</label>
                            <input type="number" name="order" value="${item.order ?? 0}" min="0">
                        </div>
                        <label class="faq-active">
                            <input type="checkbox" name="active" ${item.active !== false ? 'checked' : ''}>
                            <span>Aktivní</span>
                        </label>
                    </div>
                    <div class="faq-field">
                        <label>Odpověď <span class="faq-hint">(čistý text – prázdný řádek = nový odstavec)</span></label>
                        <textarea name="answer" rows="4">${escapeHtmlFaq(faqHtmlToText(item.answer))}</textarea>
                    </div>
                    <div class="faq-form__actions">
                        <button type="submit" class="faq-btn faq-btn--save">Uložit</button>
                    </div>
                </form>
                <form method="POST" action="/admin/faq/delete" class="faq-delete-form" onsubmit="return confirm('Smazat tuto FAQ otázku?');">
                    <input type="hidden" name="_csrf" value="${escapeHtmlFaq(csrfToken)}">
                    <input type="hidden" name="id" value="${escapeHtmlFaq(item.id || '')}">
                    <button type="submit" class="faq-btn faq-btn--delete">Smazat</button>
                </form>
            </div>
        `).join('');

        const html = `<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>FAQ – Admin</title>
    <link rel="stylesheet" href="/css/modern-design.css">
    <link rel="icon" href="/images/logo.png">
    <style>
        * { box-sizing: border-box; }
        body { background: #0d0d0d; color: #eee; font-family: 'Plus Jakarta Sans', sans-serif; margin: 0; padding: 32px 20px 60px; }
        .faq-wrap { max-width: 900px; margin: 0 auto; }
        .faq-back { display: inline-block; color: #00d4ff; text-decoration: none; font-size: 13px; font-weight: 600; margin-bottom: 18px; }
        .faq-back:hover { text-decoration: underline; }
        .faq-title { font-size: 26px; font-weight: 800; margin: 0 0 6px; color: #fff; }
        .faq-sub { color: #888; font-size: 14px; margin-bottom: 26px; line-height: 1.5; }
        .faq-card, .faq-add { background: #161616; border: 1px solid #2a2a2a; border-radius: 14px; padding: 20px; margin-bottom: 16px; }
        .faq-add { border-color: rgba(0,212,255,0.35); }
        .faq-add h2 { font-size: 15px; margin: 0 0 16px; color: #00d4ff; font-weight: 700; }
        .faq-card--inactive { opacity: 0.55; }
        .faq-form__row { display: flex; gap: 14px; align-items: flex-end; flex-wrap: wrap; }
        .faq-field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
        .faq-field--grow { flex: 1; min-width: 240px; }
        .faq-field--order { width: 90px; }
        .faq-field label { color: #999; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.4px; }
        .faq-hint { color: #666; text-transform: none; letter-spacing: 0; font-weight: 400; }
        .faq-field input[type="text"], .faq-field input[type="number"], .faq-field textarea {
            width: 100%; padding: 10px 12px; background: #0f0f0f; color: #fff;
            border: 1px solid #333; border-radius: 9px; font-size: 14px; font-family: inherit;
            transition: border-color 0.15s;
        }
        .faq-field input:focus, .faq-field textarea:focus { outline: none; border-color: #00d4ff; }
        .faq-field textarea { resize: vertical; min-height: 90px; }
        .faq-active { display: flex; align-items: center; gap: 8px; padding-bottom: 10px; cursor: pointer; color: #ccc; font-size: 13px; font-weight: 600; }
        .faq-active input { accent-color: #00d4ff; width: 16px; height: 16px; }
        .faq-form__actions { display: flex; gap: 10px; margin-top: 4px; }
        .faq-btn { padding: 9px 20px; border: none; border-radius: 9px; font-size: 13px; font-weight: 700; cursor: pointer; transition: filter 0.15s, background 0.15s; }
        .faq-btn:hover { filter: brightness(1.15); }
        .faq-btn--save { background: #00d4ff; color: #000; }
        .faq-btn--delete { background: transparent; color: #f87171; border: 1px solid #7f1d1d; }
        .faq-btn--delete:hover { background: #7f1d1d; color: #fff; filter: none; }
        .faq-delete-form { margin-top: 12px; }
        .faq-empty { text-align: center; color: #666; padding: 40px 0; font-size: 14px; }
        @media (max-width: 640px) { .faq-field--order { width: 100%; } }
    </style>
</head>
<body>
    <div class="faq-wrap">
        <a class="faq-back" href="/admin">← Zpět do adminu</a>
        <h1 class="faq-title">FAQ</h1>
        <div class="faq-sub">Otázky a odpovědi zobrazené uživatelům na stránce /faq. Odpověď může obsahovat HTML (odstavce, odrážky, odkazy).</div>

        <div class="faq-add">
            <h2>+ Nová otázka</h2>
            <form method="POST" action="/admin/faq/save" class="faq-form">
                <input type="hidden" name="_csrf" value="${escapeHtmlFaq(csrfToken)}">
                <div class="faq-form__row">
                    <div class="faq-field faq-field--grow">
                        <label>Otázka</label>
                        <input type="text" name="question" required>
                    </div>
                    <div class="faq-field faq-field--order">
                        <label>Pořadí</label>
                        <input type="number" name="order" value="0" min="0">
                    </div>
                    <label class="faq-active">
                        <input type="checkbox" name="active" checked>
                        <span>Aktivní</span>
                    </label>
                </div>
                <div class="faq-field">
                    <label>Odpověď <span class="faq-hint">(čistý text – prázdný řádek = nový odstavec)</span></label>
                    <textarea name="answer" rows="4"></textarea>
                </div>
                <div class="faq-form__actions">
                    <button type="submit" class="faq-btn faq-btn--save">Přidat</button>
                </div>
            </form>
        </div>

        ${itemCards || '<p class="faq-empty">Zatím žádné FAQ položky.</p>'}
    </div>
</body>
</html>`;
        res.send(html);
    } catch (err) {
        console.error('Chyba v /admin/faq:', err);
        res.status(500).send('Chyba serveru.');
    }
});

router.post('/faq/save', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    try {
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).send('Neplatný CSRF token');
        }
        const { id, question, answer, order, active } = req.body;
        const questionTrim = (question || '').trim();
        if (!questionTrim) return res.redirect('/admin/faq');

        const items = (await Faq.findAll() || []).map(item => ({
            id: item.id || crypto.randomUUID(),
            question: item.question,
            answer: item.answer,
            order: item.order ?? 0,
            active: item.active !== false,
            createdAt: item.createdAt || new Date().toISOString()
        }));

        const entry = {
            id: id || crypto.randomUUID(),
            question: questionTrim,
            answer: faqAnswerToHtml(answer),
            order: parseInt(order, 10) || 0,
            active: active === 'on',
            createdAt: new Date().toISOString()
        };

        const idx = items.findIndex(i => i.id === entry.id);
        if (idx >= 0) {
            entry.createdAt = items[idx].createdAt;
            items[idx] = entry;
        } else {
            items.push(entry);
        }

        await Faq.replaceAll(items);
        await logAdminAction(req.session.user, 'FAQ_SAVE', `Uložena FAQ otázka: ${questionTrim}`, 'faq', entry.id, req);
        res.redirect('/admin/faq');
    } catch (err) {
        console.error('Chyba v /admin/faq/save:', err);
        res.status(500).send('Chyba serveru.');
    }
});

router.post('/faq/delete', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    try {
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).send('Neplatný CSRF token');
        }
        const { id } = req.body;
        const items = (await Faq.findAll() || []).filter(item => item.id !== id);
        await Faq.replaceAll(items);
        await logAdminAction(req.session.user, 'FAQ_DELETE', `Smazána FAQ otázka id=${id}`, 'faq', id, req);
        res.redirect('/admin/faq');
    } catch (err) {
        console.error('Chyba v /admin/faq/delete:', err);
        res.status(500).send('Chyba serveru.');
    }
});

// =========================================================
// PÁROVÁNÍ TÝMŮ NAPŘÍČ LIGAMI/SEZÓNAMI (H2H)
// =========================================================

router.get('/team-links', requireAdmin, async (req, res) => {
    try {
        const [teams, links, exclusions] = await Promise.all([
            Teams.findAll().catch(() => []),
            TeamLinks.findAll().catch(() => []),
            TeamLinkExclusions.findAll().catch(() => [])
        ]);
        const teamList = Array.isArray(teams) ? teams : [];
        const linkList = Array.isArray(links) ? links : [];
        const exclusionList = (Array.isArray(exclusions) ? exclusions : [])
            .map(e => ({ id: e.id, teamIds: (e.teamIds || []).map(String).filter(Boolean) }))
            .filter(e => e.teamIds.length >= 2);
        const exclKey = (a, b) => [String(a), String(b)].sort().join('|');
        const excludedPairs = new Set(exclusionList.map(e => exclKey(e.teamIds[0], e.teamIds[1])));
        const teamById = {};
        teamList.forEach(t => { teamById[String(t.id)] = t; });

        // Duplicitní týmy: stejný ID nebo stejný název (case-insensitive) napříč sezónami/ligami
        const normName = (s) => String(s || '').trim().toLowerCase();
        const byIdMap = {}, byNameMap = {};
        teamList.forEach(t => {
            (byIdMap[String(t.id)] = byIdMap[String(t.id)] || []).push(t);
            const nk = normName(t.name);
            if (nk) (byNameMap[nk] = byNameMap[nk] || []).push(t);
        });
        const dupInfo = (t) => {
            const idDups = (byIdMap[String(t.id)] || []).filter(x => x !== t);
            const nameDups = (byNameMap[normName(t.name)] || []).filter(x => x !== t);
            const parts = [];
            if (idDups.length) parts.push(`stejný ID: ${idDups.map(x => `${x.name} (${x.liga || '?'} · ${x.season || '?'})`).join(', ')}`);
            if (nameDups.length) parts.push(`stejný název: ${nameDups.map(x => `${x.name} (${x.liga || '?'} · ${x.season || '?'})`).join(', ')}`);
            return parts;
        };

        // Paleta barev pro jednotlivá párování
        const PALETTE = ['#ff5500','#3b82f6','#22c55e','#eab308','#a855f7','#ec4899','#14b8a6','#f97316','#6366f1','#84cc16','#f43f5e','#06b6d4','#d946ef','#ffd700','#10b981','#8b5cf6'];
        const teamGroupColor = {};
        linkList.forEach((g, gi) => {
            const color = PALETTE[gi % PALETTE.length];
            (g.teamIds || []).forEach(id => { teamGroupColor[String(id)] = color; });
        });

        // Výchozí duplicitní skupiny (stejný ID nebo název) – union-find přes byIdMap/byNameMap
        const teamIndex = new Map(teamList.map((t, i) => [t, i]));
        const parent = teamList.map((_, i) => i);
        const findRoot = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
        const unionTeams = (a, b) => { const ra = findRoot(a), rb = findRoot(b); if (ra !== rb) parent[rb] = ra; };
        const unionGroup = (arr) => {
            for (let i = 0; i < arr.length; i++) {
                for (let j = i + 1; j < arr.length; j++) {
                    const a = teamIndex.get(arr[i]), b = teamIndex.get(arr[j]);
                    if (a === undefined || b === undefined) continue;
                    if (excludedPairs.has(exclKey(arr[i].id, arr[j].id))) continue;
                    unionTeams(a, b);
                }
            }
        };
        Object.values(byIdMap).forEach(unionGroup);
        Object.values(byNameMap).forEach(unionGroup);
        const defaultGroupsMap = {};
        teamList.forEach((t, i) => { const r = findRoot(i); (defaultGroupsMap[r] = defaultGroupsMap[r] || []).push(t); });
        const defaultGroups = Object.values(defaultGroupsMap).filter(g => g.length > 1)
            .sort((a, b) => b.length - a.length || String(a[0].name).localeCompare(String(b[0].name), 'cs'));
        const defaultColorById = {};
        defaultGroups.forEach((g, di) => {
            const color = PALETTE[(linkList.length + di) % PALETTE.length];
            g.forEach(t => { defaultColorById[String(t.id)] = color; });
        });

        // Existující skupiny
        const groupCards = linkList.map((g, gi) => {
            const color = PALETTE[gi % PALETTE.length];
            const ids = (g.teamIds || []).map(String);
            const members = ids.map(id => {
                const t = teamById[id];
                const label = t ? `${t.name} (${t.liga || '?'} · ${t.season || '?'})` : `ID ${id} (tým nenalezen)`;
                const dupBadge = t && dupInfo(t).length ? ` <span class="tl-dup" title="${escapeHtmlFaq(dupInfo(t).join(' | '))}">🔗</span>` : '';
                return `<span class="tl-member">${escapeHtmlFaq(label)}${dupBadge}</span>`;
            }).join('');
            return `
            <div class="tl-group">
                <div style="display:flex; align-items:center; gap:8px; min-width:0;">
                    <span class="tl-swatch" style="background:${color};" title="Barva skupiny ${gi + 1}"></span>
                    <span style="font-size:11px; font-weight:800; color:${color}; white-space:nowrap;">#${gi + 1}</span>
                    <div class="tl-group__members">${members}</div>
                </div>
                <form method="POST" action="/admin/team-links/delete" onsubmit="return confirm('Zrušit toto párování?');">
                    <input type="hidden" name="_csrf" value="${escapeHtmlFaq(req.session.csrfToken || '')}">
                    <input type="hidden" name="id" value="${escapeHtmlFaq(g.id || '')}">
                    <button type="submit" class="faq-btn faq-btn--delete">Zrušit</button>
                </form>
            </div>`;
        }).join('');

        // Týmy seskupené: sezóna → liga → týmy
        const bySeason = {};
        teamList.forEach(t => {
            const season = t.season || 'Bez sezóny';
            const liga = t.liga || 'Bez ligy';
            if (!bySeason[season]) bySeason[season] = {};
            if (!bySeason[season][liga]) bySeason[season][liga] = [];
            bySeason[season][liga].push(t);
        });
        const seasonsSorted = Object.keys(bySeason).sort().reverse();

        const teamPickerHtml = seasonsSorted.map(season => {
            const ligas = Object.keys(bySeason[season]).sort();
            const ligaBlocks = ligas.map(liga => {
                const teamsInLiga = bySeason[season][liga].slice().sort((a, b) => String(a.name).localeCompare(String(b.name), 'cs'));
                const checkboxes = teamsInLiga.map(t => {
                    const dups = dupInfo(t);
                    const dupBadge = dups.length ? `<span class="tl-dup" title="${escapeHtmlFaq(dups.join(' | '))}">🔗</span>` : '';
                    const gColor = teamGroupColor[String(t.id)];
                    const dColor = defaultColorById[String(t.id)];
                    const dotColor = gColor || dColor;
                    const dotTitle = gColor ? 'Součást ručního párování' : 'Výchozí duplicitní skupina (stejný ID/název)';
                    const groupDot = dotColor ? `<span class="tl-swatch" style="background:${dotColor};" title="${dotTitle}"></span>` : '';
                    return `
                    <label class="tl-team">
                        <input type="checkbox" name="teamIds" value="${escapeHtmlFaq(String(t.id))}" data-tid="${escapeHtmlFaq(String(t.id))}" data-tname="${escapeHtmlFaq(normName(t.name))}" data-gcolor="${escapeHtmlFaq(gColor || '')}" data-dcolor="${escapeHtmlFaq(dColor || '')}">
                        <span>${groupDot}${escapeHtmlFaq(t.name)}${t.active === false ? ' <em>(neaktivní)</em>' : ''}${dupBadge}</span>
                    </label>`;
                }).join('');
                return `<div class="tl-liga"><div class="tl-liga__title">${escapeHtmlFaq(liga)}</div><div class="tl-liga__teams">${checkboxes}</div></div>`;
            }).join('');
            return `<details class="tl-season" ${season === seasonsSorted[0] ? 'open' : ''}>
                <summary>Sezóna ${escapeHtmlFaq(season)}</summary>
                ${ligaBlocks}
            </details>`;
        }).join('');

        const html = `<!DOCTYPE html>
<html lang="cs">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Párování týmů – Admin</title>
<link rel="stylesheet" href="/css/modern-design.css">
<link rel="icon" href="/images/logo.png">
</head>
<body class="usersite">
<main class="tl-wrap">
    <h1>🔗 Párování týmů</h1>
    <p class="tl-sub">Spoj týmy, které představují stejný reálný tým v různých ligách nebo sezónách (např. Kanada v MS a na Olympiádě). Spárované týmy se započítávají do H2H statistik v detailu zápasu.</p>

    <h2 style="font-size: 15px; font-weight: 800; color: #fff; margin: 0 0 10px;">Aktivní párování (${linkList.length})</h2>
    <div class="tl-groups">
        ${groupCards || '<p class="tl-empty">Zatím žádná párování.</p>'}
    </div>

    ${defaultGroups.length ? `
    <details class="tl-season" style="margin-top: 14px;">
        <summary>Výchozí duplicitní skupiny (${defaultGroups.length}) – stejný ID nebo název <span style="font-weight:400; color:#888; font-size:11px;">(✕ u týmu = vyloučit z propojení, s potvrzením)</span></summary>
        <div class="tl-groups" style="padding: 0 14px 12px;">
            ${defaultGroups.map((g, di) => {
                const color = PALETTE[(linkList.length + di) % PALETTE.length];
                const members = g.map(t => {
                    const others = g.filter(x => x !== t).map(x => String(x.id)).join(',');
                    return `<span class="tl-member">${escapeHtmlFaq(t.name)} <em style="color: var(--text-muted, #888); font-style: normal; font-size: 11px;">(${escapeHtmlFaq(t.liga || '?')} · ${escapeHtmlFaq(t.season || '?')})</em>
                        <form method="POST" action="/admin/team-links/exclude-member" style="display:inline;" onsubmit="return confirm('Opravdu vyloučit tento tým z duplicitní skupiny? Nebude se už počítat jako stejný tým s ostatními členy skupiny.');">
                            <input type="hidden" name="_csrf" value="${escapeHtmlFaq(req.session.csrfToken || '')}">
                            <input type="hidden" name="teamId" value="${escapeHtmlFaq(String(t.id))}">
                            <input type="hidden" name="otherIds" value="${escapeHtmlFaq(others)}">
                            <button type="submit" class="tl-excl-btn" title="Vyloučit z duplicitní skupiny (NENÍ stejný tým)">✕</button>
                        </form>
                    </span>`;
                }).join('');
                return `<div class="tl-group">
                    <div style="display:flex; align-items:center; gap:8px; min-width:0;">
                        <span class="tl-swatch" style="background:${color};"></span>
                        <span style="font-size:11px; font-weight:800; color:${color}; white-space:nowrap;">D${di + 1}</span>
                        <div class="tl-group__members">${members}</div>
                    </div>
                </div>`;
            }).join('')}
        </div>
    </details>` : ''}

    ${exclusionList.length ? `
    <details class="tl-season" style="margin-top: 14px;">
        <summary>Vyloučená výchozí propojení (${exclusionList.length}) – NENÍ stejný tým</summary>
        <div class="tl-groups" style="padding: 0 14px 12px;">
            ${exclusionList.map(e => {
                const [ta, tb] = e.teamIds.map(id => teamById[id]);
                const label = (t, id) => t ? `${t.name} (${t.liga || '?'} · ${t.season || '?'})` : `ID ${id} (tým nenalezen)`;
                return `<div class="tl-group">
                    <div style="display:flex; align-items:center; gap:8px; min-width:0;">
                        <span class="tl-swatch" style="background:#64748b;"></span>
                        <div class="tl-group__members">
                            <span class="tl-member">${escapeHtmlFaq(label(ta, e.teamIds[0]))}</span>
                            <span style="color:#888; font-weight:800;">≠</span>
                            <span class="tl-member">${escapeHtmlFaq(label(tb, e.teamIds[1]))}</span>
                        </div>
                    </div>
                    <form method="POST" action="/admin/team-links/exclude/delete" onsubmit="return confirm('Zrušit toto vyloučení?');">
                        <input type="hidden" name="_csrf" value="${escapeHtmlFaq(req.session.csrfToken || '')}">
                        <input type="hidden" name="id" value="${escapeHtmlFaq(e.id || '')}">
                        <button type="submit" class="faq-btn faq-btn--delete">Zrušit</button>
                    </form>
                </div>`;
            }).join('')}
        </div>
    </details>` : ''}

    <div class="tl-add">
        <h2>+ Nové párování</h2>
        <div class="tl-legend">
            <span><span class="tl-dup">🔗</span> existuje duplicitní ID nebo název (hover = kde)</span>
            <span><span style="display:inline-block; width:12px; height:12px; border-radius:3px; background: rgba(255,85,0,0.3); outline: 1px solid rgba(255,85,0,0.6);"></span> zvýrazněno = propojeno s zaškrtnutým týmem (barva = barva jeho skupiny)</span>
            <span><span class="tl-swatch" style="background:#3b82f6;"></span> barevná tečka = tým je v párování (ruční # / výchozí D)</span>
        </div>
        <form method="POST" action="/admin/team-links/save">
            <input type="hidden" name="_csrf" value="${escapeHtmlFaq(req.session.csrfToken || '')}">
            ${teamPickerHtml}
            <div class="tl-submit">
                <button type="submit" class="faq-btn faq-btn--save">Uložit párování</button>
            </div>
        </form>
    </div>
    <p style="margin-top: 16px;"><a href="/admin" style="color: var(--primary, #ff5500); font-size: 13px; font-weight: 600;">← Zpět do adminu</a></p>
</main>
<script>
// Vyloučená výchozí propojení (páry ID týmů, které NENÍ stejný tým)
const EXCLUDED_PAIRS = new Set(${JSON.stringify(exclusionList.map(e => exclKey(e.teamIds[0], e.teamIds[1])))});
const exclKeyJs = (a, b) => [String(a), String(b)].sort().join('|');
// Zvýrazní týmy, které sdílejí ID nebo název s zaškrtnutými; barva = barva skupiny (pokud zaškrtnutý tým už ve skupině je)
document.querySelectorAll('input[name="teamIds"]').forEach(cb => {
    cb.addEventListener('change', () => {
        const checked = [...document.querySelectorAll('input[name="teamIds"]:checked')];
        const color = checked.map(c => c.dataset.gcolor || c.dataset.dcolor).find(Boolean) || null;
        document.querySelectorAll('label.tl-team').forEach(lbl => {
            const c = lbl.querySelector('input[name="teamIds"]');
            const isChecked = checked.includes(c);
            const linked = !isChecked && checked.some(ch =>
                !EXCLUDED_PAIRS.has(exclKeyJs(ch.dataset.tid, c.dataset.tid)) &&
                (ch.dataset.tid === c.dataset.tid || ch.dataset.tname === c.dataset.tname)
            );
            lbl.classList.toggle('tl-team--linked', linked);
            lbl.classList.toggle('tl-team--checked', isChecked);
            if (color) lbl.style.setProperty('--tlc', color);
            else lbl.style.removeProperty('--tlc');
        });
    });
});
</script>
</body>
</html>`;
        res.send(html);
    } catch (err) {
        console.error('Chyba v /admin/team-links:', err);
        res.status(500).send('Chyba serveru.');
    }
});

router.post('/team-links/save', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    try {
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).send('Neplatný CSRF token');
        }
        let teamIds = req.body.teamIds;
        if (!Array.isArray(teamIds)) teamIds = teamIds ? [teamIds] : [];
        teamIds = [...new Set(teamIds.map(String).filter(Boolean))];
        if (teamIds.length < 2) return res.redirect('/admin/team-links');

        const existing = (await TeamLinks.findAll() || []).map(g => ({
            id: g.id || crypto.randomUUID(),
            teamIds: (g.teamIds || []).map(String),
            createdAt: g.createdAt || new Date().toISOString()
        }));

        // Tým může být jen v jedné skupině – odeberme nové ID ze stávajících skupin
        const newSet = new Set(teamIds);
        const kept = existing
            .map(g => ({ ...g, teamIds: g.teamIds.filter(id => !newSet.has(id)) }))
            .filter(g => g.teamIds.length >= 2);

        kept.push({
            id: crypto.randomUUID(),
            teamIds,
            createdAt: new Date().toISOString()
        });

        await TeamLinks.replaceAll(kept);
        await logAdminAction(req.session.user, 'TEAM_LINKS_SAVE', `Uloženo párování týmů: ${teamIds.join(', ')}`, 'teamLinks', teamIds.join(','), req);
        res.redirect('/admin/team-links');
    } catch (err) {
        console.error('Chyba v /admin/team-links/save:', err);
        res.status(500).send('Chyba serveru.');
    }
});

router.post('/team-links/delete', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    try {
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).send('Neplatný CSRF token');
        }
        const { id } = req.body;
        const items = (await TeamLinks.findAll() || []).filter(g => g.id !== id);
        await TeamLinks.replaceAll(items);
        await logAdminAction(req.session.user, 'TEAM_LINKS_DELETE', `Zrušeno párování týmů id=${id}`, 'teamLinks', id, req);
        res.redirect('/admin/team-links');
    } catch (err) {
        console.error('Chyba v /admin/team-links/delete:', err);
        res.status(500).send('Chyba serveru.');
    }
});

router.post('/team-links/exclude-member', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    try {
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).send('Neplatný CSRF token');
        }
        const teamId = String(req.body.teamId || '').trim();
        const otherIds = String(req.body.otherIds || '').split(',').map(s => s.trim()).filter(Boolean);
        if (!teamId || otherIds.length === 0) return res.redirect('/admin/team-links');

        const existing = (await TeamLinkExclusions.findAll() || []).map(e => ({
            id: e.id || crypto.randomUUID(),
            teamIds: (e.teamIds || []).map(String).filter(Boolean),
            createdAt: e.createdAt || new Date().toISOString()
        }));

        let added = 0;
        for (const oid of otherIds) {
            if (oid === teamId) continue;
            const pair = [teamId, oid].sort().join('|');
            const already = existing.some(e => [e.teamIds[0], e.teamIds[1]].sort().join('|') === pair);
            if (!already) {
                existing.push({ id: crypto.randomUUID(), teamIds: [teamId, oid], createdAt: new Date().toISOString() });
                added++;
            }
        }
        if (added > 0) {
            await TeamLinkExclusions.replaceAll(existing);
            await logAdminAction(req.session.user, 'TEAM_LINKS_EXCLUDE_MEMBER', `Vyloučen tým ${teamId} z duplicitní skupiny (${added} párů)`, 'teamLinks', teamId, req);
        }
        res.redirect('/admin/team-links');
    } catch (err) {
        console.error('Chyba v /admin/team-links/exclude-member:', err);
        res.status(500).send('Chyba serveru.');
    }
});

router.post('/team-links/exclude/delete', express.urlencoded({ extended: true }), requireAdmin, async (req, res) => {
    try {
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).send('Neplatný CSRF token');
        }
        const { id } = req.body;
        const items = (await TeamLinkExclusions.findAll() || []).filter(e => e.id !== id);
        await TeamLinkExclusions.replaceAll(items);
        await logAdminAction(req.session.user, 'TEAM_LINKS_EXCLUDE_DELETE', `Zrušeno vyloučení výchozího propojení id=${id}`, 'teamLinks', id, req);
        res.redirect('/admin/team-links');
    } catch (err) {
        console.error('Chyba v /admin/team-links/exclude/delete:', err);
        res.status(500).send('Chyba serveru.');
    }
});

module.exports = router;
