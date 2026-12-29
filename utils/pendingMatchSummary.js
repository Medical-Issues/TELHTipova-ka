function summarizePendingMatches(matches, tips, { nowPrague, toPragueDateTime } = {}) {
    const tippedMatchIds = new Set((Array.isArray(tips) ? tips : [])
        .filter(tip => tip?.matchId !== undefined && tip?.matchId !== null)
        .map(tip => String(tip.matchId)));

    const availableMatches = (Array.isArray(matches) ? matches : [])
        .filter(match => match && !match.result && !match.postponed && match.locked !== true)
        .map(match => ({
            match,
            start: typeof toPragueDateTime === 'function'
                ? toPragueDateTime(match.datetime || match.date)
                : null
        }))
        .filter(({ start }) => !start || !nowPrague || start > nowPrague)
        .sort((a, b) => {
            if (!a.start) return b.start ? 1 : 0;
            if (!b.start) return -1;
            return a.start.localeCompare(b.start);
        });

    const pendingMatches = availableMatches
        .filter(({ match }) => !tippedMatchIds.has(String(match.id)));
    const nextPending = pendingMatches[0] || null;

    return {
        availableCount: availableMatches.length,
        pendingCount: pendingMatches.length,
        nextMatch: nextPending?.match || null,
        nextMatchStart: nextPending?.start || null
    };
}

module.exports = { summarizePendingMatches };