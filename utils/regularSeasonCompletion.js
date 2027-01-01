const { isFriendlyMatch } = require('./matchType');

const FINISH_MODES = new Set(['auto', 'finished', 'inProgress']);

function parseScore(value) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
    if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
    const parsed = Number(value);
    return Number.isInteger(parsed) ? parsed : null;
}

function getRegularSeasonFinishMode(status = {}) {
    if (FINISH_MODES.has(status.regularSeasonFinishMode)) {
        return status.regularSeasonFinishMode;
    }
    if (typeof status.regularSeasonFinished === 'boolean') {
        return status.regularSeasonFinished ? 'finished' : 'inProgress';
    }
    return 'auto';
}

function countCompletedRegularSeasonMatches(matches = [], { season, liga } = {}) {
    const seenMatchIds = new Set();
    let completed = 0;

    (Array.isArray(matches) ? matches : []).forEach(match => {
        if (!match || typeof match !== 'object' || match.isPlayoff || match.isBaraz || match.postponed || isFriendlyMatch(match)) {
            return;
        }
        if (season != null && String(match.season) !== String(season)) return;
        if (liga != null && String(match.liga) !== String(liga)) return;

        const result = match.result && typeof match.result === 'object' ? match.result : match;
        const rawScoreHome = result.scoreHome ?? match.scoreHome;
        const rawScoreAway = result.scoreAway ?? match.scoreAway;
        const scoreHome = parseScore(rawScoreHome);
        const scoreAway = parseScore(rawScoreAway);
        if (scoreHome === null || scoreAway === null) return;

        if (match.id !== undefined && match.id !== null) {
            const id = String(match.id);
            if (seenMatchIds.has(id)) return;
            seenMatchIds.add(id);
        }
        completed += 1;
    });

    return completed;
}

function isRegularSeasonFinished(status = {}, matches = [], { season, liga, maxMatches } = {}) {
    const mode = getRegularSeasonFinishMode(status);
    if (mode === 'finished') return true;
    if (mode === 'inProgress') return false;

    const requiredMatches = Number(maxMatches);
    return Number.isInteger(requiredMatches) && requiredMatches > 0 &&
        countCompletedRegularSeasonMatches(matches, { season, liga }) >= requiredMatches;
}

module.exports = {
    countCompletedRegularSeasonMatches,
    getRegularSeasonFinishMode,
    isRegularSeasonFinished
};