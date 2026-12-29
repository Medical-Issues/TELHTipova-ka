(() => {
    const script = document.currentScript;
    const jobId = script?.dataset.jobId;
    const table = document.querySelector('[data-zone-probability-table]');
    if (!table) return;

    const toggles = table.querySelectorAll('[data-standings-view-toggle]');
    const panels = table.querySelectorAll('[data-standings-view-panel]');
    const setActiveView = view => {
        toggles.forEach(toggle => {
            const isActive = toggle.dataset.standingsViewToggle === view;
            toggle.classList.toggle('active', isActive);
            toggle.setAttribute('aria-pressed', String(isActive));
        });
        panels.forEach(panel => {
            panel.hidden = panel.dataset.standingsViewPanel !== view;
        });
    };
    toggles.forEach(toggle => {
        toggle.addEventListener('click', () => setActiveView(toggle.dataset.standingsViewToggle));
    });

    const formatProbability = (value, isUnobservedPossible = false) => {
        if (isUnobservedPossible) return '>0,00%';
        const numericValue = Number(value);
        const roundedValue = Math.round(Math.max(0, Math.min(100, Number.isFinite(numericValue) ? numericValue : 0)) * 100) / 100;
        return `${new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 2 }).format(roundedValue)}%`;
    };
    const isUnobservedPossible = (probability, key) =>
        probability.sampledZones?.[key] === false &&
        probability.possibleZones?.[key] === true &&
        Number(probability[key]) < 100;

    const loadingIndicator = table.querySelector('[data-zone-probability-loading]');
    const removeRetryButton = () => {
        const button = loadingIndicator?.querySelector('[data-zone-probability-retry]');
        if (button) loadingIndicator.removeChild(button);
    };
    const showLoading = message => {
        if (!loadingIndicator) return;
        loadingIndicator.classList.remove('is-failed');
        const label = loadingIndicator.querySelector('[data-zone-probability-loading-text]');
        if (label) label.textContent = message;
        removeRetryButton();
        if (!loadingIndicator.querySelector('.zone-prob-loading-track')) {
            const track = document.createElement('span');
            track.className = 'zone-prob-loading-track';
            track.setAttribute('role', 'progressbar');
            track.setAttribute('aria-label', 'Výpočet pravděpodobností probíhá');
            track.setAttribute('aria-valuemin', '0');
            track.setAttribute('aria-valuemax', '100');
            const animation = document.createElement('span');
            animation.setAttribute('aria-hidden', 'true');
            track.appendChild(animation);
            loadingIndicator.appendChild(track);
        }
    };
    const markUnavailable = (message, reloadOnRetry = false) => {
        table.querySelectorAll('[data-zone-probability-view-row]').forEach(row => {
            const bar = row.querySelector('[data-zone-probability-bar]');
            if (bar) bar.setAttribute('aria-label', 'Pravděpodobnosti se nepodařilo načíst.');
            const values = row.querySelector('[data-zone-probability-values]');
            if (values) values.textContent = 'Výpočet se nezdařil.';
        });
        if (!loadingIndicator) return;
        const label = loadingIndicator.querySelector('[data-zone-probability-loading-text]');
        if (label) label.textContent = message;
        loadingIndicator.querySelector('.zone-prob-loading-track')?.remove();
        loadingIndicator.classList.add('is-failed');
        let retryButton = loadingIndicator.querySelector('[data-zone-probability-retry]');
        if (!retryButton) {
            retryButton = document.createElement('button');
            retryButton.type = 'button';
            retryButton.className = 'zone-probability-retry';
            retryButton.dataset.zoneProbabilityRetry = 'true';
            retryButton.addEventListener('click', () => {
                if (retryButton.dataset.reload === 'true') {
                    return window.location.reload();
                }
                return retryCalculation(retryButton);
            });
            loadingIndicator.appendChild(retryButton);
        }
        retryButton.textContent = reloadOnRetry ? 'Obnovit stránku' : 'Zkusit znovu';
        retryButton.dataset.reload = String(reloadOnRetry);
        retryButton.disabled = false;
    };

    const renderProbabilities = groups => {
        const quarterfinalLimit = Number(table.dataset.quarterfinal) || 0;
        const playinLimit = Number(table.dataset.playin) || 0;
        const relegationLimit = Number(table.dataset.relegation) || 0;
        const hasPlayin = playinLimit > quarterfinalLimit;

        table.querySelectorAll('[data-zone-probability-view-row]').forEach(row => {
            const probability = groups?.[row.dataset.zoneProbabilityGroup]?.[row.dataset.zoneProbabilityTeam];
            const bar = row.querySelector('[data-zone-probability-bar]');
            const values = row.querySelector('[data-zone-probability-values]');
            if (!probability || !bar || !values) return;

            const zoneSlots = probability.zoneSlots;
            const hasZone = (key, fallback) => zoneSlots && Number.isFinite(Number(zoneSlots[key]))
                ? Number(zoneSlots[key]) > 0
                : fallback;
            const categories = [];
            if (hasZone('quarterfinal', quarterfinalLimit > 0)) {
                categories.push({ key: 'quarterfinal', label: `Top ${quarterfinalLimit}` });
            }
            if (hasZone('playin', hasPlayin)) {
                categories.push({ key: 'playin', label: `Předkolo · Top ${playinLimit}` });
            }
            if (hasZone('neutral', true)) categories.push({ key: 'neutral', label: 'Mimo play-off' });
            if (hasZone('relegation', relegationLimit > 0)) {
                categories.push({ key: 'relegation', label: 'Baráž / sestup' });
            }

            const segments = [];
            const valueLabels = [];
            categories.forEach(category => {
                const numericValue = Number(probability[category.key]) || 0;
                const formattedValue = formatProbability(numericValue, isUnobservedPossible(probability, category.key));
                const segment = document.createElement('span');
                segment.className = `zone-probability-segment zone-probability-segment--${category.key}`;
                segment.style.width = `${Math.max(0, Math.min(100, numericValue))}%`;
                segment.title = `${category.label} ${formattedValue}`;
                segment.setAttribute('aria-hidden', 'true');
                segments.push(segment);

                const valueLabel = document.createElement('span');
                valueLabel.className = `zone-probability-value zone-probability-value--${category.key}`;
                valueLabel.textContent = formattedValue;
                valueLabel.title = category.label;
                valueLabel.setAttribute('aria-label', `${category.label}: ${formattedValue}`);
                valueLabels.push(valueLabel);
            });

            bar.replaceChildren(...segments);
            bar.setAttribute('aria-label', categories.map(category =>
                `${category.label}: ${formatProbability(probability[category.key], isUnobservedPossible(probability, category.key))}`
            ).join(', '));
            values.replaceChildren(...valueLabels);
        });
        loadingIndicator?.remove();
    };

    if (!jobId) {
        markUnavailable('Výpočet se nespustil. Obnov stránku a zkus to znovu.', true);
        return;
    }

    let attempts = 0;
    let consecutiveFailures = 0;
    const poll = async () => {
        attempts++;
        try {
            const response = await fetch(`/api/zone-probabilities/${encodeURIComponent(jobId)}`, {
                headers: { Accept: 'application/json' },
                cache: 'no-store'
            });
            if (!response.ok) {
                const error = await response.json().catch(() => ({}));
                const message = response.status === 404
                    ? 'Výpočet už není dostupný. Obnov stránku a zkus to znovu.'
                    : response.status === 500
                        ? 'Výpočet pravděpodobností skončil chybou.'
                        : error.error || `Stav výpočtu se nepodařilo načíst (HTTP ${response.status}).`;
                markUnavailable(message, response.status === 404);
                return;
            }
            consecutiveFailures = 0;
            const job = await response.json();
            if (job.status === 'complete') {
                renderProbabilities(job.zoneProbabilities);
                return;
            }
            if (job.status !== 'pending') {
                markUnavailable(job.status === 'failed'
                    ? 'Výpočet pravděpodobností skončil chybou.'
                    : 'Server vrátil neznámý stav výpočtu.');
                return;
            }
            if (attempts >= 900) {
                markUnavailable('Výpočet trvá příliš dlouho. Můžeš jej spustit znovu.');
                return;
            }
        } catch (error) {
            consecutiveFailures++;
            if (consecutiveFailures >= 3) {
                markUnavailable('Připojení k serveru se přerušilo. Zkontroluj připojení a zkus to znovu.');
                return;
            }
            if (attempts >= 900) {
                markUnavailable('Výpočet trvá příliš dlouho. Můžeš jej spustit znovu.');
                return;
            }
        }
        window.setTimeout(poll, 1000);
    };

    const retryCalculation = async button => {
        if (!jobId) {
            window.location.reload();
            return;
        }

        button.disabled = true;
        showLoading('Znovu spouštím výpočet pravděpodobností…');
        attempts = 0;
        consecutiveFailures = 0;
        try {
            const csrfToken = document.getElementById?.('globalCsrfToken')?.value || '';
            const response = await fetch(`/api/zone-probabilities/${encodeURIComponent(jobId)}/retry`, {
                method: 'POST',
                headers: { 'X-CSRF-Token': csrfToken, Accept: 'application/json' },
                cache: 'no-store'
            });
            const result = await response.json().catch(() => ({}));
            if (response.status === 404) {
                window.location.reload();
                return;
            }
            if (!response.ok) {
                if (response.status === 409) {
                    markUnavailable(result.error || 'Výpočet opakovaně selhal.', true);
                    return;
                }
                markUnavailable(result.error || 'Opakované spuštění výpočtu selhalo.');
                return;
            }
            await poll();
        } catch (error) {
            markUnavailable('Výpočet se nepodařilo znovu spustit. Zkontroluj připojení a zkus to znovu.');
        }
    };

    poll();
})();