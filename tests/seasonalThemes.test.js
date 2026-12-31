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
const modernStyles = fs.readFileSync(path.join(__dirname, '../public/css/modern-design.css'), 'utf8');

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

test('a scheduled theme can transition to another theme at its end time', () => {
    const settings = buildSeasonalThemeSettings({
        themeId: 'christmas',
        transitionThemeId: 'new-year',
        scheduleEnabled: 'true',
        scheduleStart: '2026-12-24T00:00',
        scheduleEnd: '2026-12-31T23:00'
    });
    const storedSettings = { seasonalThemes: settings };

    assert.equal(settings.transitionThemeId, 'new-year');
    assert.equal(getActiveSeasonalTheme(storedSettings, new Date('2026-12-31T21:59:59.000Z')).id, 'christmas');
    assert.equal(getActiveSeasonalTheme(storedSettings, new Date('2026-12-31T22:00:00.000Z')).id, 'new-year');
    const transitionedPage = applySeasonalTheme('<body class="usersite"></body>', storedSettings, new Date('2026-12-31T22:00:00.000Z'));
    assert.match(transitionedPage, /class="usersite new-year-theme"/);
    assert.match(transitionedPage, /&quot;transitionClass&quot;:&quot;new-year-theme&quot;/);
    assert.match(transitionedPage, /<script src="\/js\/new-year-effects\.js" defer><\/script>/);
    assert.throws(() => buildSeasonalThemeSettings({
        themeId: 'christmas',
        transitionThemeId: 'christmas',
        scheduleEnabled: 'true',
        scheduleStart: '',
        scheduleEnd: '2026-12-31T23:00'
    }), /musí být jiný/i);
    assert.throws(() => buildSeasonalThemeSettings({
        themeId: 'christmas',
        transitionThemeId: 'new-year',
        scheduleEnabled: 'true',
        scheduleStart: '2026-12-24T00:00',
        scheduleEnd: ''
    }), /čas vypnutí/i);
});

test('new-year theme adds the branded greeting while the standard image stays standalone', () => {
    const page = applySeasonalTheme('<body class="usersite"><header></header><main></main></body>', {
        seasonalThemes: { themeId: 'new-year', scheduleEnabled: false }
    }, new Date('2026-12-31T12:00:00.000Z'));
    const standardGreeting = fs.readFileSync(path.join(__dirname, '../public/images/new-year-greeting-standard.svg'), 'utf8');
    const brandedGreeting = fs.readFileSync(path.join(__dirname, '../public/images/new-year-greeting-branded.svg'), 'utf8');
    const christmasPage = applySeasonalTheme('<body class="usersite"><header></header><main></main></body>', {
        seasonalThemes: { themeId: 'christmas', scheduleEnabled: false }
    }, new Date('2026-12-31T12:00:00.000Z'));

    assert.match(page, /<\/header><aside class="new-year-greeting-card"/);
    assert.match(page, /class="new-year-greeting-logo" src="\/images\/logo\.png"/);
    assert.match(page, /\/images\/new-year-greeting-branded\.svg/);
    assert.doesNotMatch(page, /new-year-greeting-standard\.svg/);
    assert.doesNotMatch(christmasPage, /new-year-greeting/);
    assert.match(standardGreeting, /ŠŤASTNÝ<\/text>/);
    assert.match(standardGreeting, />NOVÝ ROK<\/text>/);
    assert.match(standardGreeting, /width="1080" height="1920" viewBox="0 0 1080 1920"/);
    assert.doesNotMatch(standardGreeting, /TELH|TIPOVAČKA|branky|hokej/i);
    assert.match(brandedGreeting, /TELH TIPOVAČKA/);
    assert.match(brandedGreeting, /do branky/);
    assert.match(modernStyles, /body\.usersite\.new-year-theme \.new-year-greeting-card\s*\{\s*display:\s*block/);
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
    const themeSettings = adminRoutes.match(/<!-- Sváteční vzhledy -->\s*<div class="setting-item theme-settings-item">([\s\S]*?)<!-- Vybraná sezóna -->/)?.[1];
    assert.ok(themeSettings, 'seasonal theme controls should share one settings card');
    assert.match(themeSettings, /action="\/admin\/settings\/seasonal-themes"/);
    assert.match(themeSettings, /name="themeId"/);
    assert.match(themeSettings, /name="scheduleEnabled"/);
    assert.match(themeSettings, /name="scheduleStart"/);
    assert.match(themeSettings, /name="scheduleEnd"/);
    assert.match(themeSettings, /name="transitionThemeId"/);
    assert.equal((themeSettings.match(/name="scheduleStart"/g) || []).length, 1);
    assert.equal((themeSettings.match(/name="scheduleEnd"/g) || []).length, 1);
    assert.doesNotMatch(styles, /\.settings-card \.theme-settings-item\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
    assert.match(userRoutes, /applySeasonalTheme\(html, settings\)/);
    assert.match(browserScript, /seasonalThemeSchedule/);
    assert.match(browserScript, /classList\.toggle/);
    assert.match(browserScript, /transitionClass/);
});