function getMatchEditTeamOptions(teams = [], match = {}, season = match.season) {
    const selectedTeamIds = new Set([match.homeTeamId, match.awayTeamId]
        .filter(id => id !== undefined && id !== null)
        .map(String));

    return teams.filter(team => String(team.season ?? '') === String(season ?? '') || selectedTeamIds.has(String(team.id)));
}

module.exports = { getMatchEditTeamOptions };