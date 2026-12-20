const FRIENDLY_LEAGUE_NAME = 'Přátelský zápas';

function isFriendlyMatch(match) {
    if (!match || typeof match !== 'object') return false;
    if (match.isFriendly === true) return true;

    const leagueName = String(match.liga || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim()
        .toLowerCase();
    return leagueName === FRIENDLY_LEAGUE_NAME
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

function isVisibleFriendlyMatch(match, publicTeamIds) {
    if (!isFriendlyMatch(match) || !(publicTeamIds instanceof Set)) return false;
    if (match.homeTeamId == null || match.awayTeamId == null) return false;

    return publicTeamIds.has(String(match.homeTeamId)) &&
        publicTeamIds.has(String(match.awayTeamId));
}

function ensureFriendlyLeagueEnabled(leagues) {
    const leagueNames = Array.isArray(leagues) ? leagues : [];
    return [...new Set([...leagueNames, FRIENDLY_LEAGUE_NAME])];
}

module.exports = { FRIENDLY_LEAGUE_NAME, isFriendlyMatch, isVisibleFriendlyMatch, ensureFriendlyLeagueEnabled };