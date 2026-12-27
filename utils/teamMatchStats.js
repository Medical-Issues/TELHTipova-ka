const { DECIDED_IN, getMatchDecision, getMatchPoints, getWinnerSide } = require('./matchDecision');
const { isFriendlyMatch } = require('./matchType');

function emptyTeamStats() {
    return {
        points: 0,
        matchesPlayed: 0,
        gf: 0,
        ga: 0,
        overallWins: 0,
        overallLosses: 0,
        regulationWins: 0,
        regulationLosses: 0,
        overtimeWins: 0,
        overtimeLosses: 0,
        shootoutWins: 0,
        shootoutLosses: 0,
        overtimeSplitUnavailable: false,
        regulationSplitUnavailable: false
    };
}

function getScore(value) {
    if (value === undefined || value === null || value === '') return null;
    const score = Number(value);
    return Number.isInteger(score) && score >= 0 ? score : null;
}

function calculateTeamMatchStats(matches = [], teams = [], filters = {}) {
    const statsByTeamId = new Map();
    const teamIds = new Set();
    teams.forEach(team => {
        const id = String(team.id ?? team.teamId);
        if (!id || id === 'undefined') return;
        teamIds.add(id);
        if (!statsByTeamId.has(id)) statsByTeamId.set(id, emptyTeamStats());
    });

    (Array.isArray(matches) ? matches : []).forEach(match => {
        if (!match || match.isPlayoff || isFriendlyMatch(match)) return;
        const result = match.result && typeof match.result === 'object' ? match.result : match;
        const hasResult = result === match
            ? match.scoreHome != null || match.scoreAway != null || typeof match.ot === 'boolean' || typeof match.decidedIn === 'string'
            : true;
        if (!hasResult) return;
        if (filters.season != null && String(match.season) !== String(filters.season)) return;
        if (filters.liga != null && String(match.liga) !== String(filters.liga)) return;

        const homeId = String(match.homeTeamId);
        const awayId = String(match.awayTeamId);
        if (!teamIds.has(homeId) || !teamIds.has(awayId)) return;

        const homeStats = statsByTeamId.get(homeId);
        const awayStats = statsByTeamId.get(awayId);
        const homeGoals = getScore(result.scoreHome ?? match.scoreHome);
        const awayGoals = getScore(result.scoreAway ?? match.scoreAway);
        const decision = getMatchDecision(match);

        if (decision.overtimeSplitUnavailable) {
            homeStats.overtimeSplitUnavailable = true;
            awayStats.overtimeSplitUnavailable = true;
            if (result.ot !== true && match.ot !== true) {
                homeStats.regulationSplitUnavailable = true;
                awayStats.regulationSplitUnavailable = true;
            }
        }

        if (homeGoals === null || awayGoals === null) {
            homeStats.regulationSplitUnavailable = true;
            awayStats.regulationSplitUnavailable = true;
            homeStats.overtimeSplitUnavailable = true;
            awayStats.overtimeSplitUnavailable = true;
            return;
        }

        const homePoints = getMatchPoints(match, true);
        const awayPoints = getMatchPoints(match, false);
        if (!homePoints || !awayPoints) {
            homeStats.overtimeSplitUnavailable = true;
            awayStats.overtimeSplitUnavailable = true;
            if (decision.decidedIn !== DECIDED_IN.OT && decision.decidedIn !== DECIDED_IN.SO) {
                homeStats.regulationSplitUnavailable = true;
                awayStats.regulationSplitUnavailable = true;
            }
            return;
        }

        homeStats.matchesPlayed++;
        awayStats.matchesPlayed++;
        homeStats.points += homePoints.points;
        awayStats.points += awayPoints.points;
        homeStats.gf += homeGoals;
        homeStats.ga += awayGoals;
        awayStats.gf += awayGoals;
        awayStats.ga += homeGoals;

        const winner = getWinnerSide(result, homeGoals, awayGoals);
        if (!winner) return;

        const winnerStats = winner === 'home' ? homeStats : awayStats;
        const loserStats = winner === 'home' ? awayStats : homeStats;
        winnerStats.overallWins++;
        loserStats.overallLosses++;
        if (decision.decidedIn === DECIDED_IN.REG) {
            winnerStats.regulationWins++;
            loserStats.regulationLosses++;
        } else if (decision.decidedIn === DECIDED_IN.OT) {
            winnerStats.overtimeWins++;
            loserStats.overtimeLosses++;
        } else if (decision.decidedIn === DECIDED_IN.SO) {
            winnerStats.shootoutWins++;
            loserStats.shootoutLosses++;
        }
    });

    const result = {};
    statsByTeamId.forEach((stats, id) => {
        const regulationWins = stats.regulationSplitUnavailable ? null : stats.regulationWins;
        const regulationLosses = stats.regulationSplitUnavailable ? null : stats.regulationLosses;
        const overtimeWins = stats.overtimeSplitUnavailable ? null : stats.overtimeWins;
        const overtimeLosses = stats.overtimeSplitUnavailable ? null : stats.overtimeLosses;
        const shootoutWins = stats.overtimeSplitUnavailable ? null : stats.shootoutWins;
        const shootoutLosses = stats.overtimeSplitUnavailable ? null : stats.shootoutLosses;
        result[id] = {
            points: stats.points,
            matchesPlayed: stats.matchesPlayed,
            gf: stats.gf,
            ga: stats.ga,
            overallWins: stats.overallWins,
            overallLosses: stats.overallLosses,
            regulationWins,
            regulationLosses,
            overtimeWins,
            overtimeLosses,
            shootoutWins,
            shootoutLosses,
            wins: regulationWins,
            losses: regulationLosses,
            otWins: overtimeWins,
            otLosses: overtimeLosses,
            soWins: shootoutWins,
            soLosses: shootoutLosses,
            overtimeSplitUnavailable: stats.overtimeSplitUnavailable
        };
    });
    return result;
}

function mergeCalculatedTeamStats(existingStats = {}, calculatedStats = {}) {
    return { ...existingStats, ...calculatedStats };
}

module.exports = { calculateTeamMatchStats, mergeCalculatedTeamStats };