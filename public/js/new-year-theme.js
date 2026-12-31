(() => {
    const body = document.body;
    if (!body?.classList.contains('usersite')) return;

    const start = Date.parse(body.dataset.newYearThemeStart || '');
    const end = Date.parse(body.dataset.newYearThemeEnd || '');
    const serverNow = Number(body.dataset.themeServerNow);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end || !Number.isFinite(serverNow)) return;

    const clientStartedAt = Date.now();
    const manualEnabled = body.dataset.newYearThemeManual === 'true';
    const christmasEnabled = body.dataset.christmasThemeEnabled === 'true';
    const maximumTimeout = 2 ** 31 - 1;
    let timer;

    const updateTheme = () => {
        const now = serverNow + Date.now() - clientStartedAt;
        const scheduledEnabled = now >= start && now < end;
        const newYearEnabled = manualEnabled || scheduledEnabled;

        body.classList.toggle('new-year-theme', newYearEnabled);
        body.classList.toggle('christmas-theme', !newYearEnabled && christmasEnabled);

        clearTimeout(timer);
        const nextBoundary = now < start ? start : now < end ? end : null;
        if (nextBoundary !== null) {
            timer = setTimeout(updateTheme, Math.min(Math.max(50, nextBoundary - now + 20), maximumTimeout));
        }
    };

    updateTheme();
})();