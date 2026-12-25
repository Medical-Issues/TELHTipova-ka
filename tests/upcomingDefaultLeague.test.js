const assert = require('node:assert/strict');
const test = require('node:test');
const { FRIENDLY_LEAGUE_NAME } = require('../utils/matchType');
const {
    DEFAULT_MATCH_WINDOW_MS,
    getAutomaticDefaultLeague,
    parseMatchDateTime,
    resolveDefaultLeague
} = require('../utils/upcomingDefaultLeague');

const season = '2026/27';
const now = Date.UTC(2026, 11, 26, 17, 30);

function match(liga, datetime, extra = {}) {
    return {
        liga,
        season,
        datetime,
        homeTeamId: 1,
        awayTeamId: 2,
        ...extra
    };
}

test('selects the league of the nearest future match using Prague local match times', () => {
    const matches = [
        match('MAXA', '2026-12-27T18:00'),
        match('TELH', '2026-12-26T19:00')
    ];

    assert.equal(getAutomaticDefaultLeague(matches, ['TELH', 'MAXA'], { season, now }), 'TELH');
    assert.equal(parseMatchDateTime('2026-12-26T19:00'), Date.UTC(2026, 11, 26, 18, 0));
});

test('chooses the league with the most matches in the two-hour block around the next kickoff', () => {
    const matches = [
        match('TELH', '2026-12-26T19:00'),
        match('MAXA', '2026-12-26T19:30'),
        match('MAXA', '2026-12-26T20:45'),
        match('MAXA', '2026-12-26T21:01')
    ];

    assert.equal(getAutomaticDefaultLeague(matches, ['TELH', 'MAXA'], { season, now }), 'MAXA');
    assert.equal(DEFAULT_MATCH_WINDOW_MS, 2 * 60 * 60 * 1000);
});

test('ignores completed, postponed, past, friendly, other-season, and non-public matches', () => {
    const matches = [
        match('TELH', '2026-12-26T19:00', { postponed: true }),
        match('TELH', '2026-12-26T19:10', { result: { winner: 'home' } }),
        match('TELH', '2026-12-26T18:00'),
        match(FRIENDLY_LEAGUE_NAME, '2026-12-26T19:20'),
        match('MAXA', '2026-12-26T19:30', { season: '2025/26' }),
        match('Other', '2026-12-26T19:40')
    ];

    assert.equal(getAutomaticDefaultLeague(matches, [FRIENDLY_LEAGUE_NAME, 'TELH', 'MAXA'], { season, now }), null);
});

test('breaks equal block counts by nearest kickoff, then by configured league order', () => {
    const matches = [
        match('MAXA', '2026-12-26T19:30'),
        match('TELH', '2026-12-26T19:00')
    ];
    assert.equal(getAutomaticDefaultLeague(matches, ['MAXA', 'TELH'], { season, now }), 'TELH');

    matches[0].datetime = '2026-12-26T19:00';
    assert.equal(getAutomaticDefaultLeague(matches, ['MAXA', 'TELH'], { season, now }), 'MAXA');
});

test('preserves a valid manual league and falls back to the first public competition when no match is upcoming', () => {
    const leagues = [FRIENDLY_LEAGUE_NAME, 'TELH', 'MAXA'];

    assert.equal(resolveDefaultLeague('MAXA', leagues, [], { season, now }), 'MAXA');
    assert.equal(resolveDefaultLeague('', leagues, [], { season, now }), 'TELH');
    assert.equal(resolveDefaultLeague('', [FRIENDLY_LEAGUE_NAME], [], { season, now }), FRIENDLY_LEAGUE_NAME);
});

test('parses explicit offsets and rejects invalid timestamps', () => {
    assert.equal(parseMatchDateTime('2026-12-26T19:00:00+01:00'), Date.UTC(2026, 11, 26, 18, 0));
    assert.equal(parseMatchDateTime('not-a-date'), null);
    assert.equal(parseMatchDateTime('2026-02-31T19:00'), null);
});