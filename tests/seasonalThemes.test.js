const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
    applySeasonalTheme,
    buildSeasonalThemeSettings,
    getActiveSeasonalTheme,
    normalizeSeasonalThemeSettings
} = require('../utils/seasonalThemes');

const adminRoutes = fs.readFileSync(path.join(__dirname, '../routes/admin.js'), 'utf8');
const userRoutes = fs.readFileSync(path.join(__dirname, '../routes/user.js'), 'utf8');
const browserScript = fs.readFileSync(path.join(__dirname, '../public/js/seasonal-themes.js'), 'utf8');
const styles = fs.readFileSync(path.join(__dirname, '../public/css/styles.css'), 'utf8');

test('one selected theme can be scheduled with either boundary or both', () => {
    const startOnly = buildSeasonalThemeSettings({
        themeId: 'christmas',
        scheduleEnabled: 'true',
        scheduleStart: '2026-12-24T00:00',
        scheduleEnd: ''
    });
    assert.equal(startOnly.themeId, 'christmas');
    assert.equal(startOnly.schedule.start.toISOString(), '2026-12-23T23:00:00.000Z');
    assert.equal(startOnly.schedule.end, null);

    const endOnly = buildSeasonalThemeSettings({
        themeId: 'new-year',
        scheduleEnabled: 'true',
        scheduleStart: '',
        scheduleEnd: '2027-01-01T02:00'
    });
    assert.equal(endOnly.schedule.start, null);
    assert.equal(endOnly.schedule.end.toISOString(), '2027-01-01T01:00:00.000Z');

    const both = buildSeasonalThemeSettings({
        themeId: 'christmas',
        scheduleEnabled: 'true',
        scheduleStart: '2026-12-24T00:00',
        scheduleEnd: '2026-12-26T00:00'
    });
    assert.equal(both.schedule.start.toISOString(), '2026-12-23T23:00:00.000Z');
    assert.equal(both.schedule.end.toISOString(), '2026-12-25T23:00:00.000Z');

    assert.throws(() => buildSeasonalThemeSettings({
        themeId: 'christmas',
        scheduleEnabled: 'true',
        scheduleStart: '',
        scheduleEnd: ''
    }), /alespoň jeden čas/i);
    assert.throws(() => buildSeasonalThemeSettings({
        themeId: 'christmas',
        scheduleEnabled: 'true',
        scheduleStart: '2026-12-26T00:00',
        scheduleEnd: '2026-12-25T00:00'
    }), /po jeho začátku/i);
});

test('schedule boundaries activate and deactivate the chosen theme as configured', () => {
    const startsLater = { seasonalThemes: {
        themeId: 'new-year',
        scheduleEnabled: true,
        schedule: { start: new Date('2026-12-31T23:00:00.000Z'), end: null }
    } };
    assert.equal(getActiveSeasonalTheme(startsLater, new Date('2026-12-31T22:59:59.000Z')), null);
    assert.equal(getActiveSeasonalTheme(startsLater, new Date('2026-12-31T23:00:00.000Z')).id, 'new-year');

    const endsLater = { seasonalThemes: {
        themeId: 'christmas',
        scheduleEnabled: true,
        schedule: { start: null, end: new Date('2027-01-01T01:00:00.000Z') }
    } };
    assert.equal(getActiveSeasonalTheme(endsLater, new Date('2027-01-01T00:59:59.000Z')).id, 'christmas');
    assert.equal(getActiveSeasonalTheme(endsLater, new Date('2027-01-01T01:00:00.000Z')), null);
});

test('legacy theme settings are converted to a single compatible selection and schedule', () => {
    const normalized = normalizeSeasonalThemeSettings({
        christmasThemeEnabled: true,
        newYearThemeScheduleEnabled: true,
        newYearThemeScheduleStart: new Date('2026-12-31T23:00:00.000Z'),
        newYearThemeScheduleEnd: new Date('2027-01-01T01:00:00.000Z')
    });

    assert.equal(normalized.themeId, 'new-year');
    assert.equal(normalized.scheduleEnabled, true);
    assert.equal(normalized.schedule.start.toISOString(), '2026-12-31T23:00:00.000Z');
});

test('admin has one compact theme selector and one optional timer', () => {
    assert.match(adminRoutes, /action="\/admin\/settings\/seasonal-themes"/);
    assert.match(adminRoutes, /name="themeId"/);
    assert.match(adminRoutes, /name="scheduleEnabled"/);
    assert.match(adminRoutes, /name="scheduleStart"/);
    assert.match(adminRoutes, /name="scheduleEnd"/);
    assert.equal((adminRoutes.match(/name="scheduleStart"/g) || []).length, 1);
    assert.equal((adminRoutes.match(/name="scheduleEnd"/g) || []).length, 1);
    assert.doesNotMatch(styles, /\.settings-card \.theme-settings-item\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
    assert.match(userRoutes, /applySeasonalTheme\(html, settings\)/);
    assert.match(browserScript, /seasonalThemeSchedule/);
    assert.match(browserScript, /classList\.toggle/);
});