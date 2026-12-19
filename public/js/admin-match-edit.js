(() => {
    const byId = id => document.getElementById(id);
    const form = byId('edit-match-form');
    if (!form) return;

    const seasonSelect = byId('season');
    const homeTeamSelect = byId('homeTeamId');
    const awayTeamSelect = byId('awayTeamId');
    const isBaraz = byId('isBarazCbEdit');
    const matchLeague = byId('matchLiga');
    const isPlayoff = byId('isPlayoff');
    const boInput = byId('bo');
    const normalScore = byId('normal-score-fields');
    const seriesFields = byId('series-score-fields');
    const boField = byId('boField');
    const barazField = byId('barazLigaFieldEdit');
    const shootoutFields = byId('shootout-score-fields');
    const validationMessage = byId('result-validation-error');
    const saveStatus = byId('edit-save-status');
    const submitButton = byId('match-edit-submit');
    const teamDataElement = byId('match-edit-team-data');
    const allTeams = teamDataElement ? JSON.parse(teamDataElement.textContent || '[]') : [];
    const initialSeason = seasonSelect.value;
    const initialSelectedIds = new Set([homeTeamSelect.dataset.initialValue, awayTeamSelect.dataset.initialValue].filter(Boolean));
    let activeSeriesGame = 0;

    function updateTeamSelect(select) {
        if (!select) return;
        const selectedId = select.value || (initialSeason === seasonSelect.value ? select.dataset.initialValue || '' : '');
        const isInitialSelection = initialSeason === seasonSelect.value && initialSelectedIds.has(selectedId);
        const selectedLeague = isBaraz.checked ? '' : (matchLeague?.value || form.dataset.league || '');
        const eligibleTeams = allTeams.filter(team => {
            const isInitial = isInitialSelection && String(team.id) === selectedId;
            const sameSeason = String(team.season ?? '') === String(seasonSelect.value);
            if (!sameSeason && !isInitial) return false;
            if (selectedLeague && team.liga !== selectedLeague && !isInitial) return false;
            return true;
        }).sort((a, b) => String(a.name).localeCompare(String(b.name), 'cs', { sensitivity: 'base' }));

        select.replaceChildren();
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.textContent = eligibleTeams.length ? 'Vyberte tým' : 'Pro tuto sezónu nejsou dostupné týmy';
        placeholder.disabled = eligibleTeams.length > 0;
        placeholder.selected = !eligibleTeams.some(team => String(team.id) === selectedId);
        select.append(placeholder);

        eligibleTeams.forEach(team => {
            const option = document.createElement('option');
            option.value = team.id;
            option.textContent = `${team.name}${String(team.season ?? '') !== String(seasonSelect.value) ? ` (${team.season})` : ''}`;
            option.selected = String(team.id) === selectedId;
            select.append(option);
        });
    }

    function updateTeamOptions() {
        updateTeamSelect(homeTeamSelect);
        updateTeamSelect(awayTeamSelect);
    }

    function toggleBarazLigaEdit() {
        if (barazField) barazField.hidden = !isBaraz.checked;
        updateTeamOptions();
    }

    function toggleBOInput() {
        const seriesLength = Math.max(1, Math.min(Number(boInput.value) || 1, 9));
        const isSeries = isPlayoff.checked && seriesLength > 1;
        form.classList.toggle('is-series', isSeries);
        boField.hidden = !isPlayoff.checked;
        normalScore.hidden = isSeries;
        seriesFields.hidden = !isSeries;
        if (activeSeriesGame >= seriesLength) activeSeriesGame = seriesLength - 1;
        for (let i = 0; i < 9; i++) {
            const row = byId(`match_row_${i}`);
            if (row) row.hidden = !isSeries || i >= seriesLength || i !== activeSeriesGame;
            const tab = form.querySelector(`[data-series-game="${i}"]`);
            if (tab) {
                tab.hidden = !isSeries || i >= seriesLength;
                tab.setAttribute('aria-pressed', String(i === activeSeriesGame));
            }
        }
        updateSeriesPreview();
    }

    function selectSeriesGame(index) {
        const seriesLength = Math.max(1, Math.min(Number(boInput.value) || 1, 9));
        if (!isPlayoff.checked || seriesLength < 2 || index < 0 || index >= seriesLength) return;
        activeSeriesGame = index;
        toggleBOInput();
    }

    function toggleShootoutScores() {
        if (shootoutFields) shootoutFields.hidden = byId('decidedIn').value !== 'SO';
        updateMainScorePreview();
    }

    function toggleSeriesShootout(index) {
        const decision = byId(`match_${index}_decidedIn`);
        const scores = byId(`match_${index}_shootoutScores`);
        if (scores) scores.hidden = decision.value !== 'SO';
        updateSeriesPreview();
    }

    function updateMainScorePreview() {
        const home = byId('scoreHome').value;
        const away = byId('scoreAway').value;
        const decision = byId('decidedIn').value;
        const preview = byId('main-score-preview');
        if (!home && !away) {
            preview.textContent = 'Výsledek zatím není zadán';
            return;
        }
        const score = `${home || '—'} : ${away || '—'}`;
        const shootoutHome = byId('shootoutScoreHome').value;
        const shootoutAway = byId('shootoutScoreAway').value;
        const decisionLabel = decision === 'REG' ? 'Základní doba' : decision === 'OT' ? 'Prodloužení' : decision === 'SO' ? 'Nájezdy' : 'Nerozlišeno';
        const shootoutLabel = decision === 'SO' && (shootoutHome || shootoutAway) ? ` · SN ${shootoutHome || '—'}:${shootoutAway || '—'}` : '';
        preview.textContent = `${score} · ${decisionLabel}${shootoutLabel}`;
    }

    function updateSeriesPreview() {
        for (let i = 0; i < 9; i++) {
            const row = byId(`match_row_${i}`);
            if (!row) continue;
            const home = form.elements.namedItem(`match_${i}_home`).value;
            const away = form.elements.namedItem(`match_${i}_away`).value;
            const decision = byId(`match_${i}_decidedIn`).value;
            const preview = byId(`match_${i}_preview`);
            if (!home && !away) preview.textContent = 'Výsledek nezadán';
            else preview.textContent = `${home || '—'} : ${away || '—'}${decision === 'SO' ? ' · nájezdy' : decision === 'OT' ? ' · prodloužení' : ''}`;
        }
    }

    function swapSides(index) {
        const swapInput = byId(`match_${index}_swap`);
        const labelHome = byId(`label_home_${index}`);
        const labelAway = byId(`label_away_${index}`);
        const isSwapped = swapInput.value !== 'true';
        swapInput.value = String(isSwapped);
        labelHome.textContent = isSwapped ? 'Hosté (venku)' : 'Domácí (doma)';
        labelAway.textContent = isSwapped ? 'Domácí (doma)' : 'Hosté (venku)';
        markChanged();
    }

    function getResultValidationError(scoreHomeValue, scoreAwayValue, decision, shootoutHomeValue, shootoutAwayValue, allowUndetermined, allowTiedShootoutFinalScore) {
        const homeProvided = scoreHomeValue !== '' && scoreHomeValue != null;
        const awayProvided = scoreAwayValue !== '' && scoreAwayValue != null;
        if (!homeProvided && !awayProvided) return null;
        if (!homeProvided || !awayProvided) return 'Vyplňte skóre domácích i hostů, nebo obě pole nechte prázdná.';

        const scoreHome = Number(scoreHomeValue);
        const scoreAway = Number(scoreAwayValue);
        if (!Number.isInteger(scoreHome) || scoreHome < 0 || !Number.isInteger(scoreAway) || scoreAway < 0) return 'Skóre musí být nezáporná celá čísla.';
        if (!decision) return allowUndetermined ? null : 'Vyberte, zda bylo rozhodnuto v základní době, prodloužení nebo nájezdech.';
        if (!['REG', 'OT', 'SO'].includes(decision)) return 'Rozhodnutí zápasu musí být REG, OT nebo SO.';
        if (decision === 'OT' && scoreHome === scoreAway) return 'Zápas rozhodnutý v prodloužení musí mít rozdílné konečné skóre.';
        if (decision === 'SO') {
            if (shootoutHomeValue === '' || shootoutHomeValue == null || shootoutAwayValue === '' || shootoutAwayValue == null) return 'U nájezdů vyplňte počet proměněných nájezdů obou týmů.';
            const shootoutHome = Number(shootoutHomeValue);
            const shootoutAway = Number(shootoutAwayValue);
            if (!Number.isInteger(shootoutHome) || shootoutHome < 0 || !Number.isInteger(shootoutAway) || shootoutAway < 0) return 'Počet proměněných nájezdů musí být nezáporná celá čísla.';
            if (shootoutHome === shootoutAway) return 'U nájezdů musí být počet proměněných nájezdů rozdílný.';
            if (scoreHome === scoreAway && !allowTiedShootoutFinalScore) return 'Konečné skóre po nájezdech musí být rozhodnuté (např. 4:3), nikoli nerozhodné.';
            if (scoreHome !== scoreAway && (scoreHome > scoreAway) !== (shootoutHome > shootoutAway)) return 'Vítěz nájezdů musí odpovídat vítězi uvedenému v konečném skóre zápasu.';
        }
        return null;
    }

    function validateForm() {
        if (homeTeamSelect.value && homeTeamSelect.value === awayTeamSelect.value) return 'Domácí a hostující tým musí být rozdílné.';
        const isSeries = isPlayoff.checked && Number(boInput.value) > 1;
        if (isSeries) {
            const seriesLength = Math.min(Number(boInput.value), 9);
            for (let i = 0; i < seriesLength; i++) {
                const row = byId(`match_row_${i}`);
                const error = getResultValidationError(
                    form.elements.namedItem(`match_${i}_home`).value,
                    form.elements.namedItem(`match_${i}_away`).value,
                    byId(`match_${i}_decidedIn`).value,
                    form.elements.namedItem(`match_${i}_shootoutHome`).value,
                    form.elements.namedItem(`match_${i}_shootoutAway`).value,
                    row.dataset.allowUndetermined === 'true',
                    row.dataset.allowTiedShootout === 'true'
                );
                if (error) {
                    selectSeriesGame(i);
                    return `Utkání série ${i + 1}: ${error}`;
                }
            }
            return null;
        }

        return getResultValidationError(
            byId('scoreHome').value,
            byId('scoreAway').value,
            byId('decidedIn').value,
            byId('shootoutScoreHome').value,
            byId('shootoutScoreAway').value,
            form.dataset.allowUndetermined === 'true',
            form.dataset.allowTiedShootout === 'true'
        );
    }

    function markChanged() {
        form.dataset.dirty = 'true';
        if (saveStatus) saveStatus.textContent = 'Neuložené změny';
        if (validationMessage) validationMessage.hidden = true;
    }

    document.addEventListener('click', event => {
        const seriesGameTab = event.target.closest('[data-series-game]');
        if (seriesGameTab) selectSeriesGame(Number(seriesGameTab.dataset.seriesGame));
        const swapButton = event.target.closest('[data-swap-sides]');
        if (swapButton) swapSides(Number(swapButton.dataset.swapSides));
        if (event.target.closest('[data-open-result-help]')) byId('result-instructions-dialog').showModal();
        if (event.target.closest('[data-close-result-help]')) byId('result-instructions-dialog').close();
    });

    seasonSelect.addEventListener('change', updateTeamOptions);
    isBaraz.addEventListener('change', toggleBarazLigaEdit);
    matchLeague?.addEventListener('change', updateTeamOptions);
    isPlayoff.addEventListener('change', toggleBOInput);
    boInput.addEventListener('input', toggleBOInput);
    byId('decidedIn').addEventListener('change', toggleShootoutScores);
    for (const field of form.querySelectorAll('input, select')) {
        field.addEventListener('input', () => {
            markChanged();
            updateMainScorePreview();
            updateSeriesPreview();
        });
        field.addEventListener('change', markChanged);
    }
    for (let i = 0; i < 9; i++) byId(`match_${i}_decidedIn`)?.addEventListener('change', () => toggleSeriesShootout(i));

    if (isPlayoff.checked && Number(boInput.value) > 1) {
        for (let i = 0; i < Math.min(Number(boInput.value), 9); i++) {
            const home = form.elements.namedItem(`match_${i}_home`).value;
            const away = form.elements.namedItem(`match_${i}_away`).value;
            if (home === '' || away === '') {
                activeSeriesGame = i;
                break;
            }
        }
    }

    form.addEventListener('submit', event => {
        const error = validateForm();
        if (error) {
            event.preventDefault();
            validationMessage.textContent = error;
            validationMessage.hidden = false;
            validationMessage.scrollIntoView({ behavior: 'smooth', block: 'center' });
            validationMessage.focus();
            return;
        }
        validationMessage.hidden = true;
        form.dataset.submitting = 'true';
        if (submitButton) {
            submitButton.disabled = true;
            submitButton.textContent = 'Ukládám…';
        }
        if (saveStatus) saveStatus.textContent = 'Změny se ukládají…';
    });

    window.addEventListener('beforeunload', event => {
        if (form.dataset.dirty === 'true' && form.dataset.submitting !== 'true') {
            event.preventDefault();
            event.returnValue = '';
        }
    });

    toggleBOInput();
    toggleBarazLigaEdit();
    toggleShootoutScores();
    for (let i = 0; i < 9; i++) toggleSeriesShootout(i);
    updateTeamOptions();
    updateMainScorePreview();
    updateSeriesPreview();
})();