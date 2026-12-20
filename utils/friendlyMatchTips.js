const { FRIENDLY_LEAGUE_NAME, isFriendlyMatch } = require('./matchType');

function getFriendlyMatchTipPoints(match, tip) {
    const validSides = ['home', 'away'];
    if (!validSides.includes(tip?.winner) || !validSides.includes(match?.result?.winner)) return null;

    const evaluatedWinner = match.result.sideSwap === true
        ? (tip.winner === 'home' ? 'away' : 'home')
        : tip.winner;
    return evaluatedWinner === match.result.winner ? 1 : 0;
}

function getFriendlyMatchTip(user, match, season = match?.season, legacyLeague = match?.liga) {
    if (!user || !match) return null;

    const matchId = String(match.id);
    const friendlyTips = user.tips?.[season]?.[FRIENDLY_LEAGUE_NAME];
    const friendlyTip = Array.isArray(friendlyTips)
        ? friendlyTips.find(tip => String(tip.matchId) === matchId)
        : null;
    if (friendlyTip) return friendlyTip;

    const legacyTips = user.tips?.[season]?.[legacyLeague];
    return Array.isArray(legacyTips)
        ? legacyTips.find(tip => String(tip.matchId) === matchId) || null
        : null;
}

function getFriendlyMatchTipScores(match, users, season, liga) {
    if (!Array.isArray(users)) return [];

    return users.flatMap(user => {
        if (!user?.username) return [];
        const tip = getFriendlyMatchTip(user, match, season, liga);
        const points = getFriendlyMatchTipPoints(match, tip);
        return points === null ? [] : [{ username: user.username, points }];
    });
}

function getFriendlyMatchTipLeaderboard(matches, users, season, liga) {
    if (!Array.isArray(matches) || !Array.isArray(users)) return [];

    const friendlyMatches = matches.filter(match =>
        String(match?.season) === String(season) &&
        isFriendlyMatch(match)
    );

    return users.flatMap(user => {
        if (!user?.username || user.username.toLowerCase() === 'admin') return [];

        let points = 0;
        let evaluated = 0;
        let hasFriendlyTips = false;
        friendlyMatches.forEach(match => {
            const tip = getFriendlyMatchTip(user, match, season);
            if (!tip) return;
            hasFriendlyTips = true;
            const tipPoints = getFriendlyMatchTipPoints(match, tip);
            if (tipPoints === null) return;
            points += tipPoints;
            evaluated++;
        });

        return hasFriendlyTips
            ? [{ username: user.username, points, evaluated }]
            : [];
    }).sort((a, b) => b.points - a.points || a.username.localeCompare(b.username, 'cs'));
}

module.exports = {
    getFriendlyMatchTip,
    getFriendlyMatchTipPoints,
    getFriendlyMatchTipScores,
    getFriendlyMatchTipLeaderboard
};