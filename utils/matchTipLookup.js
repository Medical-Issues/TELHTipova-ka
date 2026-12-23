const { isFriendlyMatch } = require('./matchType');
const { getFriendlyMatchTip } = require('./friendlyMatchTips');

function getUserTipForMatch(user, match) {
    if (!user || !match || match.id == null) return null;

    if (isFriendlyMatch(match)) {
        return getFriendlyMatchTip(user, match);
    }

    const tips = user?.tips?.[match?.season]?.[match?.liga] || [];
    return Array.isArray(tips)
        ? tips.find(tip => tip?.matchId != null && Number(tip.matchId) === Number(match.id)) || null
        : null;
}

module.exports = { getUserTipForMatch };