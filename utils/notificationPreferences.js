const REMINDER_PRESETS = [
    { minutes: 10080, label: '7 dní', notificationText: '7 dní' },
    { minutes: 4320, label: '3 dny', notificationText: '3 dny' },
    { minutes: 2880, label: '2 dny', notificationText: '2 dny' },
    { minutes: 1440, label: '24 hodin', notificationText: '24 hodin' },
    { minutes: 720, label: '12 hodin', notificationText: '12 hodin' },
    { minutes: 240, label: '4 hodiny', notificationText: '4 hodiny' },
    { minutes: 120, label: '2 hodiny', notificationText: '2 hodiny' },
    { minutes: 60, label: '1 hodina', notificationText: 'hodinu' },
    { minutes: 30, label: '30 minut', notificationText: '30 minut' }
];

const NOTIFICATION_CATEGORIES = [
    { key: 'matchReminders', label: 'Připomínky před zápasem' },
    { key: 'snoozedReminders', label: 'Odložená připomínka po 15 minutách' },
    { key: 'allTipsDone', label: 'Potvrzení, že mám všechny tipy hotové' },
    { key: 'newMatches', label: 'Nově vypsané zápasy' },
    { key: 'roundCompleted', label: 'Odehrané kolo' },
    { key: 'matchResults', label: 'Vyhodnocené zápasy' },
    { key: 'seriesCompleted', label: 'Ukončené playoff série' },
    { key: 'seriesProgress', label: 'Průběžný stav playoff série' },
    { key: 'matchUpdates', label: 'Změny u zápasů' },
    { key: 'transfers', label: 'Novinky v přestupech' },
    { key: 'leagueEnd', label: 'Ukončení základní části ligy' },
    { key: 'adminBroadcast', label: 'Testovací ping od administrátora' },
    { key: 'versionUpdates', label: 'Oznámení o nové verzi aplikace' }
];

const DEFAULT_CATEGORIES = Object.fromEntries(NOTIFICATION_CATEGORIES.map(({ key }) => [key, true]));
const DEFAULT_NOTIFICATION_PREFERENCES = {
    categories: DEFAULT_CATEGORIES,
    reminderMinutes: [240, 60],
    reminderModes: { 240: 'only-missing', 60: 'only-missing' }
};

function uniqueReminderMinutes(values) {
    const allowed = new Set(REMINDER_PRESETS.map(({ minutes }) => minutes));
    const list = Array.isArray(values) ? values : [values];
    return [...new Set(list.map(Number).filter(value => allowed.has(value)))];
}

function normalizeReminderMode(value, fallback = 'only-missing') {
    if (value === 'all-games' || value === 'only-missing') return value;
    return fallback;
}

function reminderTimeText(minutes) {
    const preset = REMINDER_PRESETS.find(option => option.minutes === Number(minutes));
    return preset?.notificationText || `${minutes} minut`;
}

function getMatchResultNotificationCategory(match) {
    return match?.isPlayoff && Number(match.bo) > 1 ? 'seriesCompleted' : 'matchResults';
}

function getNotificationPreferences(user) {
    const stored = user?.notificationPreferences;
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
        return {
            categories: { ...DEFAULT_CATEGORIES },
            reminderMinutes: [...DEFAULT_NOTIFICATION_PREFERENCES.reminderMinutes],
            reminderModes: { ...DEFAULT_NOTIFICATION_PREFERENCES.reminderModes }
        };
    }

    const storedCategories = stored.categories && typeof stored.categories === 'object' && !Array.isArray(stored.categories)
        ? stored.categories
        : {};
    const categories = { ...DEFAULT_CATEGORIES };
    for (const { key } of NOTIFICATION_CATEGORIES) {
        if (typeof storedCategories[key] === 'boolean') categories[key] = storedCategories[key];
    }

    const reminderMinutes = Array.isArray(stored.reminderMinutes)
        ? uniqueReminderMinutes(stored.reminderMinutes)
        : [...DEFAULT_NOTIFICATION_PREFERENCES.reminderMinutes];
    const legacyMode = normalizeReminderMode(stored.reminderMode);
    const storedReminderModes = stored.reminderModes && typeof stored.reminderModes === 'object' && !Array.isArray(stored.reminderModes)
        ? stored.reminderModes
        : {};
    const reminderModes = Object.fromEntries(reminderMinutes.map(minutes => [
        minutes,
        normalizeReminderMode(storedReminderModes[minutes], legacyMode)
    ]));

    return {
        categories,
        reminderMinutes,
        reminderModes
    };
}

function parseNotificationPreferences(body = {}) {
    const enabledCategories = new Set(Array.isArray(body.categories)
        ? body.categories
        : body.categories == null ? [] : [body.categories]);
    const categories = Object.fromEntries(NOTIFICATION_CATEGORIES.map(({ key }) => [key, enabledCategories.has(key)]));
    const selectedTimes = Array.isArray(body.reminderMinutes)
        ? body.reminderMinutes
        : body.reminderMinutes == null ? [] : [body.reminderMinutes];

    const reminderMinutes = uniqueReminderMinutes(selectedTimes);
    const reminderModes = Object.fromEntries(reminderMinutes.map(minutes => [
        minutes,
        normalizeReminderMode(body[`reminderMode_${minutes}`])
    ]));

    return {
        categories,
        reminderMinutes,
        reminderModes
    };
}

function shouldSendNotification(user, category) {
    return getNotificationPreferences(user).categories[category] === true;
}

function shouldSendReminder(user, minutes, untippedCount) {
    const preferences = getNotificationPreferences(user);
    const reminderMinutes = Number(minutes);
    if (!preferences.categories.matchReminders || !preferences.reminderMinutes.includes(reminderMinutes)) return false;
    if (untippedCount > 0 || preferences.reminderModes[reminderMinutes] === 'all-games') return true;
    return Number(minutes) === 60 && preferences.categories.allTipsDone;
}

module.exports = {
    DEFAULT_NOTIFICATION_PREFERENCES,
    NOTIFICATION_CATEGORIES,
    REMINDER_PRESETS,
    getNotificationPreferences,
    getMatchResultNotificationCategory,
    parseNotificationPreferences,
    reminderTimeText,
    shouldSendNotification,
    shouldSendReminder,
    uniqueReminderMinutes
};