const test = require('node:test');
const assert = require('node:assert/strict');
const { getMatchEditTeamOptions } = require('../utils/matchEditPage');

test('match edit options include the selected season, archived teams, and existing sides', () => {
    const teams = [
        { id: 1, name: 'Current', active: true, season: '2025/2026' },
        { id: 2, name: 'Historic', active: false, season: '2022/2023' },
        { id: 3, name: 'Inactive selected', active: false, season: '2022/2023' },
        { id: 4, name: 'Inactive unrelated', active: false, season: '2022/2023' }
    ];

    const options = getMatchEditTeamOptions(teams, { season: '2022/2023', homeTeamId: 3, awayTeamId: '1' });

    assert.deepEqual(options.map(team => team.id), [1, 2, 3, 4]);
});

test('match edit team options handle matches with no assigned teams', () => {
    assert.deepEqual(getMatchEditTeamOptions([], {}), []);
});