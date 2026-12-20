const test = require('node:test');
const assert = require('node:assert/strict');
const { buildStatisticsBoard } = require('../utils/statisticsBoard');
const { FRIENDLY_LEAGUE_NAME } = require('../utils/matchType');

function build(decision) {
    const result = {
        scoreHome: 3,
        scoreAway: 2,
        winner: 'home',
        ...decision
    };
    return buildStatisticsBoard({
        users: [{
            username: 'Tester',
            tips: { '2025/26': { TELH: [{ matchId: 12, winner: 'home' }] } }
        }],
        matches: [{
            id: 12,
            season: '2025/26',
            liga: 'TELH',
            homeTeamId: 1,
            awayTeamId: 2,
            result
        }],
        teams: [
            { id: 1, season: '2025/26', liga: 'TELH', name: 'Domácí' },
            { id: 2, season: '2025/26', liga: 'TELH', name: 'Hosté' }
        ],
        tableTips: {},
        viewer: 'Tester',
        preferredSeason: '2025/26'
    });
}

test('statistics board passes an explicit shootout decision through to match rows', () => {
    const payload = build({ decidedIn: 'SO', shootoutScoreHome: 2, shootoutScoreAway: 1, ot: true });

    assert.equal(payload.tips[0].decidedIn, 'SO');
    assert.equal(payload.tips[0].overtimeSplitUnavailable, false);
});

test('statistics board does not guess whether legacy overtime results were OT or SO', () => {
    const payload = build({ ot: true });

    assert.equal(payload.tips[0].decidedIn, null);
    assert.equal(payload.tips[0].overtimeSplitUnavailable, true);
});

test('statistics board classifies a legacy non-overtime result as regulation', () => {
    const payload = build({ ot: false });

    assert.equal(payload.tips[0].decidedIn, 'REG');
    assert.equal(payload.tips[0].overtimeSplitUnavailable, false);
});

test('statistics board includes friendly-match tips as a separate league', () => {
    const payload = buildStatisticsBoard({
        users: [{
            username: 'Tester',
            tips: {
                '2025/26': {
                    [FRIENDLY_LEAGUE_NAME]: [{ matchId: 13, winner: 'away' }]
                }
            }
        }],
        matches: [{
            id: 13,
            season: '2025/26',
            liga: FRIENDLY_LEAGUE_NAME,
            isFriendly: true,
            homeTeamId: 1,
            awayTeamId: 2,
            result: { scoreHome: 1, scoreAway: 2, winner: 'away' }
        }],
        teams: [],
        tableTips: {},
        viewer: 'Tester',
        preferredSeason: '2025/26'
    });

    assert.equal(payload.tips.length, 1);
    assert.equal(payload.tips[0].league, FRIENDLY_LEAGUE_NAME);
    assert.equal(payload.tips[0].points, 1);
});