const { formatPragueDateTimeLocal, parsePragueDateTimeLocal } = require('./newYearTheme');

const SEASONAL_THEMES = [
    { id: 'christmas', label: 'Vánoční vzhled', icon: '🎄', className: 'christmas-theme' },
    { id: 'new-year', label: 'Novoroční vzhled', icon: '🎆', className: 'new-year-theme' }
];

const themesById = new Map(SEASONAL_THEMES.map(theme => [theme.id, theme]));

function parseDate(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}

function normalizeSchedule(value) {
    if (!value || typeof value !== 'object') return null;
    const start = parseDate(value.start);
    const end = parseDate(value.end);
    if (value.start && !start || value.end && !end || start && end && start >= end) return null;
    if (!start && !end) return null;
    return { start, end };
}

function normalizeSeasonalThemeSettings(settings = {}, now = new Date()) {
    const stored = settings?.seasonalThemes;
    if (stored && typeof stored === 'object' && Object.hasOwn(stored, 'themeId')) {
        const schedule = normalizeSchedule(stored.schedule);
        const scheduleEnabled = stored.scheduleEnabled === true && Boolean(schedule);
        const transitionThemeId = scheduleEnabled && schedule?.end
            && themesById.has(stored.transitionThemeId)
            && stored.transitionThemeId !== stored.themeId
            ? stored.transitionThemeId
            : '';
        return {
            themeId: themesById.has(stored.themeId) ? stored.themeId : '',
            transitionThemeId,
            scheduleEnabled,
            schedule: scheduleEnabled ? schedule : { start: null, end: null }
        };
    }

    let themeId = '';
    let schedule = null;
    if (stored && typeof stored === 'object' && stored.schedules && typeof stored.schedules === 'object') {
        const legacySchedules = Object.entries(stored.schedules)
            .filter(([id]) => themesById.has(id))
            .map(([id, value]) => ({ id, schedule: normalizeSchedule(value) }))
            .filter(entry => entry.schedule)
            .sort((a, b) => {
                const nowTime = parseDate(now)?.getTime() ?? Date.now();
                const aActive = (!a.schedule.start || nowTime >= a.schedule.start.getTime())
                    && (!a.schedule.end || nowTime < a.schedule.end.getTime());
                const bActive = (!b.schedule.start || nowTime >= b.schedule.start.getTime())
                    && (!b.schedule.end || nowTime < b.schedule.end.getTime());
                if (aActive !== bActive) return aActive ? -1 : 1;
                const aDistance = a.schedule.start ? Math.abs(a.schedule.start.getTime() - nowTime) : 0;
                const bDistance = b.schedule.start ? Math.abs(b.schedule.start.getTime() - nowTime) : 0;
                return aDistance - bDistance;
            });
        if (legacySchedules.length) {
            themeId = legacySchedules[0].id;
            schedule = legacySchedules[0].schedule;
        } else if (themesById.has(stored.manualThemeId)) {
            themeId = stored.manualThemeId;
        }
    } else if (settings?.newYearThemeScheduleEnabled === true) {
        themeId = 'new-year';
        schedule = normalizeSchedule({
            start: settings.newYearThemeScheduleStart,
            end: settings.newYearThemeScheduleEnd
        });
    }

    if (!themeId) {
        if (settings?.newYearThemeEnabled === true) themeId = 'new-year';
        else if (settings?.christmasThemeEnabled === true) themeId = 'christmas';
    }

    const scheduleEnabled = Boolean(schedule);
    return { themeId, transitionThemeId: '', scheduleEnabled, schedule: schedule || { start: null, end: null } };
}

function getActiveSeasonalTheme(settings = {}, now = new Date()) {
    const normalized = normalizeSeasonalThemeSettings(settings, now);
    const currentTime = parseDate(now);
    const theme = themesById.get(normalized.themeId);
    if (!theme) return null;

    if (!normalized.scheduleEnabled) return { ...theme, source: 'manual' };
    if (!currentTime) return null;

    const { start, end } = normalized.schedule;
    const afterStart = !start || currentTime >= start;
    const beforeEnd = !end || currentTime < end;
    if (afterStart && beforeEnd) {
        return { ...theme, source: 'schedule' };
    }
    if (end && currentTime >= end && normalized.transitionThemeId) {
        const transitionTheme = themesById.get(normalized.transitionThemeId);
        return { ...transitionTheme, source: 'transition' };
    }
    return null;
}

function buildSeasonalThemeSettings(input = {}) {
    const themeId = typeof input.themeId === 'string' ? input.themeId : '';
    if (themeId && !themesById.has(themeId)) {
        throw new Error('Vyberte platný vzhled.');
    }

    const scheduleEnabled = input.scheduleEnabled === 'true';
    if (!scheduleEnabled) return { themeId, transitionThemeId: '', scheduleEnabled: false, schedule: { start: null, end: null } };
    if (!themeId) throw new Error('Pro časovač nejprve vyberte vzhled.');

    const transitionThemeId = typeof input.transitionThemeId === 'string' ? input.transitionThemeId : '';
    if (transitionThemeId && !themesById.has(transitionThemeId)) {
        throw new Error('Vyberte platný vzhled pro přechod.');
    }
    if (transitionThemeId && transitionThemeId === themeId) {
        throw new Error('Vzhled po skončení časovače musí být jiný.');
    }

    const startInput = typeof input.scheduleStart === 'string' ? input.scheduleStart.trim() : '';
    const endInput = typeof input.scheduleEnd === 'string' ? input.scheduleEnd.trim() : '';
    if (!startInput && !endInput) {
        throw new Error('Pro časovač vyplňte alespoň jeden čas zapnutí nebo vypnutí.');
    }

    const start = startInput ? parsePragueDateTimeLocal(startInput) : null;
    const end = endInput ? parsePragueDateTimeLocal(endInput) : null;
    if (start && end && start >= end) {
        throw new Error('Čas vypnutí musí být po jeho začátku.');
    }
    if (transitionThemeId && !end) {
        throw new Error('Pro přechod na další vzhled vyplňte čas vypnutí.');
    }

    return { themeId, transitionThemeId, scheduleEnabled: true, schedule: { start, end } };
}

function escapeAttribute(value) {
    return String(value).replace(/[&<>"']/g, character => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[character]);
}

function applySeasonalTheme(html, settings = {}, now = new Date()) {
    if (typeof html !== 'string') return html;

    const normalized = normalizeSeasonalThemeSettings(settings, now);
    const activeTheme = getActiveSeasonalTheme(settings, now);
    const themeClasses = SEASONAL_THEMES.map(({ id, className }) => ({ id, className }));
    const selectedTheme = themesById.get(normalized.themeId);
    const schedule = normalized.scheduleEnabled && selectedTheme
        ? {
            className: selectedTheme.className,
            transitionClass: themesById.get(normalized.transitionThemeId)?.className || '',
            start: normalized.schedule.start?.toISOString() || null,
            end: normalized.schedule.end?.toISOString() || null
        }
        : null;
    const serverNow = parseDate(now) || new Date();
    let hasUserBody = false;

    const themedHtml = html.replace(/<body\b([^>]*)>/i, openingTag => {
        const classAttribute = openingTag.match(/\bclass=(['"])(.*?)\1/i);
        if (!classAttribute) return openingTag;

        const classNames = classAttribute[2].split(/\s+/).filter(Boolean)
            .filter(className => !SEASONAL_THEMES.some(theme => theme.className === className));
        if (!classNames.includes('usersite')) return openingTag;
        hasUserBody = true;
        if (activeTheme && !classNames.includes(activeTheme.className)) classNames.push(activeTheme.className);

        let updatedTag = openingTag.replace(
            classAttribute[0],
            `class=${classAttribute[1]}${classNames.join(' ')}${classAttribute[1]}`
        );
        updatedTag = updatedTag.replace(/\sdata-seasonal-theme-(?:schedule|classes|manual-class)="[^"]*"/g, '');
        updatedTag = updatedTag.replace(/\sdata-theme-server-now="[^"]*"/g, '');
        if (schedule) {
            const attributes = [
                ['data-seasonal-theme-schedule', JSON.stringify(schedule)],
                ['data-seasonal-theme-classes', JSON.stringify(themeClasses)],
                ['data-seasonal-manual-class', ''],
                ['data-theme-server-now', String(serverNow.getTime())]
            ].map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`).join('');
            updatedTag = updatedTag.replace(/>$/, `${attributes}>`);
        }
        return updatedTag;
    });

    if (!hasUserBody) return themedHtml;

    const themesToLoad = new Set([activeTheme?.id, selectedTheme?.id, normalized.transitionThemeId]);
    let pageWithGreeting = themedHtml;
    if (themesToLoad.has('new-year')) {
        const greeting = '<aside class="new-year-greeting-card" aria-label="Novoroční přání"><img class="new-year-greeting-logo" src="/images/logo.png" alt=""><img class="new-year-greeting-image" src="/images/new-year-greeting-branded.svg" alt="TELH Tipovačka přeje šťastný nový rok 2027. Ať vám to padá do branky a tipy vycházejí."></aside>';
        pageWithGreeting = pageWithGreeting.replace(/<\/header>/i, `</header>${greeting}`);
    }

    const scripts = [];
    if (themesToLoad.has('christmas')) {
        scripts.push('<script src="/js/christmas-effects.js" defer></script>');
    }
    if (themesToLoad.has('new-year')) {
        scripts.push('<script src="/js/new-year-effects.js" defer></script>');
    }
    if (schedule) scripts.push('<script src="/js/seasonal-themes.js" defer></script>');
    if (!scripts.length) return pageWithGreeting;

    return pageWithGreeting.replace(/<\/body>/i, `${scripts.join('')}</body>`);
}

function formatSeasonalSchedule(value) {
    return formatPragueDateTimeLocal(value);
}

module.exports = {
    SEASONAL_THEMES,
    applySeasonalTheme,
    buildSeasonalThemeSettings,
    formatSeasonalSchedule,
    getActiveSeasonalTheme,
    normalizeSeasonalThemeSettings
};