const assert = require('node:assert/strict');
const test = require('node:test');
const { getUserTipForMatch } = require('../utils/matchTipLookup');
const { FRIENDLY_LEAGUE_NAME } = require('../utils/matchType');

test('finds an internal friendly match tip stored in the friendly category', () => {
    const tip = { matchId: '42', winner: 'home' };
    const user = { tips: { season: { [FRIENDLY_LEAGUE_NAME]: [tip] } } };
    const match = { id: 42, season: 'season', liga: 'TELH', isFriendly: true };

    assert.equal(getUserTipForMatch(user, match), tip);
});

test('finds legacy friendly tips stored under the match league', () => {
    const tip = { matchId: 42, winner: 'away' };
    const user = { tips: { season: { TELH: [tip] } } };
    const match = { id: 42, season: 'season', liga: 'TELH', isFriendly: true };

    assert.equal(getUserTipForMatch(user, match), tip);
});

test('keeps regular match tip lookup scoped to its league', () => {
    const tip = { matchId: 42, winner: 'home' };
    const user = { tips: { season: { MAXA: [{ matchId: 42 }] } } };

    assert.equal(getUserTipForMatch(user, { id: 42, season: 'season', liga: 'TELH' }), null);
    assert.equal(
        getUserTipForMatch({ tips: { season: { TELH: [tip] } } }, { id: 42, season: 'season', liga: 'TELH' }),
        tip
    );
    assert.equal(getUserTipForMatch(user, { id: 43, season: 'season', liga: 'TELH' }), null);
});