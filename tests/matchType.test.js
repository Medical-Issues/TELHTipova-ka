const assert = require('node:assert/strict');
const test = require('node:test');

process.env.MONGODB_URI ||= 'mongodb://127.0.0.1:27017/test';

const { FRIENDLY_LEAGUE_NAME, isFriendlyMatch, isVisibleFriendlyMatch, ensureFriendlyLeagueEnabled } = require('../utils/matchType');
const { getFriendlyMatchTipPoints, getFriendlyMatchTipScores, getFriendlyMatchTipLeaderboard } = require('../utils/friendlyMatchTips');
const { Users, Matches } = require('../utils/mongoDataAccess');
const { evaluateAndAssignPoints } = require('../utils/fileUtils');

test('identifies explicitly marked and legacy friendly matches without classifying normal league matches', () => {
    assert.equal(isFriendlyMatch({ isFriendly: true, liga: 'TELH' }), true);
    assert.equal(isFriendlyMatch({ liga: 'Přátelský zápas' }), true);
    assert.equal(isFriendlyMatch({ liga: 'TELH' }), false);
    assert.equal(isFriendlyMatch(null), false);
});

test('friendly history visibility requires both participating teams to be in the public team set', () => {
    const publicTeamIds = new Set(['10', '20']);

    assert.equal(isVisibleFriendlyMatch({ liga: 'Přátelský zápas', homeTeamId: 10, awayTeamId: 20 }, publicTeamIds), true);
    assert.equal(isVisibleFriendlyMatch({ isFriendly: true, liga: 'TELH', homeTeamId: '10', awayTeamId: '30' }, publicTeamIds), false);
    assert.equal(isVisibleFriendlyMatch({ liga: 'TELH', homeTeamId: 10, awayTeamId: 20 }, publicTeamIds), false);
    assert.equal(isVisibleFriendlyMatch({ liga: 'Přátelský zápas', homeTeamId: 10 }, publicTeamIds), false);
    assert.equal(isVisibleFriendlyMatch({ liga: 'Přátelský zápas', homeTeamId: 10, awayTeamId: 20 }, []), false);
});

test('friendly league remains enabled when admin league settings are saved', () => {
    assert.deepEqual(ensureFriendlyLeagueEnabled(['TELH', FRIENDLY_LEAGUE_NAME]), ['TELH', FRIENDLY_LEAGUE_NAME]);
    assert.deepEqual(ensureFriendlyLeagueEnabled(['TELH']), ['TELH', FRIENDLY_LEAGUE_NAME]);
});

test('friendly match history points show only the earned point total for a completed tip', () => {
    const match = { result: { winner: 'home' } };

    assert.equal(getFriendlyMatchTipPoints(match, { winner: 'home' }), 1);
    assert.equal(getFriendlyMatchTipPoints(match, { winner: 'away' }), 0);
    assert.equal(getFriendlyMatchTipPoints(match, null), null);
    assert.equal(getFriendlyMatchTipPoints({ result: {} }, { winner: 'home' }), null);
});

test('friendly match point summaries include tipsters without exposing their picked side', () => {
    const match = { id: 12, result: { winner: 'home' } };
    const users = [
        { username: 'Alice', tips: { season: { friendly: [{ matchId: '12', winner: 'home' }] } } },
        { username: 'Bob', tips: { season: { friendly: [{ matchId: 12, winner: 'away' }] } } },
        { username: 'Carol', tips: { season: { friendly: [{ matchId: 13, winner: 'home' }] } } }
    ];

    assert.deepEqual(getFriendlyMatchTipScores(match, users, 'season', 'friendly'), [
        { username: 'Alice', points: 1 },
        { username: 'Bob', points: 0 }
    ]);
});

test('friendly tip evaluation handles swapped sides and aggregates evaluated points for the left panel', () => {
    const matches = [
        { id: 12, season: 'season', liga: 'friendly', isFriendly: true, result: { winner: 'home', sideSwap: true } },
        { id: 13, season: 'season', liga: 'friendly', isFriendly: true, result: { winner: 'away' } },
        { id: 14, season: 'season', liga: 'friendly', isFriendly: true },
        { id: 16, season: 'season', liga: 'friendly', isFriendly: true, result: { winner: 'away' } },
        { id: 15, season: 'season', liga: 'TELH', result: { winner: 'home' } }
    ];
    const users = [
        { username: 'Alice', tips: { season: { friendly: [
            { matchId: '12', winner: 'away' },
            { matchId: 13, winner: 'home' },
            { matchId: 14, winner: 'home' },
            { matchId: 16, winner: 'home' }
        ] } } },
        { username: 'Bob', tips: { season: { friendly: [
            { matchId: 12, winner: 'home' },
            { matchId: 13, winner: 'away' },
            { matchId: 16, winner: 'away' }
        ] } } }
    ];

    assert.equal(getFriendlyMatchTipPoints(matches[0], { winner: 'away' }), 1);
    assert.deepEqual(getFriendlyMatchTipLeaderboard(matches, users, 'season', 'friendly'), [
        { username: 'Bob', points: 2, evaluated: 3 },
        { username: 'Alice', points: 1, evaluated: 3 }
    ]);
});

test('friendly matches inside a league are scored only in the friendly league', async () => {
    const user = {
        username: 'Alice',
        tips: { season: { TELH: [
            { matchId: 12, winner: 'home' },
            { matchId: 13, winner: 'home' }
        ] } }
    };
    const originalMatchesFindAll = Matches.findAll;
    const originalUsersFindAll = Users.findAll;
    const originalUsersUpdateAll = Users.updateAll;
    const savedStats = [];

    Matches.findAll = async () => [
        { id: 12, season: 'season', liga: 'TELH', isFriendly: true, result: { winner: 'home' } },
        { id: 13, season: 'season', liga: 'TELH', result: { winner: 'home' } }
    ];
    Users.findAll = async () => [user];
    Users.updateAll = async users => savedStats.push(structuredClone(users[0].stats));

    try {
        await evaluateAndAssignPoints('TELH', 'season');

        assert.equal(savedStats[0].season.TELH.correct, 1);
        assert.equal(savedStats[0].season.TELH.totalRegular, 1);
        assert.equal(savedStats[1].season[FRIENDLY_LEAGUE_NAME].correct, 1);
        assert.equal(savedStats[1].season[FRIENDLY_LEAGUE_NAME].totalRegular, 1);
        assert.deepEqual(getFriendlyMatchTipLeaderboard(
            [{ id: 12, season: 'season', liga: 'TELH', isFriendly: true, result: { winner: 'home' } }],
            [user],
            'season',
            FRIENDLY_LEAGUE_NAME
        ), [{ username: 'Alice', points: 1, evaluated: 1 }]);
    } finally {
        Matches.findAll = originalMatchesFindAll;
        Users.findAll = originalUsersFindAll;
        Users.updateAll = originalUsersUpdateAll;
    }
});

test('friendly result recalculation matches string tip IDs and persists the earned point', async () => {
    const user = {
        username: 'Alice',
        tips: { season: { [FRIENDLY_LEAGUE_NAME]: [{ matchId: '12', winner: 'away' }] } }
    };
    const originalMatchesFindAll = Matches.findAll;
    const originalUsersFindAll = Users.findAll;
    const originalUsersUpdateAll = Users.updateAll;
    let updatedUsers;

    Matches.findAll = async () => [{
        id: 12,
        season: 'season',
        liga: FRIENDLY_LEAGUE_NAME,
        isFriendly: true,
        result: { winner: 'home', sideSwap: true }
    }];
    Users.findAll = async () => [user];
    Users.updateAll = async users => { updatedUsers = users; };

    try {
        await evaluateAndAssignPoints(FRIENDLY_LEAGUE_NAME, 'season');
        assert.equal(updatedUsers[0].stats.season[FRIENDLY_LEAGUE_NAME].correct, 1);
        assert.equal(updatedUsers[0].stats.season[FRIENDLY_LEAGUE_NAME].totalRegular, 1);
        assert.equal(updatedUsers[0].stats.season[FRIENDLY_LEAGUE_NAME].correctRegular, 1);
    } finally {
        Matches.findAll = originalMatchesFindAll;
        Users.findAll = originalUsersFindAll;
        Users.updateAll = originalUsersUpdateAll;
    }
});