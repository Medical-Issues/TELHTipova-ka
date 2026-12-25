const { FRIENDLY_LEAGUE_NAME, isFriendlyMatch } = require('./matchType');

const DEFAULT_MATCH_WINDOW_MS = 2 * 60 * 60 * 1000;
const pragueDateTimeFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Prague',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
});

function parseMatchDateTime(value) {
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.getTime();
    }
    if (typeof value !== 'string' || !value.trim()) return null;

    const rawValue = value.trim();
    if (/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(rawValue)) {
        const timestamp = new Date(rawValue).getTime();
        return Number.isNaN(timestamp) ? null : timestamp;
    }

    const parts = rawValue.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/);
    if (!parts) {
        const timestamp = new Date(rawValue).getTime();
        return Number.isNaN(timestamp) ? null : timestamp;
    }

    const [, year, month, day, hour, minute, second = '0', fraction = '0'] = parts;
    const milliseconds = Number(fraction.padEnd(3, '0'));
    const wallClock = Date.UTC(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second),
        milliseconds
    );
    const dateCheck = new Date(wallClock);
    if (dateCheck.getUTCFullYear() !== Number(year) ||
        dateCheck.getUTCMonth() !== Number(month) - 1 ||
        dateCheck.getUTCDate() !== Number(day) ||
        Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) {
        return null;
    }

    let timestamp = wallClock;
    for (let attempt = 0; attempt < 3; attempt++) {
        const zonedParts = Object.fromEntries(pragueDateTimeFormatter
            .formatToParts(new Date(timestamp))
            .filter(part => part.type !== 'literal')
            .map(part => [part.type, Number(part.value)]));
        const representedWallClock = Date.UTC(
            zonedParts.year,
            zonedParts.month - 1,
            zonedParts.day,
            zonedParts.hour,
            zonedParts.minute,
            zonedParts.second,
            milliseconds
        );
        const correction = wallClock - representedWallClock;
        timestamp += correction;
        if (correction === 0) break;
    }
    return timestamp;
}

function getAutomaticDefaultLeague(matches, allowedLeagues, options = {}) {
    const allowed = Array.isArray(allowedLeagues) ? allowedLeagues : [];
    const eligibleLeagues = allowed.filter(league => league && league !== FRIENDLY_LEAGUE_NAME);
    if (!eligibleLeagues.length) return null;

    const allowedOrder = new Map(eligibleLeagues.map((league, index) => [league, index]));
    const now = options.now instanceof Date ? options.now.getTime() : Number(options.now ?? Date.now());
    if (!Number.isFinite(now)) return null;

    const upcoming = (Array.isArray(matches) ? matches : [])
        .filter(match => match &&
            String(match.season) === String(options.season) &&
            allowedOrder.has(match.liga) &&
            !isFriendlyMatch(match) &&
            !match.result &&
            !match.postponed &&
            match.homeTeamId != null &&
            match.awayTeamId != null)
        .map(match => ({ league: match.liga, time: parseMatchDateTime(match.datetime ?? match.date) }))
        .filter(match => match.time !== null && match.time > now)
        .sort((a, b) => a.time - b.time || allowedOrder.get(a.league) - allowedOrder.get(b.league));

    if (!upcoming.length) return null;

    const earliestTime = upcoming[0].time;
    const windowMs = Number.isFinite(options.windowMs) && options.windowMs >= 0
        ? options.windowMs
        : DEFAULT_MATCH_WINDOW_MS;
    const matchesByLeague = new Map();
    upcoming
        .filter(match => match.time - earliestTime <= windowMs)
        .forEach(match => {
            const current = matchesByLeague.get(match.league) || { count: 0, nearestTime: match.time };
            current.count++;
            current.nearestTime = Math.min(current.nearestTime, match.time);
            matchesByLeague.set(match.league, current);
        });

    return [...matchesByLeague.entries()]
        .sort(([leagueA, statsA], [leagueB, statsB]) =>
            statsB.count - statsA.count ||
            statsA.nearestTime - statsB.nearestTime ||
            allowedOrder.get(leagueA) - allowedOrder.get(leagueB)
        )[0][0];
}

function resolveDefaultLeague(configuredLeague, allowedLeagues, matches, options = {}) {
    const allowed = Array.isArray(allowedLeagues) ? allowedLeagues : [];
    if (configuredLeague && allowed.includes(configuredLeague)) return configuredLeague;

    return getAutomaticDefaultLeague(matches, allowed, options) ||
        allowed.find(league => league !== FRIENDLY_LEAGUE_NAME) ||
        allowed[0] ||
        '';
}

module.exports = {
    DEFAULT_MATCH_WINDOW_MS,
    getAutomaticDefaultLeague,
    parseMatchDateTime,
    resolveDefaultLeague
};