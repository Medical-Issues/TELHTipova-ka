const { parentPort } = require('worker_threads');
const { calculateZoneProbabilities } = require('./zoneProbability');

parentPort.on('message', ({ jobId, groups }) => {
    try {
        const zoneProbabilities = {};
        for (const group of groups) {
            const probabilities = calculateZoneProbabilities(
                group.teams,
                group.leagueObj,
                group.matches,
                group.season,
                group.liga,
                group.scores,
                { simulations: group.simulations, clinchMode: group.clinchMode }
            );
            zoneProbabilities[group.group] = Object.fromEntries(probabilities);
        }
        parentPort.postMessage({ jobId, status: 'complete', zoneProbabilities });
    } catch (error) {
        parentPort.postMessage({ jobId, status: 'failed', error: error.message });
    }
});