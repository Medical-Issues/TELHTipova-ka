(() => {
    const root = document.querySelector('[data-team-stats-controls]');
    const dialog = document.querySelector('[data-team-stats-dialog]');
    if (!root || !dialog || root.dataset.initialized === 'true') return;
    root.dataset.initialized = 'true';

    const tables = [...document.querySelectorAll('[data-team-stats-table]')];
    const feedback = root.querySelector('[data-team-feedback]');
    const search = root.querySelector('[data-team-search]');
    const title = dialog.querySelector('[data-team-dialog-title]');
    const loading = dialog.querySelector('[data-team-dialog-loading]');
    const error = dialog.querySelector('[data-team-dialog-error]');
    const content = dialog.querySelector('[data-team-dialog-content]');
    const params = new URLSearchParams({
        season: root.dataset.season || '',
        league: root.dataset.league || ''
    });
    let activeScope = 'all';
    let activeSort = 'position';
    let sortAscending = true;
    let scopeRequestId = 0;
    let detailRequestId = 0;
    let headToHeadData = [];
    let headToHeadBody = null;
    let headToHeadSort = 'points';
    let headToHeadAscending = false;

    const formatNumber = value => value === null || value === undefined || !Number.isFinite(Number(value))
        ? '—'
        : new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 2 }).format(Number(value));
    const outcomeType = outcome => outcome === 'W' ? 'win' : outcome === 'L' ? 'loss' : outcome === 'D' ? 'draw' : 'unknown';
    const outcomeLabel = outcome => outcome === 'W' ? 'Výhra' : outcome === 'L' ? 'Prohra' : outcome === 'D' ? 'Remíza' : 'Výsledek neurčen';

    function setCell(row, key, value, display = formatNumber(value)) {
        const cell = row.querySelector(`[data-team-stat-cell="${key}"]`);
        if (!cell) return;

        const pointsPill = key === 'points' ? cell.querySelector('.points-pill') : null;
        if (pointsPill) {
            pointsPill.textContent = display;
            return;
        }

        cell.replaceChildren(document.createTextNode(display));
    }

    function setRowStat(row, key, value) {
        const attribute = key.replace(/[A-Z]/g, character => `-${character.toLowerCase()}`);
        row.setAttribute(`data-stat-${attribute}`, value === null || value === undefined ? '' : String(value));
    }

    function sortValue(row, key) {
        const attribute = key.replace(/[A-Z]/g, character => `-${character.toLowerCase()}`);
        const raw = row.getAttribute(`data-stat-${attribute}`);
        return raw === null || raw === '' || !Number.isFinite(Number(raw)) ? null : Number(raw);
    }

    function sortTables() {
        tables.forEach(table => {
            const body = table.tBodies[0];
            if (!body) return;
            const rows = [...body.querySelectorAll('[data-team-stats-row]')];
            rows.sort((a, b) => {
                const first = activeSort === 'position'
                    ? (sortValue(a, 'position') ?? Number(a.dataset.originalPosition))
                    : sortValue(a, activeSort);
                const second = activeSort === 'position'
                    ? (sortValue(b, 'position') ?? Number(b.dataset.originalPosition))
                    : sortValue(b, activeSort);
                if (first === null && second === null) return 0;
                if (first === null) return 1;
                if (second === null) return -1;
                if (first === second) return Number(a.dataset.originalPosition) - Number(b.dataset.originalPosition);
                return (first < second ? -1 : 1) * (sortAscending ? 1 : -1);
            });
            rows.forEach(row => body.append(row));
        });

        document.querySelectorAll('[data-team-sort]').forEach(button => {
            const selected = button.dataset.teamSort === activeSort;
            button.closest('th')?.setAttribute('aria-sort', selected ? (sortAscending ? 'ascending' : 'descending') : 'none');
            const indicator = button.querySelector('.team-sort-indicator');
            if (indicator) indicator.textContent = selected ? (sortAscending ? ' ↑' : ' ↓') : '';
        });
    }

    function applySearch() {
        const query = (search?.value || '').trim().toLocaleLowerCase('cs-CZ');
        let visibleCount = 0;
        tables.forEach(table => {
            const rows = [...table.querySelectorAll('[data-team-stats-row]')];
            let tableCount = 0;
            rows.forEach(row => {
                const visible = !query || (row.dataset.teamName || '').toLocaleLowerCase('cs-CZ').includes(query);
                row.hidden = !visible;
                if (visible) {
                    visibleCount++;
                    tableCount++;
                }
            });
            table.hidden = tableCount === 0;
        });
        if (feedback) feedback.textContent = query
            ? `Nalezeno týmů: ${visibleCount}`
            : `${visibleCount} týmů`;
    }

    async function loadScope(scope) {
        const requestId = ++scopeRequestId;
        activeScope = scope;
        root.querySelectorAll('[data-team-scope]').forEach(button => {
            const selected = button.dataset.teamScope === scope;
            button.classList.toggle('active', selected);
            button.setAttribute('aria-pressed', String(selected));
        });
        if (feedback) feedback.textContent = 'Načítám přehled…';

        const query = new URLSearchParams(params);
        query.set('scope', scope);
        try {
            const response = await fetch(`/api/stats/teams?${query}`, { headers: { Accept: 'application/json' } });
            const payload = await response.json();
            if (requestId !== scopeRequestId) return;
            if (!response.ok) {
                if (feedback) feedback.textContent = payload.error || 'Přehled týmů se nepodařilo načíst.';
                return;
            }
            const byId = new Map((payload.teams || []).map(team => [String(team.id), team]));

            tables.forEach(table => {
                table.querySelectorAll('[data-team-stats-row]').forEach(row => {
                    const team = byId.get(String(row.dataset.teamId));
                    if (!team) return;
                    const values = {
                        position: team.position,
                        points: team.points,
                        gf: team.gf,
                        ga: team.ga,
                        goalDiff: team.goalDiff,
                        matchesPlayed: team.matchesPlayed,
                        wins: team.wins,
                        losses: team.losses,
                        winRate: team.winRate,
                        regulationWins: team.regulationWins,
                        regulationLosses: team.regulationLosses,
                        overtimeWins: team.overtimeWins,
                        overtimeLosses: team.overtimeLosses,
                        shootoutWins: team.shootoutWins,
                        shootoutLosses: team.shootoutLosses
                    };
                    Object.entries(values).forEach(([key, value]) => setRowStat(row, key, value));
                    setCell(row, 'position', team.position, `${formatNumber(team.position)}.`);
                    setCell(row, 'points', team.points, formatNumber(team.points));
                    setCell(row, 'score', null, `${formatNumber(team.gf)}:${formatNumber(team.ga)}`);
                    setCell(row, 'goalDiff', team.goalDiff, Number(team.goalDiff) > 0 ? `+${formatNumber(team.goalDiff)}` : formatNumber(team.goalDiff));
                    setCell(row, 'matchesPlayed', team.matchesPlayed);
                    const record = team.wins === null || team.losses === null
                        ? '—'
                        : `${formatNumber(team.wins)}-${formatNumber(team.losses)}`;
                    setCell(row, 'wins', team.wins, record);
                    const winRate = team.winRate === null ? '—' : `${formatNumber(team.winRate)} %`;
                    setCell(row, 'winRate', team.winRate, winRate);
                    setCell(row, 'regulationWins', team.regulationWins);
                    setCell(row, 'regulationLosses', team.regulationLosses);
                    setCell(row, 'overtimeWins', team.overtimeWins);
                    setCell(row, 'overtimeLosses', team.overtimeLosses);
                    setCell(row, 'shootoutWins', team.shootoutWins);
                    setCell(row, 'shootoutLosses', team.shootoutLosses);
                    const winsTitle = team.wins === null || team.losses === null
                        ? 'Bilance není kompletně dostupná'
                        : `${team.wins} výher, ${team.losses} proher`;
                    row.querySelector('[data-team-stat-cell="wins"]')?.setAttribute('title', winsTitle);
                });
            });
            sortTables();
            applySearch();
        } catch (requestError) {
            if (requestId !== scopeRequestId) return;
            if (feedback) feedback.textContent = requestError.message || 'Přehled týmů se nepodařilo načíst.';
        }
    }

    function addText(parent, tag, className, value) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        element.textContent = value == null ? '' : String(value);
        parent.append(element);
        return element;
    }

    function createSection(parent, heading, modifierClass = '') {
        const section = document.createElement('section');
        section.className = `team-stats-section${modifierClass ? ` ${modifierClass}` : ''}`;
        addText(section, 'h3', '', heading);
        parent.append(section);
        return section;
    }

    function appendMetricGrid(parent, metrics) {
        const grid = document.createElement('div');
        grid.className = 'team-stats-kpi-grid';
        metrics.forEach(([label, value, detail, titleText]) => {
            const card = document.createElement('div');
            card.className = 'team-stats-kpi';
            if (titleText) card.title = titleText;
            addText(card, 'span', 'team-stats-kpi-label', label);
            if (label === 'Forma' && value !== '—') {
                card.classList.add('team-stats-kpi--form');
                const outcomes = String(value).split(' · ').filter(Boolean);
                const form = document.createElement('span');
                form.className = 'team-stats-form';
                form.setAttribute('role', 'list');
                form.setAttribute('aria-label', `Forma: ${outcomes.map(outcomeLabel).join(', ')}`);
                outcomes.forEach(outcome => {
                    const result = document.createElement('span');
                    const resultLabel = outcomeLabel(outcome);
                    const resultModifier = outcomeType(outcome);
                    result.className = `team-stats-form-result team-stats-form-result--${resultModifier}`;
                    result.textContent = outcome;
                    result.title = resultLabel;
                    result.setAttribute('role', 'listitem');
                    result.setAttribute('aria-label', resultLabel);
                    form.append(result);
                });
                card.append(form);
            } else {
                addText(card, 'strong', 'team-stats-kpi-value', value);
            }
            if (detail) addText(card, 'small', 'team-stats-kpi-detail', detail);
            grid.append(card);
        });
        parent.append(grid);
    }

    function statRecord(stats) {
        if (!stats || stats.points === null && stats.matchesPlayed === 0) return '0 Z · 0 b';
        const wins = stats.wins === null ? '—' : stats.wins;
        const losses = stats.losses === null ? '—' : stats.losses;
        return `${formatNumber(stats.matchesPlayed)} Z · ${formatNumber(stats.points)} b · ${wins}-${losses} · ${formatNumber(stats.gf)}:${formatNumber(stats.ga)}`;
    }

    function formatDelta(value, suffix) {
        if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
        const formatted = formatNumber(value);
        return `${Number(value) > 0 ? '+' : ''}${formatted} ${suffix}`;
    }

    function profileRecord(profile) {
        const record = `${formatNumber(profile.wins)}-${formatNumber(profile.losses)}`;
        return profile.draws ? `${record}-${formatNumber(profile.draws)}` : record;
    }

    function appendMatchProfile(parent, profile) {
        if (!profile) return;
        const section = createSection(parent, 'Profil zápasů', 'team-stats-section--profile');
        const biggestResult = (match, isWin) => match
            ? `${match.score} (${isWin ? '+' : '−'}${formatNumber(match.goalDiff)}) · ${match.opponent || 'Soupeř'}`
            : '—';
        appendStatTable(section, ['Ukazatel', 'Hodnota'], [
            ['Těsné zápasy (rozdíl 1 gólu)', `${formatNumber(profile.tight.matches)} · ${profileRecord(profile.tight)}`],
            ['Jednoznačné zápasy (rozdíl 3+ gólů)', `${formatNumber(profile.decisive.matches)} · ${profileRecord(profile.decisive)}`],
            ['Čistá konta', formatNumber(profile.shutouts)],
            ['Zápasy bez vstřeleného gólu', formatNumber(profile.scoreless)],
            ['Největší výhra', biggestResult(profile.biggestWin, true)],
            ['Největší prohra', biggestResult(profile.biggestLoss, false)]
        ]);
    }

    function appendTipperStats(parent, stats) {
        if (!stats) return;
        const section = createSection(parent, 'Tipérský přehled', 'team-stats-section--tippers');
        const accuracy = stats.accuracy || {};
        const percentage = accuracy.percentage == null ? null : `${formatNumber(accuracy.percentage)} %`;
        const accuracyValue = Number(accuracy.total) > 0
            ? `${formatNumber(accuracy.correct)} / ${formatNumber(accuracy.total)} · ${percentage}`
            : 'Žádné vyhodnotitelné tipy';
        const majority = stats.majorityOpposed || {};
        const majorityValue = `${formatNumber(majority.wins)} výher / ${formatNumber(majority.matches)} zápasů`;

        appendStatTable(section, ['Ukazatel', 'Hodnota'], [
            ['Úspěšnost tipů na zápasy týmu', accuracyValue],
            [{ text: 'Výhry proti většinovému tipu komunity', title: 'Počet výher týmu v zápasech, ve kterých většina tipujících vybrala soupeře; vedle je počet takových zápasů.' }, majorityValue]
        ]);
        addText(section, 'p', 'team-stats-note', 'Počítají se pouze vyhodnotitelné zápasy ve zvolené sezóně a lize. Zobrazena jsou jen souhrnná čísla, nikoli individuální tipy.');
    }

    function extraTimeTooltip(stats, includeEmpty = false) {
        if (!stats) return '';
        const matches = Number(stats.nonRegulationMatches) || 0;
        if (!matches && !stats.nonRegulationRecordUnavailable && !(includeEmpty && stats.decisionDataAvailable)) return '';
        const wins = Number(stats.nonRegulationWins) || 0;
        const losses = Number(stats.nonRegulationLosses) || 0;
        const record = stats.nonRegulationRecordUnavailable
            ? matches ? `nejméně ${formatNumber(wins)}-${formatNumber(losses)}` : 'bilance není dostupná'
            : `${formatNumber(wins)}-${formatNumber(losses)}`;
        const legacyNote = Number(stats.legacyOvertimeMatches) > 0
            ? `; ${formatNumber(stats.legacyOvertimeMatches)} starších zápasů nerozlišuje OT/SN`
            : '';
        return `${formatNumber(matches)} zápasů rozhodnutých mimo základní dobu (OT/SN), bilance výhry–prohry ${record}${legacyNote}.`;
    }

    function decisionBreakdown(stats) {
        if (!stats?.decisionDataAvailable) return 'Rozpad V / VP / PP / P není k dispozici.';
        const category = (value, unavailable, partial = false) => {
            if (value === null || value === undefined) return '—';
            const formatted = formatNumber(value);
            return unavailable && partial ? `min. ${formatted}` : formatted;
        };
        const regulationUnknown = Boolean(stats.regulationSplitUnavailable);
        const extraTimeUnknown = Boolean(stats.nonRegulationRecordUnavailable);
        return `V ${category(stats.regulationWins, regulationUnknown)} · VP ${category(stats.nonRegulationWins, extraTimeUnknown, true)} · PP ${category(stats.nonRegulationLosses, extraTimeUnknown, true)} · P ${category(stats.regulationLosses, regulationUnknown)}`;
    }

    function appendDecisionBreakdown(parent, stats) {
        const splitRecord = (wins, losses, unavailable) => {
            if (wins === null || losses === null) return 'Nedostupné';
            const record = `${formatNumber(wins)}-${formatNumber(losses)}`;
            return unavailable ? `min. ${record}` : record;
        };
        const legacyWins = stats.legacyOvertimeWins ?? 0;
        const legacyLosses = stats.legacyOvertimeLosses ?? 0;
        const legacyRecord = stats.legacyOvertimeSplitUnavailable
            ? legacyWins || legacyLosses
                ? `min. ${formatNumber(legacyWins)}-${formatNumber(legacyLosses)}`
                : 'Nedostupné'
            : `${formatNumber(legacyWins)}-${formatNumber(legacyLosses)}`;
        const hasLegacyOvertime = Number(stats.legacyOvertimeMatches ?? (legacyWins + legacyLosses)) > 0;
        const rows = [
            ['Základní doba (REG)', splitRecord(stats.regulationWins, stats.regulationLosses, stats.regulationSplitUnavailable)],
            ['Prodloužení (OT)', splitRecord(stats.overtimeWins, stats.overtimeLosses, stats.overtimeRecordUnavailable ?? stats.overtimeSplitUnavailable)],
            ['Nájezdy (SN)', splitRecord(stats.shootoutWins, stats.shootoutLosses, stats.shootoutRecordUnavailable ?? stats.overtimeSplitUnavailable)]
        ];
        if (hasLegacyOvertime) rows.push(['Starší prodloužení (OT/SN nerozlišeno)', legacyRecord]);

        appendStatTable(parent, ['Rozhodnutí', 'Výhry–prohry'], rows);
        if (hasLegacyOvertime) {
            addText(parent, 'p', 'team-stats-note', 'Starší prodloužení je souhrn záznamů označených původním příznakem OT; výsledek nelze zpětně rozdělit na prodloužení a nájezdy. „min.“ značí, že část starších výsledků nemá dost údajů pro zařazení.');
        }
    }

    function appendHistoricalStats(parent, heading, stats, note) {
        if (!stats) return;
        const section = createSection(parent, heading, 'team-stats-section--history');
        const record = stats.wins === null || stats.losses === null
            ? '—'
            : `${formatNumber(stats.wins)}-${formatNumber(stats.losses)}${stats.draws ? `-${formatNumber(stats.draws)}` : ''}`;
        const difference = stats.goalDiff > 0 ? `+${formatNumber(stats.goalDiff)}` : formatNumber(stats.goalDiff);
        appendMetricGrid(section, [
            ['Odehrané zápasy', formatNumber(stats.matchesPlayed), `${formatNumber(stats.teamContexts)} kombinací sezóny a ligy`],
            ['Body', formatNumber(stats.points), `${formatNumber(stats.pointsPerGame)} bodu na zápas`],
            ['Bilance', record, `${formatNumber(stats.winRate)} % výher`],
            ['Skóre', `${formatNumber(stats.gf)}:${formatNumber(stats.ga)}`, `Rozdíl ${difference}`]
        ]);
        addText(section, 'p', 'team-stats-note team-stats-note--subtle', note);

        if (stats.seasonBreakdown?.length) {
            appendStatTable(section, ['Sezóna', 'Liga', 'Zápasy · body · bilance · skóre', '+/-'], stats.seasonBreakdown.map(item => [
                item.season || 'Bez sezóny',
                item.liga || 'Bez ligy',
                statRecord(item),
                item.goalDiff > 0 ? `+${formatNumber(item.goalDiff)}` : formatNumber(item.goalDiff)
            ]));
        }

        appendDecisionBreakdown(section, stats);
    }

    function formatDate(value) {
        if (!value) return 'Datum neuvedeno';
        const parsed = new Date(value);
        if (!Number.isFinite(parsed.getTime())) return String(value);
        return parsed.toLocaleString('cs-CZ', { dateStyle: 'medium', timeStyle: 'short' });
    }

    function appendStatTable(parent, headers, rows) {
        const wrapper = document.createElement('div');
        wrapper.className = 'team-stats-table-wrap';
        const table = document.createElement('table');
        table.className = 'team-stats-detail-table';
        const thead = document.createElement('thead');
        const headRow = document.createElement('tr');
        headers.forEach(label => addText(headRow, 'th', '', label));
        thead.append(headRow);
        table.append(thead);
        const tbody = document.createElement('tbody');
        rows.forEach(row => {
            const tr = document.createElement('tr');
            row.forEach(value => {
                const cellValue = value && typeof value === 'object' ? value.text : value;
                const cell = addText(tr, 'td', '', cellValue);
                if (value && typeof value === 'object' && value.title) cell.title = value.title;
            });
            tbody.append(tr);
        });
        table.append(tbody);
        wrapper.append(table);
        parent.append(wrapper);
    }

    function renderHeadToHeadRows() {
        if (!headToHeadBody) return;
        const sorted = [...headToHeadData].sort((first, second) => {
            const firstRaw = first[headToHeadSort];
            const secondRaw = second[headToHeadSort];
            const firstValue = firstRaw == null || !Number.isFinite(Number(firstRaw)) ? null : Number(firstRaw);
            const secondValue = secondRaw == null || !Number.isFinite(Number(secondRaw)) ? null : Number(secondRaw);
            if (firstValue === null && secondValue !== null) return 1;
            if (secondValue === null && firstValue !== null) return -1;
            if (firstValue !== secondValue) return (firstValue < secondValue ? -1 : 1) * (headToHeadAscending ? 1 : -1);
            return String(first.team || '').localeCompare(String(second.team || ''), 'cs');
        });

        headToHeadBody.replaceChildren();
        sorted.forEach(opponent => {
            const row = document.createElement('tr');
            addText(row, 'td', '', opponent.team || 'Soupeř');
            addText(row, 'td', '', formatNumber(opponent.matchesPlayed));
            const wins = opponent.wins == null ? '—' : formatNumber(opponent.wins);
            const losses = opponent.losses == null ? '—' : formatNumber(opponent.losses);
            addText(row, 'td', '', `${wins}-${losses}${opponent.draws ? `-${formatNumber(opponent.draws)}` : ''}`);
            const pointsCell = addText(row, 'td', '', formatNumber(opponent.points));
            const decisionTitle = extraTimeTooltip(opponent);
            if (decisionTitle) pointsCell.title = decisionTitle;
            addText(row, 'td', '', `${formatNumber(opponent.gf)}:${formatNumber(opponent.ga)}`);
            addText(row, 'td', '', opponent.goalDiff > 0 ? `+${formatNumber(opponent.goalDiff)}` : formatNumber(opponent.goalDiff));
            addText(row, 'td', '', opponent.winRate == null ? '—' : `${formatNumber(opponent.winRate)} %`);
            headToHeadBody.append(row);
        });

        headToHeadBody.closest('table')?.querySelectorAll('[data-h2h-sort]').forEach(button => {
            const selected = button.dataset.h2hSort === headToHeadSort;
            button.closest('th')?.setAttribute('aria-sort', selected ? (headToHeadAscending ? 'ascending' : 'descending') : 'none');
            button.querySelector('.team-sort-indicator').textContent = selected ? (headToHeadAscending ? ' ↑' : ' ↓') : '';
        });
    }

    function appendHeadToHeadTable(parent, opponents) {
        const headers = [
            ['Soupeř', null],
            ['Zápasy', 'matchesPlayed'],
            ['Bilance', null],
            ['Body', 'points'],
            ['Skóre', null],
            ['+/-', 'goalDiff'],
            ['Úspěšnost', 'winRate']
        ];
        const wrapper = document.createElement('div');
        wrapper.className = 'team-stats-table-wrap';
        const table = document.createElement('table');
        table.className = 'team-stats-detail-table';
        const thead = document.createElement('thead');
        const headerRow = document.createElement('tr');
        headers.forEach(([label, sortKey]) => {
            const th = document.createElement('th');
            if (sortKey) {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'team-stats-sort-button';
                button.dataset.h2hSort = sortKey;
                button.append(document.createTextNode(label));
                const indicator = document.createElement('span');
                indicator.className = 'team-sort-indicator';
                button.append(indicator);
                th.append(button);
            } else {
                th.textContent = label;
            }
            headerRow.append(th);
        });
        thead.append(headerRow);
        const tbody = document.createElement('tbody');
        table.append(thead, tbody);
        wrapper.append(table);
        parent.append(wrapper);
        headToHeadData = Array.isArray(opponents) ? opponents : [];
        headToHeadBody = tbody;
        renderHeadToHeadRows();
    }

    function appendDetail(data) {
        content.replaceChildren();
        headToHeadBody = null;
        headToHeadData = [];
        const stats = data.overview || {};
        const record = stats.wins === null || stats.losses === null
            ? '—'
            : `${formatNumber(stats.wins)}-${formatNumber(stats.losses)}${stats.draws ? `-${formatNumber(stats.draws)}` : ''}`;
        const score = `${formatNumber(stats.gf)}:${formatNumber(stats.ga)}`;
        const difference = stats.goalDiff > 0 ? `+${formatNumber(stats.goalDiff)}` : formatNumber(stats.goalDiff);
        const summary = createSection(content, 'Přehled', 'team-stats-section--overview');
        appendMetricGrid(summary, [
            ['Pořadí', data.position == null ? '—' : `${data.position}.`, data.team.group ? `Skupina ${String.fromCharCode(64 + Number(data.team.group))}` : ''],
            ['Body', formatNumber(stats.points), `${formatNumber(stats.pointsPerGame)} PPG`],
            ['GF/G', formatNumber(stats.gfPerGame), 'Vstřelené góly na zápas'],
            ['GA/G', formatNumber(stats.gaPerGame), 'Obdržené góly na zápas'],
            ['Celková bilance', record, `${stats.decisionDataAvailable ? 'Včetně OT/SN · ' : ''}${decisionBreakdown(stats)}`, 'Celkové výhry–prohry zahrnují výsledky v základní době, prodloužení i nájezdech. V = výhra v REG, VP = výhra v OT/SN, PP = prohra v OT/SN, P = prohra v REG.'],
            ['Skóre', score, `Rozdíl ${difference}`],
            ['Zápasy', formatNumber(stats.matchesPlayed), stats.winRate === null ? 'Úspěšnost nedostupná' : `${formatNumber(stats.winRate)} % výher`],
            ['Nejdelší vítězná série', data.bestWinStreak == null ? '—' : `${formatNumber(data.bestWinStreak)}×`, 'Výhry za sebou v této sezóně'],
            ['Nejdelší série proher', data.longestLosingStreak == null ? '—' : `${formatNumber(data.longestLosingStreak)}×`, 'Prohry za sebou v této sezóně'],
            ['Forma', data.recentForm?.slice(0, 5).map(match => match.outcome).join(' · ') || '—', 'Posledních 5 odehraných']
        ]);
        if (stats.overtimeSplitUnavailable) {
            addText(summary, 'p', 'team-stats-note', 'Některé záznamy nemají spolehlivě určené rozhodnutí REG/OT/SN; rozpad proto nemusí být úplný.');
        }

        const homeAway = createSection(content, 'Doma vs. venku', 'team-stats-section--comparison');
        appendStatTable(homeAway, ['Rozsah', 'Zápasy · body · bilance · skóre', 'Úspěšnost'], [
            ['Doma', { text: statRecord(data.homeAway?.home), title: extraTimeTooltip(data.homeAway?.home, true) }, data.homeAway?.home?.winRate == null ? '—' : `${formatNumber(data.homeAway.home.winRate)} %`],
            ['Venku', { text: statRecord(data.homeAway?.away), title: extraTimeTooltip(data.homeAway?.away, true) }, data.homeAway?.away?.winRate == null ? '—' : `${formatNumber(data.homeAway.away.winRate)} %`]
        ]);
        const delta = data.homeAwayDelta || {};
        appendStatTable(homeAway, ['Delta (doma − venku)', 'Rozdíl'], [
            ['Body na zápas (PPG)', formatDelta(delta.pointsPerGame, 'b/záp')],
            ['Vstřelené góly na zápas (GF/G)', formatDelta(delta.gfPerGame, 'g/záp')],
            ['Obdržené góly na zápas (GA/G)', formatDelta(delta.gaPerGame, 'g/záp')]
        ]);

        appendMatchProfile(content, data.matchProfile);
        appendTipperStats(content, data.tipperStats);

        const phases = createSection(content, 'Fáze a formát', 'team-stats-section--phases');
        const phaseRows = [
            ['Základní část', { text: statRecord(data.phaseBreakdown?.regular), title: extraTimeTooltip(data.phaseBreakdown?.regular, true) }],
            ['Play-off', { text: statRecord(data.phaseBreakdown?.playoff), title: extraTimeTooltip(data.phaseBreakdown?.playoff, true) }]
        ];
        (data.formatBreakdown || []).forEach(format => phaseRows.push([format.format, { text: statRecord(format), title: extraTimeTooltip(format, true) }]));
        appendStatTable(phases, ['Fáze / formát', 'Zápasy · body · bilance · skóre'], phaseRows);

        const decisionSection = createSection(content, 'Bilance podle rozhodnutí', 'team-stats-section--decisions');
        appendDecisionBreakdown(decisionSection, stats);

        appendHistoricalStats(content, 'Historie klubu napříč sezónami', data.sameIdStats,
            'Součet záznamů se stejným týmovým ID napříč evidovanými sezónami a ligami.');
        appendHistoricalStats(content, 'Propojené týmy – celková bilance', data.linkedTeamStats,
            `Zahrnuje týmová ID propojená v administraci i výchozí shody názvů; celkem ${formatNumber(data.linkedTeamStats?.teamIds?.length || 0)} různých ID. Ručně přidané bonusové body se nezapočítávají.`);

        const matchesSection = createSection(content, 'Poslední zápasy a program', 'team-stats-section--matches');
        const matchList = document.createElement('div');
        matchList.className = 'team-stats-match-list';
        (data.recentMatches || []).forEach(match => {
            const item = document.createElement('article');
            item.className = 'team-stats-match-row';
            const resultType = outcomeType(match.outcome);
            const outcome = outcomeLabel(match.outcome);
            item.classList.add(`team-stats-match-row--${resultType}`);
            const location = match.location === 'home' ? 'Doma' : 'Venku';
            addText(item, 'span', 'team-stats-match-date', formatDate(match.date));
            addText(item, 'span', 'team-stats-match-opponent', `${location} · ${match.opponent}`);
            addText(item, 'strong', 'team-stats-match-score', `${match.score}${match.decisionLabel ? ` ${match.decisionLabel}` : ''}`);
            addText(item, 'span', `team-stats-result team-stats-result-${resultType}`, outcome);
            matchList.append(item);
        });
        if (!data.recentMatches?.length) addText(matchList, 'p', 'team-stats-empty', 'Zatím nejsou odehrané zápasy.');
        (data.upcoming || []).forEach(match => {
            const item = document.createElement('article');
            item.className = 'team-stats-match-row team-stats-upcoming';
            addText(item, 'span', 'team-stats-match-date', formatDate(match.date));
            addText(item, 'span', 'team-stats-match-opponent', `${match.location === 'home' ? 'Doma' : 'Venku'} · ${match.opponent}`);
            addText(item, 'strong', 'team-stats-match-score', match.format || 'Program');
            addText(item, 'span', 'team-stats-result', match.status);
            matchList.append(item);
        });
        matchesSection.append(matchList);

        const h2h = createSection(content, 'Vzájemné zápasy', 'team-stats-section--head-to-head');
        if (data.headToHead?.length) {
            appendHeadToHeadTable(h2h, data.headToHead);
            if (data.headToHeadMeta?.limited) {
                addText(h2h, 'p', 'team-stats-note', `Liga má ${formatNumber(data.headToHeadMeta.totalTeams)} účastníků; zobrazeno je nejvýše ${formatNumber(data.headToHeadMeta.displayedTeams)} soupeřů, se kterými tým odehrál vzájemný zápas.`);
            } else {
                addText(h2h, 'p', 'team-stats-note', 'Zahrnuty jsou týmy, které odehrály alespoň jeden zápas v této sezóně. U dosud nepotkaných soupeřů je bilance nulová.');
            }
        } else {
            addText(h2h, 'p', 'team-stats-empty', 'Vzájemné zápasy zatím nejsou k dispozici.');
        }

        if (!stats.matchesPlayed) addText(content, 'p', 'team-stats-empty team-stats-season-empty', 'V této sezóně zatím nejsou žádné odehrané zápasy.');
        content.hidden = false;
    }

    async function openTeamDetail(teamId) {
        if (!teamId) return;
        const requestId = ++detailRequestId;
        const teamRow = [...document.querySelectorAll('[data-team-stats-row]')]
            .find(row => String(row.dataset.teamId) === String(teamId));
        title.textContent = teamRow?.dataset.teamName || 'Detail týmu';
        content.hidden = true;
        content.replaceChildren();
        error.hidden = true;
        loading.hidden = false;
        if (!dialog.open) dialog.showModal();

        try {
            const query = new URLSearchParams(params);
            const response = await fetch(`/api/stats/teams/${encodeURIComponent(teamId)}?${query}`, { headers: { Accept: 'application/json' } });
            const payload = await response.json();
            if (requestId !== detailRequestId) return;
            if (!response.ok) {
                loading.hidden = true;
                error.textContent = payload.error || 'Detail týmu se nepodařilo načíst.';
                error.hidden = false;
                return;
            }
            title.textContent = payload.team?.name || 'Detail týmu';
            loading.hidden = true;
            appendDetail(payload);
        } catch (requestError) {
            if (requestId !== detailRequestId) return;
            loading.hidden = true;
            error.textContent = requestError.message || 'Detail týmu se nepodařilo načíst.';
            error.hidden = false;
        }
    }

    root.addEventListener('click', event => {
        const scopeButton = event.target.closest('[data-team-scope]');
        if (scopeButton) loadScope(scopeButton.dataset.teamScope);
    });
    root.addEventListener('input', event => {
        if (event.target === search) applySearch();
    });
    document.addEventListener('click', event => {
        const h2hSortButton = event.target.closest('[data-h2h-sort]');
        if (h2hSortButton) {
            const nextSort = h2hSortButton.dataset.h2hSort;
            if (headToHeadSort === nextSort) headToHeadAscending = !headToHeadAscending;
            else {
                headToHeadSort = nextSort;
                headToHeadAscending = false;
            }
            renderHeadToHeadRows();
            return;
        }
        const sortButton = event.target.closest('[data-team-sort]');
        if (sortButton && sortButton.closest('[data-team-stats-table]')) {
            const nextSort = sortButton.dataset.teamSort;
            if (activeSort === nextSort) sortAscending = !sortAscending;
            else {
                activeSort = nextSort;
                sortAscending = nextSort === 'position';
            }
            sortTables();
            return;
        }
        const teamButton = event.target.closest('.team-stats-open');
        if (teamButton) openTeamDetail(teamButton.dataset.teamId);
    });
    dialog.querySelector('[data-team-dialog-close]')?.addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', event => {
        if (event.target === dialog) dialog.close();
    });
    dialog.addEventListener('close', () => { detailRequestId++; });

    loadScope(activeScope);
})();