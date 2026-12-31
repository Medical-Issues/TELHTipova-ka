(() => {
    const body = document.body;
    if (!body?.classList.contains('usersite')) return;

    let schedule;
    let themeClasses;
    try {
        schedule = JSON.parse(body.dataset.seasonalThemeSchedule || 'null');
        themeClasses = JSON.parse(body.dataset.seasonalThemeClasses || '[]');
    } catch (error) {
        return;
    }

    const serverNow = Number(body.dataset.themeServerNow);
    if (!schedule || typeof schedule !== 'object' || !Array.isArray(themeClasses) || !Number.isFinite(serverNow)) return;

    const clientStartedAt = Date.now();
    const manualClass = body.dataset.seasonalManualClass || '';
    const maximumTimeout = 2 ** 31 - 1;
    let timer;

    const updateTheme = () => {
        const now = serverNow + Date.now() - clientStartedAt;
        const start = schedule.start ? Date.parse(schedule.start) : null;
        const end = schedule.end ? Date.parse(schedule.end) : null;
        const hasValidStart = start === null || Number.isFinite(start);
        const hasValidEnd = end === null || Number.isFinite(end);
        const scheduleActive = hasValidStart && hasValidEnd
            && (start === null || now >= start)
            && (end === null || now < end);
        const transitionStarted = end !== null && Number.isFinite(end) && now >= end;
        const activeClass = scheduleActive
            ? schedule.className
            : transitionStarted && schedule.transitionClass
                ? schedule.transitionClass
                : manualClass;

        themeClasses.forEach(theme => {
            if (theme.className) body.classList.toggle(theme.className, theme.className === activeClass);
        });

        clearTimeout(timer);
        const nextBoundary = [start, end]
            .filter(boundary => Number.isFinite(boundary) && boundary > now)
            .sort((a, b) => a - b)[0];
        if (nextBoundary !== undefined) {
            timer = setTimeout(updateTheme, Math.min(Math.max(50, nextBoundary - now + 20), maximumTimeout));
        }
    };

    updateTheme();
})();