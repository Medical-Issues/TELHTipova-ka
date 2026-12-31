const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
    formatPragueDateTimeLocal,
    parsePragueDateTimeLocal
} = require('../utils/newYearTheme');
const { applySeasonalTheme, getActiveSeasonalTheme } = require('../utils/seasonalThemes');

const styles = fs.readFileSync(path.join(__dirname, '../public/css/modern-design.css'), 'utf8');
const userRoutes = fs.readFileSync(path.join(__dirname, '../routes/user.js'), 'utf8');
const adminRoutes = fs.readFileSync(path.join(__dirname, '../routes/admin.js'), 'utf8');
const browserScript = fs.readFileSync(path.join(__dirname, '../public/js/seasonal-themes.js'), 'utf8');
const effectsScript = fs.readFileSync(path.join(__dirname, '../public/js/new-year-effects.js'), 'utf8');

test('new year theme activates on its configured schedule and ends at the exact boundary', () => {
    const settings = { seasonalThemes: { manualThemeId: '', schedules: {
        'new-year': {
            start: new Date('2026-12-31T23:00:00.000Z'),
            end: new Date('2027-01-01T01:00:00.000Z')
        }
    } } };

    assert.equal(getActiveSeasonalTheme(settings, new Date('2027-01-01T00:00:00.000Z')).id, 'new-year');
    assert.equal(getActiveSeasonalTheme(settings, new Date('2027-01-01T01:00:00.000Z')), null);
});

test('new year schedule input converts Prague midnight to the correct UTC instant', () => {
    const start = parsePragueDateTimeLocal('2027-01-01T00:00');
    assert.equal(start.toISOString(), '2026-12-31T23:00:00.000Z');
    assert.equal(formatPragueDateTimeLocal(start), '2027-01-01T00:00');
});

test('invalid and nonexistent Prague local times are rejected', () => {
    assert.throws(() => parsePragueDateTimeLocal('2027-02-30T12:00'));
    assert.throws(() => parsePragueDateTimeLocal('2027-03-28T02:30'));
    assert.throws(() => parsePragueDateTimeLocal('not-a-date'));
});

test('new year theme is applied only to user pages and uses a reduced-motion-safe festive style', () => {
    const userPage = '<body class="usersite" data-league-branding="true"><header></header></body>';
    const adminPage = '<body class="admin-management-page"><header></header></body>';

    assert.equal(
        applySeasonalTheme(userPage, { seasonalThemes: { manualThemeId: 'new-year', schedules: {} } }),
        '<body class="usersite new-year-theme" data-league-branding="true"><header></header><aside class="new-year-greeting-card" aria-label="Novoroční přání"><img class="new-year-greeting-logo" src="/images/logo.png" alt=""><img class="new-year-greeting-image" src="/images/new-year-greeting-branded.svg" alt="TELH Tipovačka přeje šťastný nový rok 2027. Ať vám to padá do branky a tipy vycházejí."></aside><script src="/js/new-year-effects.js" defer></script></body>'
    );
    assert.equal(applySeasonalTheme(adminPage, { seasonalThemes: { manualThemeId: 'new-year', schedules: {} } }), adminPage);
    assert.match(styles, /body\.usersite\.new-year-theme\s*\{/);
    assert.match(styles, /new-year-effects-canvas[\s\S]*pointer-events:\s*none/);
    assert.match(styles, /prefers-reduced-motion:\s*reduce[\s\S]*new-year-theme/);
    assert.match(effectsScript, /prefers-reduced-motion:\s*reduce/);
    assert.match(effectsScript, /maximumParticles\s*=\s*150/);
    assert.match(effectsScript, /maximumCometParticles\s*=\s*44/);
    assert.match(effectsScript, /pointermove/);
});

test('scheduled theme is embedded for already-open pages and the admin can configure it', () => {
    const scheduledPage = applySeasonalTheme('<body class="usersite"></body>', {
        seasonalThemes: {
            manualThemeId: 'christmas',
            schedules: {
                'new-year': {
                    start: new Date('2026-12-31T23:00:00.000Z'),
                    end: new Date('2027-01-01T01:00:00.000Z')
                }
            }
        }
    }, new Date('2027-01-01T00:00:00.000Z'));

    assert.match(scheduledPage, /class="usersite new-year-theme"/);
    assert.match(scheduledPage, /data-seasonal-theme-schedule=/);
    assert.match(scheduledPage, /<script src="\/js\/seasonal-themes\.js" defer><\/script>/);
    assert.match(scheduledPage, /<script src="\/js\/new-year-effects\.js" defer><\/script>/);
    assert.match(browserScript, /setTimeout\(updateTheme/);
    assert.match(browserScript, /classList\.toggle/);
    assert.match(userRoutes, /applySeasonalTheme\(html, settings\)/);
    const themeSettings = adminRoutes.match(/<!-- Sváteční vzhledy -->\s*<div class="setting-item theme-settings-item">([\s\S]*?)<!-- Vybraná sezóna -->/)?.[1];
    assert.ok(themeSettings, 'seasonal theme controls should share one settings card');
    assert.match(themeSettings, /<span>Vzhled<\/span>[\s\S]*Použít časovač[\s\S]*scheduleStart[\s\S]*scheduleEnd/);
    assert.equal((themeSettings.match(/name="scheduleStart"/g) || []).length, 1);
    assert.equal((themeSettings.match(/name="scheduleEnd"/g) || []).length, 1);
    assert.equal((themeSettings.match(/class="setting-item/g) || []).length, 0);
    assert.match(adminRoutes, /action="\/admin\/settings\/seasonal-themes"/);
    assert.match(adminRoutes, /router\.post\('\/settings\/seasonal-themes'/);
});