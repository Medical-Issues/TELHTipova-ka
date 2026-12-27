function filterActiveTeamsForSeason(teams, season, liga) {
    if (!Array.isArray(teams) || season == null || String(season).trim() === '') return [];

    const selectedSeason = String(season);
    const selectedLeague = liga == null ? null : String(liga);

    return teams.filter(team =>
        team?.active === true &&
        String(team.season ?? '') === selectedSeason &&
        (selectedLeague === null || String(team.liga ?? '') === selectedLeague)
    );
}

module.exports = { filterActiveTeamsForSeason };