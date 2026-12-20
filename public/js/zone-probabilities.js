(() => {
    const script = document.currentScript;
    const jobId = script?.dataset.jobId;
    const table = document.querySelector('[data-zone-probability-table]');
    if (!jobId || !table) return;

    const formatProbability = (value, clinched) => {
        if (clinched) return 100;
        if (value >= 99.99) return 99.99;
        if (value <= 0.01) return 0.01;
        if (value > 99 || value < 1) return Math.round(value * 100) / 100;
        return Math.round(value);
    };

    const createPill = (className, value, title) => {
        const pill = document.createElement('span');
        pill.className = className;
        pill.textContent = `${value}%`;
        pill.title = title;
        return pill;
    };

    const markUnavailable = () => {
        table.querySelectorAll('[data-zone-probability-badge]').forEach(badge => {
            badge.textContent = '—';
            badge.title = 'Pravděpodobnost se nepodařilo načíst.';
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
        const qfName = `Top ${quarterfinalLimit || 4}`;
        const playinName = `Top ${playinLimit || 12}`;

        table.querySelectorAll('[data-zone-probability-badge]').forEach(badge => {
            const probability = groups?.[badge.dataset.zoneProbabilityGroup]?.[badge.dataset.zoneProbabilityTeam];
            if (!probability) return;

            const clinchedQf = badge.dataset.clinchedQf === 'true';
            const clinchedPlayin = badge.dataset.clinchedPlayin === 'true';
            const locked = badge.dataset.locked === 'true';
            const qfValue = formatProbability(Number(probability.quarterfinal) || 0, clinchedQf || locked);
            const topValue = hasPlayin
                ? formatProbability((Number(probability.quarterfinal) || 0) + (Number(probability.playin) || 0), clinchedPlayin || clinchedQf || locked)
                : 0;

            if (qfValue <= 0 && topValue <= 0) {
                badge.remove();
                return;
            }

            const totalTeams = Number(badge.dataset.totalTeams) || 0;
            const minRank = Number(badge.dataset.minRank) || 1;
            const maxRank = Number(badge.dataset.maxRank) || totalTeams;
            const safeRank = totalTeams - relegationLimit;
            const formatTooltip = (value, impossible) => impossible ? '0%' : (value <= 0 ? '< 0.01%' : `${value}%`);
            const qfTooltip = formatTooltip(qfValue, quarterfinalLimit <= 0 || minRank > quarterfinalLimit);
            const topTooltip = formatTooltip(topValue, playinLimit <= 0 || minRank > playinLimit);
            const neutralTooltip = formatTooltip(probability.neutral, maxRank <= playinLimit || minRank > safeRank);
            const relegationTooltip = formatTooltip(probability.relegation, relegationLimit <= 0 || maxRank <= safeRank);
            const title = hasPlayin
                ? `${qfName}: ${qfTooltip} | ${playinName}: ${topTooltip} | Mimo PO: ${neutralTooltip} | Sestup/Baráž: ${relegationTooltip}\n\nMonte Carlo simulace (10 000 dohrání zbytku sezóny).`
                : `${qfName}: ${qfTooltip} | Mimo PO: ${neutralTooltip} | Sestup/Baráž: ${relegationTooltip}\n\nMonte Carlo simulace (10 000 dohrání zbytku sezóny).`;
            const pills = [];
            if (qfValue > 0) pills.push(createPill('zone-prob-pill zone-prob-qf', qfValue, title));
            if (hasPlayin && topValue > 0) pills.push(createPill('zone-prob-pill zone-prob-top12', topValue, title));
            badge.replaceChildren(...pills);

            const row = badge.closest('tr');
            const isClinched = row?.className.includes('clinched-') || row?.classList.contains('locked');
            const qfColor = isClinched ? 'rgba(255, 255, 255, 0.12)' : 'rgba(16, 185, 129, 0.25)';
            const topColor = isClinched ? 'rgba(255, 255, 255, 0.08)' : 'rgba(245, 158, 11, 0.15)';
            if (row) {
                row.style.background = hasPlayin
                    ? `linear-gradient(to right, ${qfColor} ${qfValue}%, ${topColor} ${qfValue}%, ${topColor} ${topValue}%, transparent ${topValue}%)`
                    : `linear-gradient(to right, ${qfColor} ${qfValue}%, transparent ${qfValue}%)`;
            }
        });
        table.querySelectorAll('[data-zone-probability-loading]').forEach(indicator => indicator.remove());
    };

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