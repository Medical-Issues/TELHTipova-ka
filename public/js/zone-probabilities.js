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

    const markUnavailable = () => {
        table.querySelectorAll('[data-zone-probability-view-row]').forEach(row => {
            const bar = row.querySelector('[data-zone-probability-bar]');
            if (bar) bar.setAttribute('aria-label', 'Pravděpodobnosti se nepodařilo načíst.');
            const values = row.querySelector('[data-zone-probability-values]');
            if (values) values.textContent = 'Pravděpodobnosti se nepodařilo načíst.';
        });
        table.querySelectorAll('[data-zone-probability-loading]').forEach(indicator => {
            const label = indicator.querySelector('[data-zone-probability-loading-text]');
            if (label) label.textContent = 'Pravděpodobnosti se nepodařilo načíst.';
            indicator.querySelector('.zone-prob-loading-track')?.remove();
            indicator.classList.add('is-failed');
        });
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
        table.querySelectorAll('[data-zone-probability-loading]').forEach(indicator => indicator.remove());
    };

    if (!jobId) {
        markUnavailable();
        return;
    }

    let attempts = 0;
    const poll = async () => {
        attempts++;
        try {
            const response = await fetch(`/api/zone-probabilities/${encodeURIComponent(jobId)}`, {
                headers: { Accept: 'application/json' },
                cache: 'no-store'
            });
            if (!response.ok) {
                markUnavailable();
                return;
            }
            const job = await response.json();
            if (job.status === 'complete') {
                renderProbabilities(job.zoneProbabilities);
                return;
            }
            if (job.status !== 'pending') {
                markUnavailable();
                return;
            }
            if (attempts >= 900) {
                markUnavailable();
                return;
            }
        } catch (error) {
            if (attempts >= 900) {
                markUnavailable();
                return;
            }
        }
        window.setTimeout(poll, 1000);
    };

    poll();
})();