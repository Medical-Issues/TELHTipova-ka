const assert = require('node:assert/strict');
const test = require('node:test');

const { calculateTeamMatchStats, mergeCalculatedTeamStats } = require('../utils/teamMatchStats');

test('calculates REG, OT and SO wins and losses independently with league points', () => {
    const teams = [{ id: 1 }, { id: 2 }];
    const matches = [
        { homeTeamId: 1, awayTeamId: 2, season: 's', liga: 'l', result: { scoreHome: 3, scoreAway: 1, decidedIn: 'REG' } },
        { homeTeamId: 2, awayTeamId: 1, season: 's', liga: 'l', result: { scoreHome: 2, scoreAway: 1, decidedIn: 'OT' } },
        { homeTeamId: 1, awayTeamId: 2, season: 's', liga: 'l', result: {
            scoreHome: 2,
            scoreAway: 1,
            decidedIn: 'SO',
            shootoutScoreHome: 2,
            shootoutScoreAway: 1
        } },
        { homeTeamId: 1, awayTeamId: 2, season: 's', liga: 'l', isPlayoff: true, result: { scoreHome: 5, scoreAway: 0, decidedIn: 'REG' } }
    ];

    const stats = calculateTeamMatchStats(matches, teams, { season: 's', liga: 'l' });

    assert.deepEqual(stats['1'], {
        points: 6,
        matchesPlayed: 3,
        gf: 6,
        ga: 4,
        overallWins: 2,
        overallLosses: 1,
        regulationWins: 1,
        regulationLosses: 0,
        overtimeWins: 0,
        overtimeLosses: 1,
        shootoutWins: 1,
        shootoutLosses: 0,
        wins: 1,
        losses: 0,
        otWins: 0,
        otLosses: 1,
        soWins: 1,
        soLosses: 0,
        overtimeSplitUnavailable: false
    });
    assert.equal(stats['2'].points, 3);
    assert.equal(stats['2'].regulationLosses, 1);
    assert.equal(stats['2'].overtimeWins, 1);
    assert.equal(stats['2'].shootoutLosses, 1);
});

test('preserves manual season values when calculated match stats are refreshed', () => {
    const updated = mergeCalculatedTeamStats({
        points: 99,
        seeding: 4,
        penaltyMinutes: 12,
        tiebreaker: 2
    }, {
        points: 0,
        gf: 0,
        ga: 0,
        matchesPlayed: 0
    });

    assert.deepEqual(updated, {
        points: 0,
        seeding: 4,
        penaltyMinutes: 12,
        tiebreaker: 2,
        gf: 0,
        ga: 0,
        matchesPlayed: 0
    });
});

test('excludes explicitly marked and legacy friendly matches from league standings statistics', () => {
    const stats = calculateTeamMatchStats([
        { homeTeamId: 1, awayTeamId: 2, season: 's', liga: 'l', isFriendly: true, result: { scoreHome: 8, scoreAway: 0, decidedIn: 'REG' } },
        { homeTeamId: 1, awayTeamId: 2, season: 's', liga: 'Přátelský zápas', result: { scoreHome: 7, scoreAway: 1, decidedIn: 'REG' } },
        { homeTeamId: 1, awayTeamId: 2, season: 's', liga: 'l', result: { scoreHome: 2, scoreAway: 1, decidedIn: 'REG' } }
    ], [{ id: 1 }, { id: 2 }], { season: 's' });

    assert.equal(stats['1'].matchesPlayed, 1);
    assert.equal(stats['1'].points, 3);
    assert.equal(stats['1'].gf, 2);
    assert.equal(stats['1'].ga, 1);
});

test('returns null split counters and marks legacy OT/SO classification unavailable', () => {
    const stats = calculateTeamMatchStats([
        { homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 2, scoreAway: 1, ot: true } }
    ], [{ id: 1 }, { id: 2 }]);

    assert.equal(stats['1'].points, 2);
    assert.equal(stats['1'].regulationWins, 0);
    assert.equal(stats['1'].otWins, null);
    assert.equal(stats['1'].otLosses, null);
    assert.equal(stats['1'].soWins, null);
    assert.equal(stats['1'].soLosses, null);
    assert.equal(stats['1'].overtimeSplitUnavailable, true);
});

test('reads older top-level score and overtime fields', () => {
    const stats = calculateTeamMatchStats([
        { homeTeamId: 1, awayTeamId: 2, scoreHome: 2, scoreAway: 1, ot: true }
    ], [{ id: 1 }, { id: 2 }]);

    assert.equal(stats['1'].points, 2);
    assert.equal(stats['1'].overtimeSplitUnavailable, true);
    assert.equal(stats['1'].otWins, null);
});

test('does not assume regulation for old results without an overtime marker', () => {
    const stats = calculateTeamMatchStats([
        { homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 2, scoreAway: 1 } }
    ], [{ id: 1 }, { id: 2 }]);

    assert.equal(stats['1'].regulationWins, null);
    assert.equal(stats['1'].regulationLosses, null);
    assert.equal(stats['1'].overtimeWins, null);
    assert.equal(stats['1'].overtimeLosses, null);
    assert.equal(stats['1'].shootoutWins, null);
    assert.equal(stats['1'].shootoutLosses, null);
    assert.equal(stats['1'].overtimeSplitUnavailable, true);
});

test('marks incomplete results unavailable instead of treating absent scores as zero', () => {
    const stats = calculateTeamMatchStats([
        { homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 2, ot: false } }
    ], [{ id: 1 }, { id: 2 }]);

    assert.equal(stats['1'].points, 0);
    assert.equal(stats['1'].matchesPlayed, 0);
    assert.equal(stats['1'].regulationWins, null);
    assert.equal(stats['1'].overtimeSplitUnavailable, true);
});