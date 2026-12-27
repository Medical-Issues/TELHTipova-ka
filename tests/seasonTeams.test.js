const assert = require('node:assert/strict');
const test = require('node:test');

const { filterActiveTeamsForSeason } = require('../utils/seasonTeams');

test('filters inactive teams and other seasons out of regular-season standings', () => {
    const teams = [
        { id: 1, active: true, season: '26/27', liga: 'TELH' },
        { id: 2, active: false, season: '26/27', liga: 'TELH' },
        { id: 3, active: true, season: '25/26', liga: 'TELH' },
        { id: 4, active: true, season: '26/27', liga: 'MAXA' },
        { id: 5, active: 'true', season: '26/27', liga: 'TELH' }
    ];

    assert.deepEqual(
        filterActiveTeamsForSeason(teams, '26/27', 'TELH').map(team => team.id),
        [1]
    );
});

test('season history also excludes inactive teams while retaining active teams in that season', () => {
    const teams = [
        { id: 1, active: true, season: '25/26', liga: 'TELH' },
        { id: 2, active: false, season: '25/26', liga: 'TELH' },
        { id: 3, active: true, season: '26/27', liga: 'TELH' }
    ];

    assert.deepEqual(
        filterActiveTeamsForSeason(teams, '25/26').map(team => team.id),
        [1]
    );
});