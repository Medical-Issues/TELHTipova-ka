const assert = require('node:assert/strict');
const test = require('node:test');

const {
    planPlayoffFill,
    presetTemplate,
    renderPlayoffAdminPage,
    updateSlot
} = require('../utils/playoffEditor');

test('playoff editor assigns bronze match losers by their original seed', () => {
    const template = {
        columns: [
            { title: 'Semifinále', slots: ['sf1', 'sf2'] },
            { title: 'Finále', slots: ['final', 'bronze'], sideSlot: 'bronze', title2: 'O 3. místo' }
        ],
        rules: {}
    };
    const updated = updateSlot(template, {
        slotId: 'bronze',
        homeType: 'seedLoser',
        homeRank: '1',
        homeOrder: 'highest',
        awayType: 'seedLoser',
        awayRank: '1',
        awayOrder: 'lowest'
    }).template;
    const teams = [
        { id: 1, name: 'Nasazený 1', liga: 'Test' },
        { id: 3, name: 'Nasazený 2', liga: 'Test' },
        { id: 4, name: 'Nasazený 3', liga: 'Test' },
        { id: 2, name: 'Nasazený 4', liga: 'Test' }
    ];
    const adminPage = renderPlayoffAdminPage({
        template: updated,
        selectedSlot: 'bronze',
        league: 'Test',
        season: 'test-season',
        teams,
        savedSlots: {},
        matches: [],
        csrf: 'test-token'
    });
    assert.match(adminPage, /value="seedLoser" selected>Seed z poražených předchozího kola/);
    assert.deepEqual(presetTemplate('top4').rules.third, {
        home: { type: 'seedLoser', rank: 1, order: 'highest' },
        away: { type: 'seedLoser', rank: 1, order: 'lowest' }
    });
    assert.deepEqual(presetTemplate('top8').rules.third, {
        home: { type: 'seedLoser', rank: 1, order: 'highest' },
        away: { type: 'seedLoser', rank: 1, order: 'lowest' }
    });
    const matches = [
        { id: 101, bo: 7, homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 4, scoreAway: 1 } },
        { id: 102, bo: 7, homeTeamId: 4, awayTeamId: 3, result: { scoreHome: 2, scoreAway: 4 } }
    ];

    const [line] = planPlayoffFill({
        template: updated,
        savedSlots: { sf1: 'series-101', sf2: 'series-102' },
        teams,
        teamsByGroup: { X: teams },
        matches,
        leagueName: 'Test'
    }).filter(item => item.slotId === 'bronze');

    assert.equal(line.action, 'create');
    assert.equal(line.homeId, 4);
    assert.equal(line.homeName, 'Nasazený 3');
    assert.equal(line.awayId, 2);
    assert.equal(line.awayName, 'Nasazený 4');
});

test('playoff editor exposes seeded winners from the previous round', () => {
    const template = {
        columns: [
            { title: 'Semifinále', slots: ['sf1', 'sf2'] },
            { title: 'Finále', slots: ['final', 'bronze'], sideSlot: 'bronze', title2: 'O 3. místo' }
        ],
        rules: {}
    };
    const updated = updateSlot(template, {
        slotId: 'bronze',
        homeType: 'seed',
        homeRank: '1',
        homeOrder: 'highest',
        awayType: 'seed',
        awayRank: '1',
        awayOrder: 'lowest'
    }).template;
    const teams = [
        { id: 1, name: 'Nasazený 1', liga: 'Test' },
        { id: 3, name: 'Nasazený 2', liga: 'Test' },
        { id: 4, name: 'Nasazený 3', liga: 'Test' },
        { id: 2, name: 'Nasazený 4', liga: 'Test' }
    ];
    const adminPage = renderPlayoffAdminPage({
        template: updated,
        selectedSlot: 'bronze',
        league: 'Test',
        season: 'test-season',
        teams,
        savedSlots: {},
        matches: [],
        csrf: 'test-token'
    });
    assert.match(adminPage, /value="seed" selected>Seed z vítězů předchozího kola/);

    const matches = [
        { id: 101, bo: 7, homeTeamId: 1, awayTeamId: 2, result: { scoreHome: 4, scoreAway: 1 } },
        { id: 102, bo: 7, homeTeamId: 4, awayTeamId: 3, result: { scoreHome: 2, scoreAway: 4 } }
    ];
    const [line] = planPlayoffFill({
        template: updated,
        savedSlots: { sf1: 'series-101', sf2: 'series-102' },
        teams,
        teamsByGroup: { X: teams },
        matches,
        leagueName: 'Test'
    }).filter(item => item.slotId === 'bronze');

    assert.equal(line.action, 'create');
    assert.equal(line.homeId, 1);
    assert.equal(line.homeName, 'Nasazený 1');
    assert.equal(line.awayId, 3);
    assert.equal(line.awayName, 'Nasazený 2');
});