const assert = require('node:assert/strict');
const test = require('node:test');

const {
    requestZoneProbabilityCalculation,
    getZoneProbabilityJob
} = require('../utils/zoneProbabilityService');

test('zone probability calculations run asynchronously and expose completed group results', async () => {
    const season = '2026/27';
    const teams = Array.from({ length: 4 }, (_, index) => ({
        id: index + 1,
        name: `Team ${index + 1}`,
        stats: { [season]: { points: index, matchesPlayed: 0, gf: 0, ga: 0, wins: 0 } },
        _clinchStatus: {}
    }));
    const groups = [{
        group: 'default',
        teams,
        leagueObj: { maxMatches: 8, quarterfinal: 2, playin: 3, relegation: 1 },
        matches: [],
        season,
        liga: 'Test League',
        scores: Object.fromEntries(teams.map(team => [team.id, { gf: 0, ga: 0 }])),
        simulations: 20
    }];

    const firstRequest = requestZoneProbabilityCalculation(groups);
    const duplicateRequest = requestZoneProbabilityCalculation(groups);
    assert.equal(firstRequest.jobId, duplicateRequest.jobId);
    assert.deepEqual(firstRequest.zoneProbabilities, {});

    let job;
    const deadline = Date.now() + 10000;
    do {
        await new Promise(resolve => setTimeout(resolve, 10));
        job = getZoneProbabilityJob(firstRequest.jobId);
    } while (job?.status === 'pending' && Date.now() < deadline);

    assert.equal(job?.status, 'complete');
    assert.deepEqual(Object.keys(job.zoneProbabilities), ['default']);
    assert.deepEqual(Object.keys(job.zoneProbabilities.default).sort(), ['1', '2', '3', '4']);
    for (const probabilities of Object.values(job.zoneProbabilities.default)) {
        assert.ok(Number.isFinite(probabilities.quarterfinal));
        assert.ok(Number.isFinite(probabilities.playin));
        assert.ok(Number.isFinite(probabilities.neutral));
        assert.ok(Number.isFinite(probabilities.relegation));
    }
});

test('unknown zone probability jobs are not exposed', () => {
    assert.equal(getZoneProbabilityJob('missing-job'), null);
});