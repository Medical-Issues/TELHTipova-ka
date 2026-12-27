const assert = require('node:assert/strict');
const test = require('node:test');

const {
    DEFAULT_GROUP_IN_PROGRESS_CRITERIA,
    getStandingsCriteria,
    getStandingsCriteriaInfo,
    getStandingsCriterionDirection,
    normalizeStandingsCriteria,
    copyStandingsRules,
    rankTeams
} = require('../utils/standings');

function team(id, stats) {
    return { id, stats: { season: stats } };
}

function match(homeTeamId, awayTeamId, scoreHome, scoreAway, options = {}) {
    return {
        season: 'season',
        liga: 'league',
        homeTeamId,
        awayTeamId,
        result: { scoreHome, scoreAway, ot: options.overtime || false }
    };
}

test('applies criteria in order and recalculates the mini-table for the remaining tied teams', () => {
    const teams = [
        team(1, { points: 10, tiebreaker: 0 }),
        team(2, { points: 10, tiebreaker: 0 }),
        team(3, { points: 10, tiebreaker: 0 }),
        team(4, { points: 10, tiebreaker: 0 })
    ];
    const matches = [
        match(1, 2, 3, 0),
        match(1, 3, 3, 0),
        match(1, 4, 3, 0),
        match(2, 3, 4, 0),
        match(3, 4, 3, 0),
        match(4, 2, 4, 0)
    ];

    const ranked = rankTeams(teams, {
        season: 'season',
        liga: 'league',
        matches,
        criteria: ['points', 'headToHeadPoints', 'headToHeadGoalDifference', 'goalDifference']
    });

    assert.deepEqual(ranked.map(entry => entry.id), [1, 4, 2, 3]);
});

test('breaks a remaining group tie by record against the best placed team outside the mini-table', () => {
    const teams = [
        team(1, { points: 10, seeding: 2 }),
        team(2, { points: 10, seeding: 1 }),
        team(3, { points: 15 }),
        team(4, { points: 12 })
    ];
    const matches = [
        match(1, 3, 2, 1),
        match(2, 3, 1, 2),
        match(1, 4, 0, 1),
        match(2, 4, 4, 0)
    ];

    const ranked = rankTeams(teams, {
        season: 'season',
        liga: 'league',
        matches,
        criteria: [
            'points',
            'headToHeadPoints',
            'headToHeadGoalDifference',
            'headToHeadGoalsFor',
            'bestOutsideRecord',
            'secondBestOutsideRecord',
            'seeding'
        ]
    });

    assert.deepEqual(ranked.map(entry => entry.id), [3, 4, 1, 2]);
});

test('uses the second best placed outside team when records against the best one are level', () => {
    const teams = [
        team(1, { points: 10 }),
        team(2, { points: 10 }),
        team(3, { points: 15 }),
        team(4, { points: 12 })
    ];
    const matches = [
        match(1, 3, 2, 1),
        match(2, 3, 2, 1),
        match(1, 4, 0, 1),
        match(2, 4, 4, 0)
    ];

    const ranked = rankTeams(teams, {
        season: 'season',
        liga: 'league',
        matches,
        criteria: ['points', 'bestOutsideRecord', 'secondBestOutsideRecord']
    });

    assert.deepEqual(ranked.map(entry => entry.id), [3, 4, 2, 1]);
});

test('uses goals scored after outside records tie on points and goal difference', () => {
    const teams = [
        team(1, { points: 10 }),
        team(2, { points: 10 }),
        team(3, { points: 15 })
    ];
    const matches = [
        match(1, 3, 2, 1),
        match(1, 3, 1, 2),
        match(2, 3, 3, 2),
        match(2, 3, 2, 3)
    ];

    const ranked = rankTeams(teams, {
        season: 'season',
        liga: 'league',
        matches,
        criteria: ['points', 'bestOutsideRecord']
    });

    assert.deepEqual(ranked.map(entry => entry.id), [3, 2, 1]);
});

test('excludes friendly results from head-to-head tie-breaks', () => {
    const teams = [
        team(2, { points: 10, tiebreaker: 0 }),
        team(1, { points: 10, tiebreaker: 0 })
    ];
    const friendlyMatch = {
        ...match(1, 2, 5, 0),
        isFriendly: true
    };

    const ranked = rankTeams(teams, {
        season: 'season',
        liga: 'league',
        matches: [friendlyMatch],
        criteria: ['points', 'headToHeadPoints']
    });

    assert.deepEqual(ranked.map(entry => entry.id), [2, 1]);
});

test('supports configurable regulation wins and other generic criteria', () => {
    const teams = [
        team(1, { points: 9, regulationWins: 2, gf: 9, ga: 3 }),
        team(2, { points: 9, regulationWins: 3, gf: 8, ga: 4 })
    ];

    const ranked = rankTeams(teams, {
        season: 'season',
        criteria: ['points', 'regulationWins', 'goalDifference', 'goalsFor']
    });

    assert.deepEqual(ranked.map(entry => entry.id), [2, 1]);
});

test('skips unavailable OT/SO tie-break data instead of treating it as zero', () => {
    const teams = [
        team(1, { points: 9, overtimeWins: null, overtimeSplitUnavailable: true, gf: 8, ga: 3 }),
        team(2, { points: 9, overtimeWins: 10, gf: 2, ga: 4 })
    ];

    const ranked = rankTeams(teams, {
        season: 'season',
        criteria: ['points', 'overtimeWins', 'goalDifference']
    });

    assert.deepEqual(ranked.map(entry => entry.id), [1, 2]);
});

test('supports phase-specific rule lists and preserves the legacy default', () => {
    assert.deepEqual(
        getStandingsCriteria({
            standingsRules: {
                group: { criteria: ['points', 'regulationWins'] },
                groupInProgress: ['points', 'goalDifference', 'goalsFor']
            }
        }),
        ['points', 'regulationWins']
    );
    assert.deepEqual(
        getStandingsCriteria({
            standingsRules: {
                group: ['points', 'headToHeadPoints'],
                groupInProgress: ['points', 'goalDifference', 'goalsFor']
            }
        }, 'groupInProgress'),
        ['points', 'goalDifference', 'goalsFor']
    );
    assert.deepEqual(
        getStandingsCriteria({
            standingsRules: { group: ['points', 'headToHeadPoints'] }
        }, 'groupInProgress'),
        ['points', 'headToHeadPoints']
    );
    const inheritedRules = getStandingsCriteriaInfo({
        standingsRules: { group: ['points', 'goalsFor'] }
    }, 'groupInProgress');
    assert.deepEqual(inheritedRules.criteria, ['points', 'goalsFor']);
    assert.equal(inheritedRules.sourcePhase, 'group');
    assert.equal(inheritedRules.usedFallback, false);
    assert.ok(getStandingsCriteria({ tiebreakerPriority: 'goalDiff' }).includes('goalDifference'));
    assert.ok(getStandingsCriteria({}).includes('headToHeadPoints'));
});

test('uses match results and goal difference before manual seeding in live group standings', () => {
    const teams = [
        team(1, { points: 3, tiebreaker: 1, gf: 5, ga: 2 }),
        team(2, { points: 3, tiebreaker: 2, gf: 6, ga: 3 }),
        team(3, { points: 0, tiebreaker: 3, gf: 3, ga: 6 }),
        team(4, { points: 0, tiebreaker: 4, gf: 0, ga: 0 }),
        team(5, { points: 0, tiebreaker: 5, gf: 2, ga: 5 })
    ];

    const ranked = rankTeams(teams, {
        season: 'season',
        liga: 'MSJ',
        matches: [
            match(1, 10, 5, 2),
            match(2, 11, 6, 3),
            match(12, 3, 6, 3),
            match(13, 5, 5, 2)
        ],
        criteria: getStandingsCriteria({}, 'groupInProgress')
    });

    assert.deepEqual(ranked.map(entry => entry.id), [2, 1, 4, 3, 5]);
});

test('applies saved in-progress criteria to teams tied on zero points', () => {
    const league = {
        standingsRules: {
            group: ['points', 'goalsFor', 'goalDifference'],
            groupInProgress: ['points', 'goalDifference', 'goalsFor']
        }
    };
    const teams = [
        team(1, { points: 0, gf: 0, ga: 0 }),
        team(2, { points: 0, gf: 5, ga: 8 }),
        team(3, { points: 0, gf: 2, ga: 5 })
    ];

    assert.deepEqual(
        rankTeams(teams, {
            season: 'season',
            criteria: getStandingsCriteria(league, 'groupInProgress')
        }).map(entry => entry.id),
        [1, 2, 3]
    );
    assert.deepEqual(
        rankTeams(teams, {
            season: 'season',
            criteria: getStandingsCriteria(league, 'group')
        }).map(entry => entry.id),
        [2, 3, 1]
    );
});

test('uses saved live-table criteria exactly, including their configured priority over seeding', () => {
    const league = {
        standingsRules: {
            groupInProgress: [
                'points',
                'headToHeadPoints',
                'headToHeadGoalDifference',
                'headToHeadGoalsFor',
                'directResult',
                'seeding'
            ]
        }
    };
    const teams = [
        team(1, { points: 3, seeding: 2, gf: 3, ga: 0 }),
        team(2, { points: 3, seeding: 1, gf: 0, ga: 3 }),
        team(3, { points: 0, seeding: 1, gf: 0, ga: 4 }),
        team(4, { points: 0, seeding: 2, gf: 0, ga: 0 })
    ];
    const criteria = getStandingsCriteria(league, 'groupInProgress');

    assert.deepEqual(criteria, league.standingsRules.groupInProgress);
    assert.deepEqual(
        rankTeams(teams, { season: 'season', criteria }).map(entry => entry.id),
        [2, 1, 3, 4]
    );
    assert.deepEqual(
        normalizeStandingsCriteria(['points', 'seeding'], 'groupInProgress'),
        ['points', 'seeding']
    );
});

test('falls back to safe defaults only when the saved rules are unavailable or invalid', () => {
    const invalidRules = getStandingsCriteriaInfo({
        standingsRules: { groupInProgress: ['points', 'not-a-criterion'] }
    }, 'groupInProgress');
    const missingRules = getStandingsCriteriaInfo({}, 'groupInProgress');

    assert.deepEqual(invalidRules.criteria, DEFAULT_GROUP_IN_PROGRESS_CRITERIA);
    assert.equal(invalidRules.usedFallback, true);
    assert.equal(invalidRules.fallbackReason, 'invalid');
    assert.deepEqual(missingRules.criteria, DEFAULT_GROUP_IN_PROGRESS_CRITERIA);
    assert.equal(missingRules.usedFallback, true);
    assert.equal(missingRules.fallbackReason, 'missing');
});

test('describes the direction used for configured standings criteria', () => {
    assert.equal(getStandingsCriterionDirection('seeding'), 'Nižší hodnota je lepší.');
    assert.equal(
        getStandingsCriterionDirection('manualTiebreaker'),
        'Nižší kladná hodnota je lepší; 0 znamená bez hodnoty.'
    );
    assert.equal(
        getStandingsCriterionDirection('directResult'),
        'Vyšší vzájemný rozdíl skóre rozhoduje ve prospěch týmu.'
    );
    assert.equal(
        getStandingsCriterionDirection('bestOutsideRecord'),
        'Porovnávají se body, rozdíl skóre a vstřelené góly; vyšší bilance je lepší.'
    );
});

test('supports group rank as the leading cross-group criterion', () => {
    const teams = [
        { ...team(1, { points: 12 }), groupRank: 2 },
        { ...team(2, { points: 8 }), groupRank: 1 }
    ];

    const ranked = rankTeams(teams, {
        season: 'season',
        criteria: ['groupRank', 'points', 'goalDifference']
    });

    assert.deepEqual(ranked.map(entry => entry.id), [2, 1]);
    assert.deepEqual(
        getStandingsCriteria({
            standingsRules: {
                crossGroup: ['groupRank', 'points', 'goalDifference']
            }
        }, 'crossGroup'),
        ['groupRank', 'points', 'goalDifference']
    );
});

test('sorts missing seeding after valid seeding and keeps zero penalty minutes valid', () => {
    const teams = [
        team(1, { points: 10, seeding: 0, penaltyMinutes: 5 }),
        team(2, { points: 10, seeding: 5, penaltyMinutes: 0 }),
        team(3, { points: 10, seeding: null, penaltyMinutes: 10 }),
        team(4, { points: 10, seeding: 1 })
    ];

    assert.deepEqual(
        rankTeams(teams, {
            season: 'season',
            criteria: ['points', 'seeding']
        }).map(entry => entry.id),
        [4, 2, 1, 3]
    );
    assert.deepEqual(
        rankTeams(teams, {
            season: 'season',
            criteria: ['points', 'penaltyMinutes']
        }).map(entry => entry.id),
        [2, 1, 3, 4]
    );
});

test('counts overtime wins in total wins but not regulation wins', () => {
    const teams = [
        team(1, { points: 9, wins: 3, otWins: 0, regulationWins: 3 }),
        team(2, { points: 9, wins: 2, otWins: 2, regulationWins: 2 })
    ];

    assert.deepEqual(
        rankTeams(teams, {
            season: 'season',
            criteria: ['points', 'wins']
        }).map(entry => entry.id),
        [2, 1]
    );
    assert.deepEqual(
        rankTeams(teams, {
            season: 'season',
            criteria: ['points', 'regulationWins']
        }).map(entry => entry.id),
        [1, 2]
    );
});

test('validates configurable criteria and required leading rules', () => {
    assert.deepEqual(
        normalizeStandingsCriteria(
            ['points', 'headToHeadPoints', 'seeding'],
            'group'
        ),
        ['points', 'headToHeadPoints', 'seeding']
    );
    assert.deepEqual(
        normalizeStandingsCriteria(
            ['groupRank', 'points', 'goalDifference'],
            'crossGroup'
        ),
        ['groupRank', 'points', 'goalDifference']
    );
    assert.deepEqual(
        normalizeStandingsCriteria(['points', 'bestOutsideRecord', 'secondBestOutsideRecord'], 'group'),
        ['points', 'bestOutsideRecord', 'secondBestOutsideRecord']
    );
    assert.throws(
        () => normalizeStandingsCriteria(['points', 'bestOutsideRecord'], 'crossGroup'),
        /pouze pro pořadí ve skupině/
    );
    assert.throws(
        () => normalizeStandingsCriteria(['goalDifference', 'points'], 'group'),
        /začínat body/
    );
    assert.throws(
        () => normalizeStandingsCriteria(['points', 'points'], 'group'),
        /pouze jednou/
    );
    assert.throws(
        () => normalizeStandingsCriteria(['points', 'groupRank'], 'group'),
        /pouze pro křížovou/
    );
    assert.throws(
        () => normalizeStandingsCriteria(['points', 'unknown'], 'group'),
        /nepodporované kritérium/
    );
});

test('copies standings rules to a new season without sharing nested objects', () => {
    const source = {
        name: 'TELH',
        standingsRules: {
            group: ['points', 'headToHeadPoints'],
            groupInProgress: ['points', 'goalDifference']
        }
    };
    const target = copyStandingsRules(source, { name: 'TELH', maxMatches: 364 });

    assert.deepEqual(target, {
        name: 'TELH',
        maxMatches: 364,
        standingsRules: source.standingsRules
    });
    target.standingsRules.group.push('seeding');
    assert.deepEqual(source.standingsRules.group, ['points', 'headToHeadPoints']);

    assert.deepEqual(
        copyStandingsRules({ name: 'TELH' }, target),
        { name: 'TELH', maxMatches: 364 }
    );
});

test('fails explicitly for unknown criteria instead of silently assigning a rank', () => {
    assert.throws(
        () => rankTeams([team(1, { points: 1 }), team(2, { points: 1 })], {
            season: 'season',
            criteria: ['points', 'futureRule']
        }),
        /Unsupported standings criterion: futureRule/
    );
});
