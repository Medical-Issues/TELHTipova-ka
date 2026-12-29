const assert = require('node:assert/strict');
const test = require('node:test');

const {
    requestZoneProbabilityCalculation,
    getZoneProbabilityJob,
    retryZoneProbabilityCalculation
} = require('../utils/zoneProbabilityService');
const { calculateZoneProbabilities } = require('../utils/zoneProbability');

test('zone probability calculations run asynchronously and expose completed group results', async () => {
    const season = '2026/27';
    const teams = Array.from({ length: 4 }, (_, index) => ({
        id: index + 1,
        name: `Team ${index + 1}`,
        stats: { [season]: { points: index, matchesPlayed: 0, gf: 0, ga: 0, wins: 0 } },
        _clinchStatus: index === 0 ? {
            minRank: 1,
            maxRank: 3,
            clinchedQF: false,
            clinchedPlayin: false,
            clinchedRelegation: false,
            clinchedNeutral: true,
            scenarioAnalysis: { status: 'incomplete' }
        } : {}
    }));
    const groups = [{
        group: 'default',
        teams,
        leagueObj: { maxMatches: 8, quarterfinal: 1, playin: 2, relegation: 1 },
        matches: [],
        season,
        liga: 'Test League',
        clinchMode: 'cascade',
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
    assert.equal(job.zoneProbabilities.default['1'].relegation, 0);
    assert.equal(job.zoneProbabilities.default['1'].possibleZones.quarterfinal, true);
    assert.equal(job.zoneProbabilities.default['1'].possibleZones.playin, true);
    assert.equal(job.zoneProbabilities.default['1'].possibleZones.neutral, true);
    assert.equal(job.zoneProbabilities.default['1'].possibleZones.relegation, false);
    assert.equal(job.zoneProbabilities.default['1'].zoneSlots.neutral, 1);
    for (const probabilities of Object.values(job.zoneProbabilities.default)) {
        assert.ok(Number.isFinite(probabilities.quarterfinal));
        assert.ok(Number.isFinite(probabilities.playin));
        assert.ok(Number.isFinite(probabilities.neutral));
        assert.ok(Number.isFinite(probabilities.relegation));
        for (const zone of ['quarterfinal', 'playin', 'neutral', 'relegation']) {
            assert.equal(typeof probabilities.sampledZones[zone], 'boolean');
            assert.equal(typeof probabilities.possibleZones[zone], 'boolean');
        }
    }
});

test('a team clinched in the neutral zone cannot be shown as possibly relegated', () => {
    const season = 'neutral-clinch-regression';
    const teams = Array.from({ length: 6 }, (_, index) => ({
        id: index + 1,
        name: `Team ${index + 1}`,
        stats: { [season]: { points: (6 - index) * 10, matchesPlayed: 0, gf: 0, ga: 0, wins: 0 } },
        _clinchStatus: index === 4 ? { clinchedNeutral: true } : {}
    }));
    const result = calculateZoneProbabilities(
        teams,
        { maxMatches: 8, quarterfinal: 2, playin: 4, relegation: 1 },
        [],
        season,
        'Neutral Clinch Test',
        Object.fromEntries(teams.map(team => [team.id, { gf: 0, ga: 0 }])),
        { simulations: 20 }
    );

    const vsetinLikeTeam = result.get(5);
    assert.equal(vsetinLikeTeam.neutral, 100);
    assert.equal(vsetinLikeTeam.relegation, 0);
    assert.equal(vsetinLikeTeam.possibleZones.relegation, false);
});

test('cascade neutral clinch removes relegation without hiding possible advancement zones', () => {
    const season = 'cascade-neutral-safety';
    const teams = Array.from({ length: 4 }, (_, index) => ({
        id: index + 1,
        name: `Team ${index + 1}`,
        stats: { [season]: { points: (4 - index) * 10, matchesPlayed: 0, gf: 0, ga: 0, wins: 0 } },
        ...(index === 0 ? {
            _clinchStatus: {
                minRank: 1,
                maxRank: 3,
                clinchedQF: false,
                clinchedPlayin: false,
                clinchedRelegation: false,
                clinchedNeutral: true,
                scenarioAnalysis: { status: 'incomplete' }
            }
        } : {})
    }));
    const result = calculateZoneProbabilities(
        teams,
        { maxMatches: 8, quarterfinal: 1, playin: 2, relegation: 1 },
        [],
        season,
        'Cascade Neutral Test',
        Object.fromEntries(teams.map(team => [team.id, { gf: 0, ga: 0 }])),
        { simulations: 20, clinchMode: 'cascade' }
    );

    const safelyClinchedTeam = result.get(1);
    assert.equal(safelyClinchedTeam.relegation, 0);
    assert.equal(safelyClinchedTeam.possibleZones.quarterfinal, true);
    assert.equal(safelyClinchedTeam.possibleZones.playin, true);
    assert.equal(safelyClinchedTeam.possibleZones.neutral, true);
    assert.equal(safelyClinchedTeam.possibleZones.relegation, false);
});

test('unknown zone probability jobs are not exposed', () => {
    assert.equal(getZoneProbabilityJob('missing-job'), null);
});

test('failed zone probability jobs can be retried up to the configured limit', async () => {
    const { jobId } = requestZoneProbabilityCalculation([{
        group: 'invalid-input',
        teams: null,
        leagueObj: {},
        matches: [],
        season: 'retry-regression',
        liga: 'Retry Test',
        scores: {},
        simulations: 1
    }]);

    const waitForFailure = async () => {
        const deadline = Date.now() + 5000;
        let job;
        do {
            await new Promise(resolve => setTimeout(resolve, 10));
            job = getZoneProbabilityJob(jobId);
        } while (job?.status === 'pending' && Date.now() < deadline);
        assert.equal(job?.status, 'failed');
    };

    await waitForFailure();
    for (let attempt = 1; attempt <= 3; attempt++) {
        const retry = retryZoneProbabilityCalculation(jobId);
        assert.equal(retry.status, 'pending');
        assert.equal(retry.canRetry, attempt < 3);
        await waitForFailure();
    }

    assert.deepEqual(retryZoneProbabilityCalculation(jobId), { status: 'failed', canRetry: false });
});