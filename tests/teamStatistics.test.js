const assert = require('node:assert/strict');
const test = require('node:test');

const {
    buildTeamStatisticsOverview,
    buildTeamStatisticsDetail
} = require('../utils/teamStatistics');

const teams = [
    { id: 1, name: 'HC Alfa', liga: 'Liga', season: '2026/27', active: true, group: 1 },
    { id: 2, name: 'HC Beta', liga: 'Liga', season: '2026/27', active: true, group: 1 },
    { id: 3, name: 'HC Gama', liga: 'Liga', season: '2026/27', active: true, group: 1 }
];

test('builds scoped regular-season summaries with correct home/away and win rate', () => {
    const matches = [
        { id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, datetime: '2026-10-01', result: { scoreHome: 3, scoreAway: 1, decidedIn: 'REG' } },
        { id: 2, season: '2026/27', liga: 'Liga', homeTeamId: 2, awayTeamId: 1, datetime: '2026-10-02', result: { scoreHome: 2, scoreAway: 1, decidedIn: 'OT' } },
        { id: 3, season: '2026/27', liga: 'Jiná', homeTeamId: 1, awayTeamId: 3, result: { scoreHome: 9, scoreAway: 0, decidedIn: 'REG' } }
    ];

    const all = buildTeamStatisticsOverview(matches, teams, { season: '2026/27', liga: 'Liga' });
    const home = buildTeamStatisticsOverview(matches, teams, { season: '2026/27', liga: 'Liga', scope: 'home' });
    const away = buildTeamStatisticsOverview(matches, teams, { season: '2026/27', liga: 'Liga', scope: 'away' });

    assert.equal(all.find(team => team.id === 1).matchesPlayed, 2);
    assert.equal(all.find(team => team.id === 1).points, 4);
    assert.equal(all.find(team => team.id === 1).winRate, 50);
    assert.equal(home.find(team => team.id === 1).matchesPlayed, 1);
    assert.equal(home.find(team => team.id === 1).gf, 3);
    assert.equal(away.find(team => team.id === 1).matchesPlayed, 1);
    assert.equal(away.find(team => team.id === 1).wins, 0);
});

test('includes manual team bonuses in overall summaries but not in home or away summaries', () => {
    const matches = [
        { id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 2, scoreAway: 1, decidedIn: 'REG' } }
    ];
    const bonusesByTeam = { '1': { points: 2, games: 1, gf: 3, ga: 1 } };
    const all = buildTeamStatisticsOverview(matches, teams, {
        season: '2026/27', liga: 'Liga', bonusesByTeam
    });
    const home = buildTeamStatisticsOverview(matches, teams, {
        season: '2026/27', liga: 'Liga', scope: 'home', bonusesByTeam
    });
    const away = buildTeamStatisticsOverview(matches, teams, {
        season: '2026/27', liga: 'Liga', scope: 'away', bonusesByTeam
    });

    assert.deepEqual(
        (({ points, matchesPlayed, gf, ga, goalDiff, winRate }) => ({ points, matchesPlayed, gf, ga, goalDiff, winRate }))(all.find(team => team.id === 1)),
        { points: 5, matchesPlayed: 2, gf: 5, ga: 2, goalDiff: 3, winRate: null }
    );
    assert.equal(home.find(team => team.id === 1).points, 3);
    assert.equal(away.find(team => team.id === 1).points, 0);
});

test('calculates goals per game and combined non-regulation records for detail scopes', () => {
    const matches = [
        { id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 3, scoreAway: 1, decidedIn: 'REG' } },
        { id: 2, season: '2026/27', liga: 'Liga', homeTeamId: 2, awayTeamId: 1, result: { scoreHome: 3, scoreAway: 2, decidedIn: 'OT' } },
        { id: 3, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 3, result: { scoreHome: 2, scoreAway: 3, decidedIn: 'SO', shootoutScoreHome: 1, shootoutScoreAway: 2 } }
    ];

    const detail = buildTeamStatisticsDetail(matches, teams, 1, { season: '2026/27', liga: 'Liga' });

    assert.equal(detail.overview.gfPerGame, 2.33);
    assert.equal(detail.overview.gaPerGame, 2.33);
    assert.equal(detail.overview.nonRegulationWins, 0);
    assert.equal(detail.overview.nonRegulationLosses, 2);
    assert.equal(detail.overview.nonRegulationMatches, 2);
    assert.equal(detail.homeAway.away.nonRegulationLosses, 1);
    assert.equal(detail.phaseBreakdown.regular.nonRegulationLosses, 2);
    assert.equal(detail.headToHead.find(opponent => opponent.teamId === 2).nonRegulationMatches, 1);
    assert.equal(detail.headToHead.find(opponent => opponent.teamId === 3).nonRegulationMatches, 1);
});

test('calculates season streaks, match profile, and home-away deltas', () => {
    const matches = [
        { id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, datetime: '2026-10-01', result: { scoreHome: 4, scoreAway: 3, decidedIn: 'REG' } },
        { id: 2, season: '2026/27', liga: 'Liga', homeTeamId: 3, awayTeamId: 1, datetime: '2026-10-02', result: { scoreHome: 0, scoreAway: 4, decidedIn: 'REG' } },
        { id: 3, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 3, datetime: '2026-10-03', result: { scoreHome: 0, scoreAway: 3, decidedIn: 'REG' } },
        { id: 4, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, datetime: '2026-10-04', result: { scoreHome: 5, scoreAway: 1, decidedIn: 'REG' } },
        { id: 5, season: '2026/27', liga: 'Liga', homeTeamId: 2, awayTeamId: 1, datetime: '2026-10-05', result: { scoreHome: 4, scoreAway: 2, decidedIn: 'REG' } },
        { id: 6, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 3, datetime: '2026-10-06', result: { scoreHome: 2, scoreAway: 5, decidedIn: 'REG' } },
        { id: 7, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, datetime: '2026-10-07', result: { scoreHome: 6, scoreAway: 0, decidedIn: 'REG' } },
        { id: 8, season: '2025/26', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, datetime: '2025-10-01', result: { scoreHome: 99, scoreAway: 0, decidedIn: 'REG' } }
    ];

    const detail = buildTeamStatisticsDetail(matches, teams, 1, { season: '2026/27', liga: 'Liga' });

    assert.equal(detail.bestWinStreak, 2);
    assert.equal(detail.longestLosingStreak, 2);
    assert.deepEqual(detail.matchProfile.tight, { matches: 1, wins: 1, losses: 0, draws: 0 });
    assert.deepEqual(detail.matchProfile.decisive, { matches: 5, wins: 3, losses: 2, draws: 0 });
    assert.equal(detail.matchProfile.shutouts, 2);
    assert.equal(detail.matchProfile.scoreless, 1);
    assert.deepEqual(detail.matchProfile.biggestWin, {
        opponentId: 2,
        opponent: 'HC Beta',
        score: '6:0',
        goalDiff: 6,
        date: '2026-10-07'
    });
    assert.deepEqual(detail.matchProfile.biggestLoss, {
        opponentId: 3,
        opponent: 'HC Gama',
        score: '2:5',
        goalDiff: 3,
        date: '2026-10-06'
    });
    assert.deepEqual(detail.homeAwayDelta, {
        pointsPerGame: 0.3,
        gfPerGame: 0.4,
        gaPerGame: 0.4
    });
});

test('returns null for unavailable seasonal streaks, profile, and home-away deltas', () => {
    const detail = buildTeamStatisticsDetail([], teams, 1, { season: '2026/27', liga: 'Liga' });

    assert.equal(detail.bestWinStreak, null);
    assert.equal(detail.longestLosingStreak, null);
    assert.equal(detail.matchProfile, null);
    assert.deepEqual(detail.homeAwayDelta, {
        pointsPerGame: null,
        gfPerGame: null,
        gaPerGame: null
    });
});

test('hides home-away deltas until both venues have played matches', () => {
    const detail = buildTeamStatisticsDetail([
        { id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 2, scoreAway: 1, decidedIn: 'REG' } }
    ], teams, 1, { season: '2026/27', liga: 'Liga' });

    assert.deepEqual(detail.homeAwayDelta, {
        pointsPerGame: null,
        gfPerGame: null,
        gaPerGame: null
    });
});

test('aggregates anonymous tip accuracy and wins against the community majority for the selected team', () => {
    const matches = [
        { id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 3, scoreAway: 1, winner: 'home' } },
        { id: 2, season: '2026/27', liga: 'Liga', homeTeamId: 3, awayTeamId: 1, result: { scoreHome: 0, scoreAway: 2, winner: 'away' } },
        { id: 3, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 3 },
        { id: 4, season: '2025/26', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 0, scoreAway: 10, winner: 'away' } },
        { id: 5, season: '2026/27', liga: 'Jiná', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 0, scoreAway: 10, winner: 'away' } }
    ];
    const users = [
        { username: 'První', tips: { '2026/27': { Liga: [
            { matchId: 1, winner: 'away' },
            { matchId: 2, winner: 'home' },
            { matchId: 3, winner: 'home' },
            { matchId: 4, winner: 'home' }
        ] } } },
        { username: 'Druhý', tips: { '2026/27': { Liga: [
            { matchId: 1, winner: 'away' },
            { matchId: 2, winner: 'away' },
            { matchId: 3, winner: 'away' }
        ] } } },
        { username: 'Admin', tips: { '2026/27': { Liga: [{ matchId: 1, winner: 'away' }] } } }
    ];

    const detail = buildTeamStatisticsDetail(matches, teams, 1, {
        season: '2026/27',
        liga: 'Liga',
        users
    });

    assert.deepEqual(detail.tipperStats, {
        accuracy: { correct: 1, total: 4, percentage: 25 },
        majorityOpposed: { wins: 1, matches: 1 }
    });
    assert.equal(JSON.stringify(detail.tipperStats).includes('První'), false);
});

test('does not count tied community votes or incomplete results as majority victories', () => {
    const detail = buildTeamStatisticsDetail([
        { id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 2, scoreAway: 1, winner: 'home' } },
        { id: 2, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2 }
    ], teams, 1, {
        season: '2026/27',
        liga: 'Liga',
        users: [
            { username: 'První', tips: { '2026/27': { Liga: [{ matchId: 1, winner: 'away' }, { matchId: 2, winner: 'away' }] } } },
            { username: 'Druhý', tips: { '2026/27': { Liga: [{ matchId: 1, winner: 'home' }, { matchId: 2, winner: 'home' }] } } }
        ]
    });

    assert.deepEqual(detail.tipperStats, {
        accuracy: { correct: 1, total: 2, percentage: 50 },
        majorityOpposed: { wins: 0, matches: 0 }
    });
});

test('returns a null accuracy percentage when no completed team match has tip data', () => {
    const detail = buildTeamStatisticsDetail([], teams, 1, { season: '2026/27', liga: 'Liga' });

    assert.deepEqual(detail.tipperStats, {
        accuracy: { correct: 0, total: 0, percentage: null },
        majorityOpposed: { wins: 0, matches: 0 }
    });
});

test('keeps form, current streak, and recent match decisions aligned', () => {
    const matches = [
        { id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, datetime: '2026-10-01', result: { scoreHome: 3, scoreAway: 1, decidedIn: 'REG' } },
        { id: 2, season: '2026/27', liga: 'Liga', homeTeamId: 2, awayTeamId: 1, datetime: '2026-10-02', result: { scoreHome: 3, scoreAway: 2, decidedIn: 'OT' } },
        { id: 3, season: '2026/27', liga: 'Liga', homeTeamId: 3, awayTeamId: 1, datetime: '2026-10-03', result: { scoreHome: 3, scoreAway: 2, decidedIn: 'SO', shootoutScoreHome: 2, shootoutScoreAway: 1 } }
    ];

    const detail = buildTeamStatisticsDetail(matches, teams, 1, { season: '2026/27', liga: 'Liga' });

    assert.deepEqual(detail.recentMatches.slice(0, 5).map(match => match.outcome), detail.recentForm.slice(0, 5).map(match => match.outcome));
    assert.equal(detail.currentStreak, 'L2');
    assert.equal(detail.recentMatches[0].decisionLabel, 'SN (1:2)');
    assert.equal(detail.recentMatches[1].decisionLabel, 'OT');
});

test('does not truncate current streaks to the recent-match limit', () => {
    const matches = Array.from({ length: 12 }, (_, index) => ({
        id: index + 1,
        season: '2026/27',
        liga: 'Liga',
        homeTeamId: 1,
        awayTeamId: 2,
        datetime: `2026-10-${String(index + 1).padStart(2, '0')}`,
        result: { scoreHome: 2, scoreAway: 1, decidedIn: 'REG' }
    }));

    const detail = buildTeamStatisticsDetail(matches, teams, 1, { season: '2026/27', liga: 'Liga' });

    assert.equal(detail.currentStreak, 'W12');
    assert.equal(detail.recentMatches.length, 10);
    assert.equal(detail.recentForm.slice(0, 5).every(match => match.outcome === 'W'), true);
});

test('keeps overview teams and statistics isolated to the selected season and league', () => {
    const matches = [
        { id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 2, scoreAway: 1, decidedIn: 'REG' } },
        { id: 2, season: '2025/26', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 9, scoreAway: 0, decidedIn: 'REG' } },
        { id: 3, season: '2026/27', liga: 'Jiná', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 8, scoreAway: 0, decidedIn: 'REG' } }
    ];
    const teamsAcrossContexts = [
        ...teams,
        { id: 1, name: 'HC Alfa - minulá sezóna', liga: 'Liga', season: '2025/26', active: true },
        { id: 1, name: 'HC Alfa - jiná liga', liga: 'Jiná', season: '2026/27', active: true }
    ];

    const overview = buildTeamStatisticsOverview(matches, teamsAcrossContexts, { season: '2026/27', liga: 'Liga' });

    assert.equal(overview.length, teams.length);
    assert.equal(overview.find(team => team.id === 1).name, 'HC Alfa');
    assert.equal(overview.find(team => team.id === 1).matchesPlayed, 1);
    assert.equal(overview.find(team => team.id === 1).points, 3);
    assert.equal(overview.find(team => team.id === 1).gf, 2);
    assert.equal(overview.find(team => team.id === 2).matchesPlayed, 1);
    assert.equal(overview.find(team => team.id === 2).points, 0);
    assert.equal(overview.find(team => team.id === 3).matchesPlayed, 0);
    assert.equal(overview.find(team => team.id === 3).points, 0);
    assert.equal(overview.find(team => team.id === 3).gf, 0);
});

test('expands playoff series games without treating series scores as goals', () => {
    const matches = [{
        id: 9,
        season: '2026/27',
        liga: 'Liga',
        isPlayoff: true,
        bo: 3,
        homeTeamId: 1,
        awayTeamId: 2,
        result: { scoreHome: 2, scoreAway: 1, winner: 'home' },
        playedMatches: [
            { scoreHome: 4, scoreAway: 2, decidedIn: 'REG' },
            { scoreHome: 1, scoreAway: 2, decidedIn: 'REG', sideSwap: true },
            { scoreHome: 3, scoreAway: 1, decidedIn: 'SO', shootoutScoreHome: 1, shootoutScoreAway: 0 }
        ]
    }];

    const detail = buildTeamStatisticsDetail(matches, teams, 1, { season: '2026/27', liga: 'Liga', position: 1 });

    assert.equal(detail.overview.matchesPlayed, 3);
    assert.equal(detail.overview.gf, 9);
    assert.equal(detail.overview.ga, 4);
    assert.equal(detail.phaseBreakdown.playoff.matchesPlayed, 3);
    assert.equal(detail.formatBreakdown[0].format, 'BO3');
    assert.equal(detail.recentMatches.length, 3);
    assert.equal(detail.homeAway.away.matchesPlayed, 1);
    assert.equal(detail.homeAway.away.gf, 2);
    assert.equal(detail.homeAway.away.ga, 1);
});

test('leaves legacy decision splits unavailable instead of guessing', () => {
    const matches = [{
        season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2,
        result: { scoreHome: 3, scoreAway: 2 }
    }];

    const detail = buildTeamStatisticsDetail(matches, teams, 1, { season: '2026/27', liga: 'Liga' });

    assert.equal(detail.overview.points, 3);
    assert.equal(detail.overview.regulationWins, null);
    assert.equal(detail.overview.overtimeWins, null);
    assert.equal(detail.overview.shootoutWins, null);
    assert.equal(detail.overview.overtimeSplitUnavailable, true);
    assert.equal(detail.overview.nonRegulationRecordUnavailable, true);
});

test('preserves legacy overtime points and includes scheduled empty series', () => {
    const matches = [
        {
            season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, ot: true,
            result: { scoreHome: 3, scoreAway: 2 }
        },
        {
            id: 11, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 3,
            isPlayoff: true, bo: 7, playedMatches: [], datetime: '2027-04-01T18:00:00Z'
        }
    ];

    const detail = buildTeamStatisticsDetail(matches, teams, 1, { season: '2026/27', liga: 'Liga' });

    assert.equal(detail.overview.points, 2);
    assert.equal(detail.overview.overtimeSplitUnavailable, true);
    assert.equal(detail.upcoming.length, 1);
    assert.equal(detail.upcoming[0].format, 'BO7');
});

test('preserves known OT and shootout records alongside legacy overtime', () => {
    const matches = [
        {
            season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2,
            result: { scoreHome: 3, scoreAway: 1, decidedIn: 'REG' }
        },
        {
            season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2,
            result: { scoreHome: 2, scoreAway: 1, decidedIn: 'OT' }
        },
        {
            season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 3,
            result: { scoreHome: 3, scoreAway: 4, decidedIn: 'SO', shootoutScoreHome: 1, shootoutScoreAway: 2 }
        },
        {
            season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 3, ot: true,
            result: { scoreHome: 2, scoreAway: 1 }
        }
    ];

    const detail = buildTeamStatisticsDetail(matches, teams, 1, { season: '2026/27', liga: 'Liga' });

    assert.equal(detail.overview.regulationWins, 1);
    assert.equal(detail.overview.regulationLosses, 0);
    assert.equal(detail.overview.regulationSplitUnavailable, false);
    assert.equal(detail.overview.overtimeWins, 1);
    assert.equal(detail.overview.overtimeLosses, 0);
    assert.equal(detail.overview.shootoutWins, 0);
    assert.equal(detail.overview.shootoutLosses, 1);
    assert.equal(detail.overview.overtimeSplitUnavailable, true);
    assert.equal(detail.overview.legacyOvertimeWins, 1);
    assert.equal(detail.overview.legacyOvertimeLosses, 0);
    assert.equal(detail.overview.legacyOvertimeMatches, 1);
});

test('marks incomplete OT or SO outcomes unavailable instead of counting zero splits', () => {
    const matches = [{
        season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2,
        result: { scoreHome: 3, scoreAway: 3, decidedIn: 'SO' }
    }];

    const detail = buildTeamStatisticsDetail(matches, teams, 1, { season: '2026/27', liga: 'Liga' });

    assert.equal(detail.overview.points, null);
    assert.equal(detail.overview.wins, null);
    assert.equal(detail.overview.shootoutWins, null);
    assert.equal(detail.overview.overtimeSplitUnavailable, true);
});

test('returns a clean zero-match state and no detail for unknown teams', () => {
    const overview = buildTeamStatisticsOverview([], teams, { season: '2026/27', liga: 'Liga' });
    const detail = buildTeamStatisticsDetail([], teams, 999, { season: '2026/27', liga: 'Liga' });

    assert.equal(overview[0].matchesPlayed, 0);
    assert.equal(overview[0].pointsPerGame, null);
    assert.equal(detail, null);
});

test('lists all season participants in head-to-head when the league has at most twenty teams', () => {
    const seasonTeams = [
        ...teams,
        { id: 4, name: 'HC Delta', liga: 'Liga', season: '2026/27', active: true },
        { id: 5, name: 'HC Epsilon', liga: 'Liga', season: '2026/27', active: true }
    ];
    const matches = [
        { id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 2, scoreAway: 1, decidedIn: 'REG' } },
        { id: 2, season: '2026/27', liga: 'Liga', homeTeamId: 2, awayTeamId: 3, result: { scoreHome: 3, scoreAway: 2, decidedIn: 'REG' } },
        { id: 3, season: '2025/26', liga: 'Liga', homeTeamId: 1, awayTeamId: 4, result: { scoreHome: 9, scoreAway: 0, decidedIn: 'REG' } },
        { id: 4, season: '2026/27', liga: 'Liga', homeTeamId: 3, awayTeamId: 4, datetime: '2026-12-20T18:00:00' }
    ];

    const detail = buildTeamStatisticsDetail(matches, seasonTeams, 1, { season: '2026/27', liga: 'Liga' });

    assert.deepEqual(detail.headToHead.map(opponent => opponent.teamId).sort(), [2, 3, 4]);
    assert.equal(detail.headToHead.find(opponent => opponent.teamId === 2).matchesPlayed, 1);
    assert.equal(detail.headToHead.find(opponent => opponent.teamId === 3).matchesPlayed, 0);
    assert.equal(detail.headToHead.find(opponent => opponent.teamId === 3).points, 0);
    assert.equal(detail.headToHead.find(opponent => opponent.teamId === 4).matchesPlayed, 0);
    assert.equal(detail.headToHead.some(opponent => opponent.teamId === 5), false);
});

test('caps head-to-head at twenty played opponents when the league has more than twenty participants', () => {
    const largeLeagueTeams = Array.from({ length: 22 }, (_, index) => ({
        id: index + 1,
        name: `Tým ${index + 1}`,
        liga: 'Liga',
        season: '2026/27',
        active: true
    }));
    const matches = Array.from({ length: 21 }, (_, index) => ({
        id: index + 1,
        season: '2026/27',
        liga: 'Liga',
        homeTeamId: 1,
        awayTeamId: index + 2,
        result: { scoreHome: 1, scoreAway: 0, decidedIn: 'REG' }
    }));

    const detail = buildTeamStatisticsDetail(matches, largeLeagueTeams, 1, { season: '2026/27', liga: 'Liga' });

    assert.equal(detail.headToHead.length, 20);
    assert.equal(detail.headToHeadMeta.totalTeams, 22);
    assert.equal(detail.headToHeadMeta.limited, true);
});

test('keeps same-ID history separate from stats across linked team identities', () => {
    const historicalTeams = [
        ...teams,
        { id: 1, name: 'HC Alfa', liga: 'Liga', season: '2025/26', active: false },
        { id: 4, name: 'HC Alfa B', liga: 'Jiná liga', season: '2025/26', active: false },
        { id: 5, name: 'HC Epsilon', liga: 'Jiná liga', season: '2025/26', active: false }
    ];
    const matches = [
        { id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 2, scoreAway: 1, decidedIn: 'REG' } },
        { id: 2, season: '2025/26', liga: 'Liga', homeTeamId: 1, awayTeamId: 3, result: { scoreHome: 1, scoreAway: 2, decidedIn: 'REG' } },
        { id: 3, season: '2025/26', liga: 'Jiná liga', homeTeamId: 4, awayTeamId: 5, result: { scoreHome: 3, scoreAway: 0, decidedIn: 'REG' } }
    ];

    const detail = buildTeamStatisticsDetail(matches, teams, 1, {
        season: '2026/27',
        liga: 'Liga',
        historicalTeams,
        historicalMatches: matches,
        teamLinks: [{ teamIds: ['1', '4'] }]
    });

    assert.equal(detail.sameIdStats.matchesPlayed, 2);
    assert.equal(detail.sameIdStats.gf, 3);
    assert.equal(detail.linkedTeamStats.matchesPlayed, 3);
    assert.equal(detail.linkedTeamStats.gf, 6);
    assert.equal(detail.linkedTeamStats.teamIds.length, 2);
});

test('preserves known OT and shootout records in same-ID history across seasons', () => {
    const historicalTeams = [
        ...teams,
        { id: 1, name: 'HC Alfa', liga: 'Liga', season: '2025/26', active: false }
    ];
    const matches = [
        {
            id: 1, season: '2026/27', liga: 'Liga', homeTeamId: 1, awayTeamId: 2,
            result: { scoreHome: 2, scoreAway: 1, decidedIn: 'OT' }
        },
        {
            id: 2, season: '2025/26', liga: 'Liga', homeTeamId: 1, awayTeamId: 3,
            result: { scoreHome: 1, scoreAway: 2, decidedIn: 'SO' }
        },
        {
            id: 3, season: '2025/26', liga: 'Liga', homeTeamId: 1, awayTeamId: 2, ot: true,
            result: { scoreHome: 3, scoreAway: 0 }
        }
    ];

    const detail = buildTeamStatisticsDetail(matches, teams, 1, {
        season: '2026/27',
        liga: 'Liga',
        historicalTeams,
        historicalMatches: matches
    });

    assert.equal(detail.sameIdStats.matchesPlayed, 3);
    assert.equal(detail.sameIdStats.overtimeWins, 1);
    assert.equal(detail.sameIdStats.shootoutLosses, 1);
    assert.equal(detail.sameIdStats.legacyOvertimeWins, 1);
    assert.equal(detail.sameIdStats.overtimeRecordUnavailable, true);
    assert.equal(detail.sameIdStats.shootoutRecordUnavailable, true);
});