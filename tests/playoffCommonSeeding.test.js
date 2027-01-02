const assert = require('node:assert/strict');
const test = require('node:test');

const {
    planPlayoffFill,
    presetTemplate,
    upgradeLegacySemifinalSeeding,
    upgradeLegacySemifinalSeedingWithStatus
} = require('../utils/playoffEditor');
const originalMongoUri = process.env.MONGODB_URI;
if (!originalMongoUri) process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/playoff-tests';
const { PlayoffTemplates } = require('../utils/mongoDataAccess');
if (!originalMongoUri) delete process.env.MONGODB_URI;

function seededSemifinalTemplate(quarterfinalCount) {
    const quarterfinals = Array.from({ length: quarterfinalCount }, (_, index) => `qf${index + 1}`);
    const seededWinner = (rank, order) => ({ type: 'seed', rank, order });

    return {
        columns: [
            { title: 'Čtvrtfinále', slots: quarterfinals },
            { title: 'Semifinále', slots: ['sf1', 'sf2'] }
        ],
        rules: {
            sf1: { home: seededWinner(1, 'highest'), away: seededWinner(1, 'lowest') },
            sf2: { home: seededWinner(2, 'highest'), away: seededWinner(2, 'lowest') }
        }
    };
}

function planFromQuarterfinalWinners(teamsByGroup, template, existingSemifinal) {
    const teams = Object.values(teamsByGroup).flat();
    const matches = teams.map((team, index) => ({
        id: 101 + index,
        homeTeamId: team.id,
        awayTeamId: 1000 + team.id,
        bo: 1,
        result: { scoreHome: 1, scoreAway: 0 }
    }));
    const savedSlots = {};
    template.columns[0].slots.forEach((slotId, index) => {
        savedSlots[slotId] = `series-${101 + index}`;
    });
    if (existingSemifinal) {
        matches.push({
            id: 900,
            ...existingSemifinal
        });
        savedSlots.sf1 = 'series-900';
        savedSlots.sf1_t1id = String(existingSemifinal.homeTeamId);
        savedSlots.sf1_t2id = String(existingSemifinal.awayTeamId);
    }

    return planPlayoffFill({
        template,
        savedSlots,
        teams,
        teamsByGroup,
        season: 'season',
        matches,
        leagueName: 'Test'
    }).filter(line => line.slotId === 'sf1' || line.slotId === 'sf2');
}

test('semifinal winners from different groups are ranked in one table by group place, then points', () => {
    const teamsByGroup = {
        A: [
            { id: 1, name: 'A1', liga: 'Test', stats: { season: { points: 8, gf: 10, ga: 5 } } },
            { id: 2, name: 'A2', liga: 'Test', stats: { season: { points: 100, gf: 110, ga: 10 } } }
        ],
        B: [
            { id: 3, name: 'B1', liga: 'Test', stats: { season: { points: 12, gf: 20, ga: 5 } } },
            { id: 4, name: 'B2', liga: 'Test', stats: { season: { points: 1, gf: 2, ga: 10 } } }
        ]
    };

    const lines = planFromQuarterfinalWinners(teamsByGroup, seededSemifinalTemplate(4));

    assert.deepEqual(lines.map(line => [line.homeId, line.awayId]), [[3, 4], [1, 2]]);
});

test('shared semifinal ranking applies points, goal difference, goals for, and seeding in order', () => {
    const teamsByGroup = {
        A: [{ id: 1, name: 'Goals tie, worse seed', liga: 'Test', stats: { season: { points: 10, gf: 21, ga: 16, seeding: 9 } } }],
        B: [{ id: 2, name: 'Best seed', liga: 'Test', stats: { season: { points: 10, gf: 21, ga: 16, seeding: 1 } } }],
        C: [{ id: 3, name: 'Fewer goals', liga: 'Test', stats: { season: { points: 10, gf: 20, ga: 15, seeding: 1 } } }],
        D: [{ id: 4, name: 'Better difference', liga: 'Test', stats: { season: { points: 10, gf: 10, ga: 4, seeding: 9 } } }],
        E: [{ id: 5, name: 'More points', liga: 'Test', stats: { season: { points: 11, gf: 0, ga: 50, seeding: 9 } } }]
    };

    const lines = planFromQuarterfinalWinners(teamsByGroup, seededSemifinalTemplate(5));

    assert.deepEqual(lines.map(line => [line.homeId, line.awayId]), [[5, 3], [4, 1]]);
});

test('stale unplayed semifinal series are reassigned without duplication', () => {
    const teamsByGroup = {
        A: [
            { id: 1, name: 'A1', liga: 'Test', stats: { season: { points: 8, gf: 10, ga: 5 } } },
            { id: 2, name: 'A2', liga: 'Test', stats: { season: { points: 100, gf: 110, ga: 10 } } }
        ],
        B: [
            { id: 3, name: 'B1', liga: 'Test', stats: { season: { points: 12, gf: 20, ga: 5 } } },
            { id: 4, name: 'B2', liga: 'Test', stats: { season: { points: 1, gf: 2, ga: 10 } } }
        ]
    };

    const [semifinal] = planFromQuarterfinalWinners(
        teamsByGroup,
        seededSemifinalTemplate(4),
        { homeTeamId: 1, awayTeamId: 2 }
    );

    assert.equal(semifinal.action, 'reassign');
    assert.equal(semifinal.matchId, 900);
    assert.deepEqual([semifinal.homeId, semifinal.awayId], [3, 4]);
});

test('stale played semifinal series are retained for manual resolution', () => {
    const teamsByGroup = {
        A: [
            { id: 1, name: 'A1', liga: 'Test', stats: { season: { points: 8, gf: 10, ga: 5 } } },
            { id: 2, name: 'A2', liga: 'Test', stats: { season: { points: 100, gf: 110, ga: 10 } } }
        ],
        B: [
            { id: 3, name: 'B1', liga: 'Test', stats: { season: { points: 12, gf: 20, ga: 5 } } },
            { id: 4, name: 'B2', liga: 'Test', stats: { season: { points: 1, gf: 2, ga: 10 } } }
        ]
    };

    const [semifinal] = planFromQuarterfinalWinners(
        teamsByGroup,
        seededSemifinalTemplate(4),
        {
            homeTeamId: 1,
            awayTeamId: 2,
            result: { scoreHome: 2, scoreAway: 1 }
        }
    );

    assert.equal(semifinal.action, 'conflict');
    assert.equal(semifinal.replaceStale, undefined);
    assert.equal(semifinal.message.includes('ruční'), true);
});

test('existing semifinal series matching winner-based rules are kept', () => {
    const template = seededSemifinalTemplate(4);
    template.rules.sf1 = {
        home: { type: 'winner', of: 'qf1' },
        away: { type: 'winner', of: 'qf2' }
    };
    template.rules.sf2 = {
        home: { type: 'winner', of: 'qf3' },
        away: { type: 'winner', of: 'qf4' }
    };

    const [semifinal] = planFromQuarterfinalWinners(
        { A: [
            { id: 1, name: 'A1', liga: 'Test', stats: { season: { points: 2, gf: 1, ga: 0 } } },
            { id: 2, name: 'A2', liga: 'Test', stats: { season: { points: 1, gf: 0, ga: 1 } } }
        ] },
        template,
        { homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 1, scoreAway: 0 } }
    );

    assert.equal(semifinal.action, 'keep');
});

test('eight-team presets pair the highest semifinal qualifier with the lowest', () => {
    for (const presetId of ['top8', 'cross8']) {
        const rules = presetTemplate(presetId).rules;
        assert.deepEqual(rules.sf1, {
            home: { type: 'seed', rank: 1, order: 'highest' },
            away: { type: 'seed', rank: 1, order: 'lowest' }
        });
        assert.deepEqual(rules.sf2, {
            home: { type: 'seed', rank: 2, order: 'highest' },
            away: { type: 'seed', rank: 2, order: 'lowest' }
        });
    }
});

test('legacy built-in eight-team presets are upgraded without rewriting custom brackets', () => {
    for (const presetId of ['top8', 'cross8']) {
        const legacy = presetTemplate(presetId);
        legacy.rules.sf1 = {
            home: { type: 'winner', of: 'qf1' },
            away: { type: 'winner', of: 'qf2' }
        };
        legacy.rules.sf2 = {
            home: { type: 'winner', of: 'qf3' },
            away: { type: 'winner', of: 'qf4' }
        };

        const upgradeResult = upgradeLegacySemifinalSeedingWithStatus(legacy);
        const upgraded = upgradeResult.template;
        assert.equal(upgradeResult.upgraded, true);
        assert.deepEqual(upgraded.rules.sf1, {
            home: { type: 'seed', rank: 1, order: 'highest' },
            away: { type: 'seed', rank: 1, order: 'lowest' }
        });
        assert.deepEqual(upgraded.rules.sf2, {
            home: { type: 'seed', rank: 2, order: 'highest' },
            away: { type: 'seed', rank: 2, order: 'lowest' }
        });
    }

    const custom = presetTemplate('top8');
    custom.rules.qf4.home.place = 3;
    custom.rules.sf1 = {
        home: { type: 'winner', of: 'qf1' },
        away: { type: 'winner', of: 'qf2' }
    };
    custom.rules.sf2 = {
        home: { type: 'winner', of: 'qf3' },
        away: { type: 'winner', of: 'qf4' }
    };

    const customUpgrade = upgradeLegacySemifinalSeedingWithStatus(custom);
    assert.equal(customUpgrade.upgraded, false);
    assert.deepEqual(customUpgrade.template.rules.sf1, custom.rules.sf1);
    assert.deepEqual(upgradeLegacySemifinalSeeding(custom).rules.sf1, custom.rules.sf1);
});

test('playoff template upsert returns the inserted config for empty collections', async () => {
    const originalGetCollection = PlayoffTemplates.getCollection;
    const template = presetTemplate('top8');
    let document = null;
    let updateCall = null;
    PlayoffTemplates.getCollection = async () => ({
        updateOne: async (query, update, options) => {
            updateCall = { query, update, options };
            document = { _id: 'inserted-template-config', ...update.$set };
            return { matchedCount: 0, upsertedCount: 1 };
        },
        findOne: async () => document
    });

    try {
        const saved = await PlayoffTemplates.updateOne({}, { top8: template }, { upsert: true });
        assert.deepEqual(updateCall, {
            query: {},
            update: { $set: { top8: template } },
            options: { upsert: true }
        });
        assert.deepEqual(saved.top8, template);
    } finally {
        PlayoffTemplates.getCollection = originalGetCollection;
    }
});