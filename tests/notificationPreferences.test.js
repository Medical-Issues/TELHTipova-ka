const assert = require('node:assert/strict');
const test = require('node:test');
const {
    DEFAULT_NOTIFICATION_PREFERENCES,
    NOTIFICATION_CATEGORIES,
    getNotificationPreferences,
    parseNotificationPreferences,
    shouldSendNotification,
    shouldSendReminder
} = require('../utils/notificationPreferences');

test('legacy users keep current notification behavior by default', () => {
    const preferences = getNotificationPreferences({ username: 'legacy-user' });

    assert.deepEqual(preferences, DEFAULT_NOTIFICATION_PREFERENCES);
    assert.equal(shouldSendNotification({ username: 'legacy-user' }, 'newMatches'), true);
    assert.equal(shouldSendReminder({ username: 'legacy-user' }, 240, 0), false);
    assert.equal(shouldSendReminder({ username: 'legacy-user' }, 60, 0), true);
    assert.equal(shouldSendReminder({ username: 'legacy-user' }, 240, 1), true);
});

test('preference submission accepts only known categories and predefined reminder times', () => {
    const preferences = parseNotificationPreferences({
        categories: ['matchReminders', 'matchResults', 'not-a-category'],
        reminderMinutes: ['10080', '720', '60', '60', '5'],
        reminderMode_10080: 'all-games',
        reminderMode_720: 'only-missing',
        reminderMode_60: 'all-games'
    });

    assert.equal(preferences.categories.matchReminders, true);
    assert.equal(preferences.categories.matchResults, true);
    assert.equal(preferences.categories.newMatches, false);
    assert.deepEqual(preferences.reminderMinutes, [10080, 720, 60]);
    assert.deepEqual(preferences.reminderModes, {
        10080: 'all-games',
        720: 'only-missing',
        60: 'all-games'
    });
    assert.equal(Object.keys(preferences.categories).length, NOTIFICATION_CATEGORIES.length);
});

test('legacy shared reminder mode migrates to every selected reminder time', () => {
    const preferences = getNotificationPreferences({
        notificationPreferences: {
            reminderMinutes: [240, 60],
            reminderMode: 'all-games'
        }
    });

    assert.deepEqual(preferences.reminderModes, { 240: 'all-games', 60: 'all-games' });
});

test('each notification category can be disabled independently', () => {
    const user = {
        notificationPreferences: {
            categories: { newMatches: false, matchResults: false }
        }
    };

    assert.equal(shouldSendNotification(user, 'newMatches'), false);
    assert.equal(shouldSendNotification(user, 'matchResults'), false);
    assert.equal(shouldSendNotification(user, 'transfers'), true);
});

test('each reminder time independently controls whether it is sent after tips are done', () => {
    const user = {
        notificationPreferences: {
            categories: { matchReminders: true, allTipsDone: false },
            reminderMinutes: [10080, 720, 30],
            reminderModes: {
                10080: 'all-games',
                720: 'only-missing',
                30: 'all-games'
            }
        }
    };

    assert.equal(shouldSendReminder(user, 10080, 0), true);
    assert.equal(shouldSendReminder(user, 720, 1), true);
    assert.equal(shouldSendReminder(user, 720, 0), false);
    assert.equal(shouldSendReminder(user, 30, 0), true);
    assert.equal(shouldSendReminder(user, 60, 1), false);
});

test('reminders and completed-tip confirmations have separate controls', () => {
    const user = {
        notificationPreferences: {
            categories: { matchReminders: false, allTipsDone: true },
            reminderMinutes: [60],
            reminderModes: { 60: 'only-missing' }
        }
    };

    assert.equal(shouldSendReminder(user, 60, 0), false);
    user.notificationPreferences.categories.matchReminders = true;
    user.notificationPreferences.categories.allTipsDone = false;
    assert.equal(shouldSendReminder(user, 60, 0), false);
});