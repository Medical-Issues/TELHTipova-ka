function hasExistingMatchResult(match) {
    if (!match || typeof match !== 'object') return false;
    if (match.result) return true;

    return Array.isArray(match.playedMatches) && match.playedMatches.some(game =>
        game && game.scoreHome != null && game.scoreAway != null
    );
}

function buildAdminMatchRedirect(match, shouldFocusMatch = false) {
    const url = `/admin?liga=${encodeURIComponent(match.liga || '')}&season=${encodeURIComponent(match.season || '')}`;
    return shouldFocusMatch ? `${url}#match-${match.id}` : url;
}

module.exports = { buildAdminMatchRedirect, hasExistingMatchResult };