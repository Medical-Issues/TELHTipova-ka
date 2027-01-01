const assert = require('node:assert/strict');
const test = require('node:test');

const {
    countCompletedRegularSeasonMatches,
    getRegularSeasonFinishMode,
    isRegularSeasonFinished
} = require('../utils/regularSeasonCompletion');

const regularMatch = (id, result = { scoreHome: 2, scoreAway: 1 }) => ({
    id,
    season: '2026/27',
    liga: 'Liga',
    homeTeamId: 1,
    awayTeamId: 2,
    result
});

test('counts only unique, completed regular-season matches in the selected league and season', () => {
    const matches = [
        regularMatch(1),
        regularMatch(2, { scoreHome: '0', scoreAway: '0' }),
        regularMatch(3, { scoreHome: 1 }),
        { ...regularMatch(4), isPlayoff: true },
        { ...regularMatch(5), isFriendly: true },
        { ...regularMatch(6), isBaraz: true },
        { ...regularMatch(7), postponed: true },
        { ...regularMatch(8), season: '2025/26' },
        { ...regularMatch(9), liga: 'Jiná liga' },
        regularMatch(1)
    ];

    assert.equal(countCompletedRegularSeasonMatches(matches, { season: '2026/27', liga: 'Liga' }), 2);
});

test('automatic completion activates only after the configured match total is reached', () => {
    const matches = [regularMatch(1), regularMatch(2)];

    assert.equal(isRegularSeasonFinished({ regularSeasonFinishMode: 'auto' }, matches, {
        season: '2026/27', liga: 'Liga', maxMatches: 3
    }), false);
    assert.equal(isRegularSeasonFinished({ regularSeasonFinishMode: 'auto' }, matches, {
        season: '2026/27', liga: 'Liga', maxMatches: 2
    }), true);
    assert.equal(isRegularSeasonFinished({ regularSeasonFinishMode: 'auto' }, matches, {
        season: '2026/27', liga: 'Liga', maxMatches: 0
    }), false);
});

test('manual finish modes override automatic completion and legacy finished values stay honored', () => {
    const matches = [regularMatch(1), regularMatch(2)];
    const options = { season: '2026/27', liga: 'Liga', maxMatches: 2 };

    assert.equal(isRegularSeasonFinished({ regularSeasonFinishMode: 'inProgress' }, matches, options), false);
    assert.equal(isRegularSeasonFinished({ regularSeasonFinishMode: 'finished' }, [], options), true);
    assert.equal(isRegularSeasonFinished({ regularSeasonFinishMode: 'auto', regularSeasonFinished: true }, [], options), false);
    assert.equal(isRegularSeasonFinished({ regularSeasonFinished: true }, [], options), true);
    assert.equal(getRegularSeasonFinishMode({ regularSeasonFinished: false }), 'inProgress');
    assert.equal(getRegularSeasonFinishMode({ regularSeasonFinished: true }), 'finished');
});