const test = require('node:test');
const assert = require('node:assert/strict');
const {
    DEFAULT_LEAGUE_COLORS,
    normalizeLeagueColors,
    validateLeagueColors,
    getLeagueBrandingKey,
    findLeagueBranding,
    getLeagueBrandingVariables,
    getLeagueLogoFilename,
    getLeagueBrandingImageFilename,
    getConfiguredLeagueNames,
    getConfiguredSeasonNames,
    getConfiguredLeagueNamesForSeason
} = require('../utils/leagueBranding');

test('normalizes valid league colors and fills missing values with defaults', () => {
    assert.deepEqual(normalizeLeagueColors({ primaryColor: '#12ABef' }), {
        ...DEFAULT_LEAGUE_COLORS,
        primaryColor: '#12abef'
    });
    assert.deepEqual(normalizeLeagueColors(null), DEFAULT_LEAGUE_COLORS);
});

test('rejects invalid league color values', () => {
    assert.equal(validateLeagueColors({
        primaryColor: 'red',
        secondaryColor: '#123456',
        accentColor: '#abcdef'
    }), null);
});

test('accepts only generated league logo filenames', () => {
    assert.equal(getLeagueLogoFilename('league-0123456789abcdef01234567.png'), 'league-0123456789abcdef01234567.png');
    assert.equal(getLeagueLogoFilename('../logo.png'), '');
});

test('accepts safe gallery image filenames for league branding', () => {
    assert.equal(getLeagueBrandingImageFilename('team-logo.webp'), 'team-logo.webp');
    assert.equal(getLeagueBrandingImageFilename('logo týmu.png'), 'logo týmu.png');
    assert.equal(getLeagueBrandingImageFilename('league-0123456789abcdef01234567.png'), 'league-0123456789abcdef01234567.png');
    assert.equal(getLeagueBrandingImageFilename('../logo.png'), '');
    assert.equal(getLeagueBrandingImageFilename('folder/logo.png'), '');
    assert.equal(getLeagueBrandingImageFilename('.hidden.png'), '');
});

test('stores and selects league branding per season while retaining legacy defaults', () => {
    const records = [
        { league: 'TELH', primaryColor: '#111111' },
        { league: 'TELH', season: '2025/2026', primaryColor: '#222222' }
    ];
    assert.equal(getLeagueBrandingKey('2025/2026', 'TELH'), '["2025/2026","TELH"]');
    assert.equal(findLeagueBranding(records, 'TELH', '2025/2026').primaryColor, '#222222');
    assert.equal(findLeagueBranding(records, 'TELH', '2026/2027').primaryColor, '#111111');
    const variables = getLeagueBrandingVariables({ primaryColor: '#123456' });
    assert.equal(variables['--league-primary'], '#123456');
    assert.equal(variables['--primary'], undefined);
    assert.equal(variables['--primary-subtle'], 'rgba(18, 52, 86, 0.12)');
});

test('collects defined league names across seasons', () => {
    assert.deepEqual(getConfiguredLeagueNames({
        '2025/2026': { leagues: [{ name: 'TELH' }, { name: 'MS' }] },
        '2026/2027': { leagues: [{ name: 'TELH' }, { name: '' }] }
    }), ['TELH', 'MS']);
});

test('collects selectable seasons and leagues only from the chosen season', () => {
    const leagues = {
        '2025/2026': { leagues: [{ name: 'TELH' }, { name: 'MS' }] },
        '2026/2027': { leagues: [{ name: 'TELH' }] }
    };
    const teams = [
        { season: '2025/2026', liga: 'TELH' },
        { season: '2026/2027', liga: 'MAXA' }
    ];
    const brandings = [{ season: '2025/2026', league: 'MSJ' }];
    assert.deepEqual(getConfiguredSeasonNames(leagues, teams, brandings).sort(), ['2025/2026', '2026/2027']);
    assert.deepEqual(getConfiguredLeagueNamesForSeason(leagues, '2025/2026', teams, brandings), ['TELH', 'MS', 'MSJ']);
});