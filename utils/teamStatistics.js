const {
    getMatchDecision,
    getMatchPoints,
    getWinnerSide,
    getMatchDecisionLabel,
    isLegacyNonRegulation
} = require('./matchDecision');
const { isFriendlyMatch } = require('./matchType');

const MAX_RECENT_MATCHES = 10;
const MAX_HEAD_TO_HEAD_TEAMS = 20;

function getContextKey(season, liga) {
    return `${String(season ?? '')}\u0000${String(liga ?? '')}`;
}

function parseScore(value) {
    if (value === undefined || value === null || value === '') return null;
    const score = Number(value);
    return Number.isInteger(score) && score >= 0 ? score : null;
}

function matchScores(source) {
    const result = source?.result && typeof source.result === 'object' ? source.result : source || {};
    const scoreHome = parseScore(result.scoreHome ?? source?.scoreHome);
    const scoreAway = parseScore(result.scoreAway ?? source?.scoreAway);
    return scoreHome === null || scoreAway === null ? null : { scoreHome, scoreAway, result };
}

function getTimestamp(value) {
    if (!value) return null;
    const timestamp = new Date(value).getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
}

function createGameRecord(match, game, index = null) {
    const scores = matchScores(game);
    if (!scores) return null;

    const isHomeWinner = getWinnerSide(scores.result, scores.scoreHome, scores.scoreAway);
    const decision = getMatchDecision(game);
    const isSeriesGame = index !== null;
    const sideSwap = isSeriesGame && game.sideSwap === true;
    const date = game.datetime || game.date || match.datetime || match.date || null;

    return {
        id: isSeriesGame ? `${match.id ?? 'series'}-${index + 1}` : match.id,
        parentId: match.id,
        season: match.season,
        liga: match.liga,
        homeTeamId: sideSwap ? match.awayTeamId : match.homeTeamId,
        awayTeamId: sideSwap ? match.homeTeamId : match.awayTeamId,
        scoreHome: scores.scoreHome,
        scoreAway: scores.scoreAway,
        result: scores.result,
        decisionSource: game,
        date,
        timestamp: getTimestamp(date),
        isPlayoff: match.isPlayoff === true,
        bo: match.isPlayoff === true ? (Number(match.bo) || 1) : null,
        winnerSide: isHomeWinner,
        decision,
        decisionLabel: getMatchDecisionLabel(game),
        isSeriesGame
    };
}

function collectTeamGames(matches = [], { season, liga } = {}) {
    const games = [];
    const scheduled = [];

    (Array.isArray(matches) ? matches : []).forEach(match => {
        if (!match || isFriendlyMatch(match) ||
            (season != null && String(match.season) !== String(season)) ||
            (liga != null && String(match.liga) !== String(liga))) return;

        const hasSeriesGames = match.isPlayoff === true && Array.isArray(match.playedMatches);
        if (hasSeriesGames && match.playedMatches.length > 0 && Number(match.bo) > 1) {
            match.playedMatches.forEach((game, index) => {
                const record = createGameRecord(match, game, index);
                if (record) games.push(record);
            });
            return;
        }

        const record = createGameRecord(match, match);
        if (record) {
            games.push(record);
            return;
        }

        const result = match.result && typeof match.result === 'object' ? match.result : match;
        const hasResultScore = ['scoreHome', 'scoreAway'].some(key => result[key] !== undefined && result[key] !== null && result[key] !== '');
        if (hasResultScore || match.playedMatches?.length) return;
        const timestamp = getTimestamp(match.datetime || match.date);
        if (timestamp === null) return;
        scheduled.push({
            id: match.id,
            homeTeamId: match.homeTeamId,
            awayTeamId: match.awayTeamId,
            date: match.datetime || match.date,
            timestamp,
            isPlayoff: match.isPlayoff === true,
            bo: match.isPlayoff === true ? (Number(match.bo) || 1) : null,
            postponed: match.postponed === true,
            status: typeof match.status === 'string' ? match.status : ''
        });
    });

    return { games, scheduled };
}

function emptyStats() {
    return {
        points: 0,
        matchesPlayed: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        gf: 0,
        ga: 0,
        gfPerGame: null,
        gaPerGame: null,
        decisionDataAvailable: false,
        regulationMatches: 0,
        regulationWins: 0,
        regulationLosses: 0,
        nonRegulationMatches: 0,
        nonRegulationWins: 0,
        nonRegulationLosses: 0,
        nonRegulationRecordUnavailable: false,
        overtimeWins: 0,
        overtimeLosses: 0,
        shootoutWins: 0,
        shootoutLosses: 0,
        legacyOvertimeWins: 0,
        legacyOvertimeLosses: 0,
        legacyOvertimeMatches: 0,
        legacyOvertimeSplitUnavailable: false,
        overtimeSplitUnavailable: false,
        overtimeRecordUnavailable: false,
        shootoutRecordUnavailable: false,
        knownOvertimeMatches: 0,
        knownShootoutMatches: 0,
        regulationSplitUnavailable: false,
        resultUnavailable: false,
        pointsUnavailable: false
    };
}

function getGamesForScope(games, teamId, scope) {
    const teamGames = games.filter(game =>
        String(game.homeTeamId) === String(teamId) || String(game.awayTeamId) === String(teamId)
    );
    if (scope === 'home') return teamGames.filter(game => String(game.homeTeamId) === String(teamId));
    if (scope === 'away') return teamGames.filter(game => String(game.awayTeamId) === String(teamId));
    return teamGames;
}

function calculateStats(games, teamIdsOrMap) {
    const stats = emptyStats();

    games.forEach(game => {
        const teamIds = teamIdsOrMap instanceof Map
            ? (teamIdsOrMap.get(getContextKey(game.season, game.liga)) || new Set())
            : new Set((teamIdsOrMap instanceof Set ? [...teamIdsOrMap] : Array.isArray(teamIdsOrMap) ? teamIdsOrMap : [teamIdsOrMap]).map(String));
        const homeIsTeam = teamIds.has(String(game.homeTeamId));
        const awayIsTeam = teamIds.has(String(game.awayTeamId));
        if (homeIsTeam === awayIsTeam) return;

        const isHome = homeIsTeam;
        const ownScore = isHome ? game.scoreHome : game.scoreAway;
        const opponentScore = isHome ? game.scoreAway : game.scoreHome;
        const points = getMatchPoints(game.decisionSource || game, isHome);
        const winner = game.winnerSide;
        const legacyOvertime = game.decision.overtimeSplitUnavailable &&
            isLegacyNonRegulation(game.decisionSource || game);
        if (legacyOvertime) stats.legacyOvertimeMatches++;

        stats.matchesPlayed++;
        stats.gf += ownScore;
        stats.ga += opponentScore;

        if (points) stats.points += points.points;
        else stats.pointsUnavailable = true;

        if (winner === (isHome ? 'home' : 'away')) stats.wins++;
        else if (winner === (isHome ? 'away' : 'home')) stats.losses++;
        else if (!game.decision.overtimeSplitUnavailable && game.decision.decidedIn !== 'OT' && game.decision.decidedIn !== 'SO') stats.draws++;
        else {
            stats.resultUnavailable = true;
            stats.overtimeSplitUnavailable = true;
        }

        if (game.decision.overtimeSplitUnavailable) {
            stats.overtimeSplitUnavailable = true;
            if (legacyOvertime) {
                stats.decisionDataAvailable = true;
                stats.nonRegulationMatches++;
                stats.overtimeRecordUnavailable = true;
                stats.shootoutRecordUnavailable = true;
                if (winner === (isHome ? 'home' : 'away')) {
                    stats.legacyOvertimeWins++;
                    stats.nonRegulationWins++;
                } else if (winner === (isHome ? 'away' : 'home')) {
                    stats.legacyOvertimeLosses++;
                    stats.nonRegulationLosses++;
                } else {
                    stats.legacyOvertimeSplitUnavailable = true;
                    stats.nonRegulationRecordUnavailable = true;
                }
            } else {
                stats.regulationSplitUnavailable = true;
                stats.overtimeRecordUnavailable = true;
                stats.shootoutRecordUnavailable = true;
                stats.legacyOvertimeSplitUnavailable = true;
                stats.nonRegulationRecordUnavailable = true;
            }
        } else if (game.decision.decidedIn === 'REG') {
            stats.decisionDataAvailable = true;
            stats.regulationMatches++;
            if (winner === (isHome ? 'home' : 'away')) stats.regulationWins++;
            else if (winner === (isHome ? 'away' : 'home')) stats.regulationLosses++;
        } else if (game.decision.decidedIn === 'OT') {
            stats.decisionDataAvailable = true;
            stats.nonRegulationMatches++;
            if (winner === (isHome ? 'home' : 'away')) {
                stats.overtimeWins++;
                stats.nonRegulationWins++;
                stats.knownOvertimeMatches++;
            } else if (winner === (isHome ? 'away' : 'home')) {
                stats.overtimeLosses++;
                stats.nonRegulationLosses++;
                stats.knownOvertimeMatches++;
            } else {
                stats.overtimeRecordUnavailable = true;
                stats.nonRegulationRecordUnavailable = true;
            }
        } else if (game.decision.decidedIn === 'SO') {
            stats.decisionDataAvailable = true;
            stats.nonRegulationMatches++;
            if (winner === (isHome ? 'home' : 'away')) {
                stats.shootoutWins++;
                stats.nonRegulationWins++;
                stats.knownShootoutMatches++;
            } else if (winner === (isHome ? 'away' : 'home')) {
                stats.shootoutLosses++;
                stats.nonRegulationLosses++;
                stats.knownShootoutMatches++;
            } else {
                stats.shootoutRecordUnavailable = true;
                stats.nonRegulationRecordUnavailable = true;
            }
        } else {
            stats.overtimeSplitUnavailable = true;
            stats.regulationSplitUnavailable = true;
            stats.overtimeRecordUnavailable = true;
            stats.shootoutRecordUnavailable = true;
            stats.legacyOvertimeSplitUnavailable = true;
            stats.nonRegulationRecordUnavailable = true;
        }
    });

    if (stats.pointsUnavailable) stats.points = null;
    if (stats.resultUnavailable) {
        stats.wins = null;
        stats.losses = null;
    }
    if (stats.regulationSplitUnavailable) {
        stats.regulationWins = null;
        stats.regulationLosses = null;
    }
    if (stats.overtimeRecordUnavailable && stats.knownOvertimeMatches === 0) {
        stats.overtimeWins = null;
        stats.overtimeLosses = null;
    }
    if (stats.shootoutRecordUnavailable && stats.knownShootoutMatches === 0) {
        stats.shootoutWins = null;
        stats.shootoutLosses = null;
    }

    stats.goalDiff = stats.gf - stats.ga;
    stats.gfPerGame = stats.matchesPlayed > 0
        ? Number((stats.gf / stats.matchesPlayed).toFixed(2))
        : null;
    stats.gaPerGame = stats.matchesPlayed > 0
        ? Number((stats.ga / stats.matchesPlayed).toFixed(2))
        : null;
    stats.winRate = stats.matchesPlayed > 0 && stats.wins !== null
        ? Number(((stats.wins / stats.matchesPlayed) * 100).toFixed(1))
        : null;
    stats.pointsPerGame = stats.matchesPlayed > 0 && stats.points !== null
        ? Number((stats.points / stats.matchesPlayed).toFixed(2))
        : null;
    return stats;
}

function normalizeTeamName(name) {
    return String(name || '').trim().toLocaleLowerCase('cs-CZ');
}

function getTeamId(team) {
    const id = team?.id ?? team?.teamId;
    return id == null ? '' : String(id);
}

function getExcludedPairKey(firstId, secondId) {
    return [String(firstId), String(secondId)].sort().join('|');
}

function getLinkedTeamRecords(team, allTeams, teamLinks = [], teamLinkExclusions = []) {
    const teamId = getTeamId(team);
    const teams = Array.isArray(allTeams) ? allTeams : [];
    const linkedIds = new Set(teamId ? [teamId] : []);
    const links = Array.isArray(teamLinks) ? teamLinks : [];
    const excludedPairs = new Set((Array.isArray(teamLinkExclusions) ? teamLinkExclusions : [])
        .map(exclusion => (exclusion.teamIds || []).map(String))
        .filter(ids => ids.length >= 2)
        .map(ids => getExcludedPairKey(ids[0], ids[1])));

    let updated = true;
    while (updated) {
        updated = false;
        links.forEach(link => {
            const ids = (link.teamIds || []).map(String).filter(Boolean);
            if (ids.some(id => linkedIds.has(id))) {
                ids.forEach(id => {
                    if (!linkedIds.has(id)) {
                        linkedIds.add(id);
                        updated = true;
                    }
                });
            }
        });

        const sourceNames = new Set(teams
            .filter(candidate => linkedIds.has(getTeamId(candidate)))
            .map(candidate => normalizeTeamName(candidate.name))
            .filter(Boolean));
        teams.forEach(candidate => {
            const candidateId = getTeamId(candidate);
            const candidateName = normalizeTeamName(candidate.name);
            if (!candidateId || !candidateName || !sourceNames.has(candidateName) || linkedIds.has(candidateId)) return;
            const isExcluded = teams.some(source =>
                linkedIds.has(getTeamId(source)) &&
                normalizeTeamName(source.name) === candidateName &&
                excludedPairs.has(getExcludedPairKey(getTeamId(source), candidateId))
            );
            if (!isExcluded) {
                linkedIds.add(candidateId);
                updated = true;
            }
        });
    }

    return teams.filter(candidate => linkedIds.has(getTeamId(candidate)));
}

function buildHistoricalAggregate(matches, records) {
    const teamsByContext = new Map();
    (Array.isArray(records) ? records : []).forEach(team => {
        const key = getContextKey(team.season, team.liga);
        if (!teamsByContext.has(key)) teamsByContext.set(key, { season: team.season, liga: team.liga, ids: new Set() });
        const id = getTeamId(team);
        if (id) teamsByContext.get(key).ids.add(id);
    });

    const { games } = collectTeamGames(matches);
    const aggregateGames = games.filter(game => {
        const ids = teamsByContext.get(getContextKey(game.season, game.liga))?.ids || new Set();
        return ids.has(String(game.homeTeamId)) !== ids.has(String(game.awayTeamId));
    });
    const stats = calculateStats(aggregateGames, new Map([...teamsByContext].map(([key, context]) => [key, context.ids])));
    const seasonBreakdown = [...teamsByContext.entries()]
        .map(([key, context]) => {
            const contextGames = aggregateGames.filter(game => getContextKey(game.season, game.liga) === key);
            return {
                season: String(context.season ?? ''),
                liga: String(context.liga ?? ''),
                ...calculateStats(contextGames, new Map([[key, context.ids]]))
            };
        })
        .sort((a, b) => b.season.localeCompare(a.season, 'cs') || a.liga.localeCompare(b.liga, 'cs'));

    return {
        ...stats,
        teamIds: [...new Set((Array.isArray(records) ? records : []).map(getTeamId).filter(Boolean))].sort(),
        teamContexts: teamsByContext.size,
        seasonBreakdown
    };
}

function buildTeamStatisticsOverview(matches, teams, { season, liga, scope = 'all', bonusesByTeam = {} } = {}) {
    const { games } = collectTeamGames(matches, { season, liga });
    const regularGames = games.filter(game => !game.isPlayoff);
    const scopedTeams = (Array.isArray(teams) ? teams : []).filter(team =>
        (season == null || String(team.season) === String(season)) &&
        (liga == null || String(team.liga) === String(liga))
    );
    const rows = scopedTeams.map(team => {
        const teamId = team.id ?? team.teamId;
        const scopedGames = getGamesForScope(regularGames, teamId, scope);
        const stats = calculateStats(scopedGames, teamId);
        if (scope !== 'all') {
            return {
                id: teamId,
                name: team.name || 'Neznámý tým',
                group: team.group ?? null,
                ...stats
            };
        }

        let bonus = bonusesByTeam[String(teamId)] ?? {};
        if (typeof bonus === 'number') bonus = { points: bonus };
        const bonusPoints = Number(bonus?.points) || 0;
        const bonusGames = Number(bonus?.games) || 0;
        const gf = (Number(stats.gf) || 0) + (Number(bonus?.gf) || 0);
        const ga = (Number(stats.ga) || 0) + (Number(bonus?.ga) || 0);

        return {
            id: teamId,
            name: team.name || 'Neznámý tým',
            group: team.group ?? null,
            ...stats,
            points: stats.points == null ? null : Number(stats.points) + bonusPoints,
            matchesPlayed: (Number(stats.matchesPlayed) || 0) + bonusGames,
            gf,
            ga,
            goalDiff: gf - ga,
            winRate: bonusGames > 0 ? null : stats.winRate
        };
    });

    const groups = new Map();
    rows.forEach(team => {
        const key = String(team.group ?? 'default');
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(team);
    });
    groups.forEach(group => {
        group.sort((a, b) => {
            const points = (b.points ?? -Infinity) - (a.points ?? -Infinity);
            if (points) return points;
            if (a.goalDiff !== b.goalDiff) return b.goalDiff - a.goalDiff;
            if (a.gf !== b.gf) return b.gf - a.gf;
            return String(a.name).localeCompare(String(b.name), 'cs');
        });
        group.forEach((team, index) => { team.position = index + 1; });
    });

    return rows;
}

function getTeamForm(games, teamId) {
    return games
        .filter(game => String(game.homeTeamId) === String(teamId) || String(game.awayTeamId) === String(teamId))
        .sort((a, b) => (b.timestamp ?? -Infinity) - (a.timestamp ?? -Infinity))
        .map(game => {
            const isHome = String(game.homeTeamId) === String(teamId);
            const winner = game.winnerSide;
            const won = winner === (isHome ? 'home' : 'away');
            const lost = winner === (isHome ? 'away' : 'home');
            const outcome = won ? 'W' : lost ? 'L' : '?';
            return {
                id: game.id,
                date: game.date,
                opponentId: isHome ? game.awayTeamId : game.homeTeamId,
                location: isHome ? 'home' : 'away',
                score: `${isHome ? game.scoreHome : game.scoreAway}:${isHome ? game.scoreAway : game.scoreHome}`,
                decision: game.decision.decidedIn,
                decisionLabel: getMatchDecisionLabel(game.decisionSource || game, !isHome),
                outcome,
                isPlayoff: game.isPlayoff,
                format: game.isPlayoff ? `BO${game.bo}` : null
            };
        });
}
function getCurrentStreak(form) {
    if (!form.length || form[0].outcome === '?') return null;
    const outcome = form[0].outcome;
    let count = 0;
    for (const match of form) {
        if (match.outcome !== outcome) break;
        count++;
    }
    return `${outcome}${count}`;
}

function getLongestStreaks(form) {
    if (!form.length) return { bestWinStreak: null, longestLosingStreak: null };

    let bestWinStreak = 0;
    let longestLosingStreak = 0;
    let currentOutcome = null;
    let currentLength = 0;

    [...form].reverse().forEach(match => {
        const outcome = match.outcome;
        if (outcome !== 'W' && outcome !== 'L') {
            currentOutcome = null;
            currentLength = 0;
            return;
        }

        currentLength = outcome === currentOutcome ? currentLength + 1 : 1;
        currentOutcome = outcome;
        if (outcome === 'W') bestWinStreak = Math.max(bestWinStreak, currentLength);
        else longestLosingStreak = Math.max(longestLosingStreak, currentLength);
    });

    return { bestWinStreak, longestLosingStreak };
}

function getSeasonMatchProfile(games, teamId, teamNames) {
    if (!games.length) return null;

    const profile = {
        tight: { matches: 0, wins: 0, losses: 0, draws: 0 },
        decisive: { matches: 0, wins: 0, losses: 0, draws: 0 },
        shutouts: 0,
        scoreless: 0,
        biggestWin: null,
        biggestLoss: null
    };
    const largestResults = { biggestWin: null, biggestLoss: null };

    games.forEach(game => {
        const isHome = String(game.homeTeamId) === String(teamId);
        const ownScore = isHome ? game.scoreHome : game.scoreAway;
        const opponentScore = isHome ? game.scoreAway : game.scoreHome;
        const goalDiff = ownScore - opponentScore;
        const margin = Math.abs(goalDiff);
        const outcome = goalDiff > 0 ? 'wins' : goalDiff < 0 ? 'losses' : 'draws';
        const opponentId = isHome ? game.awayTeamId : game.homeTeamId;

        if (margin === 1 || margin >= 3) {
            const category = margin === 1 ? profile.tight : profile.decisive;
            category.matches++;
            category[outcome]++;
        }
        if (opponentScore === 0) profile.shutouts++;
        if (ownScore === 0) profile.scoreless++;

        if (goalDiff !== 0) {
            const key = goalDiff > 0 ? 'biggestWin' : 'biggestLoss';
            const previous = largestResults[key];
            const isBetter = !previous || margin > previous.margin ||
                (margin === previous.margin && ownScore > previous.ownScore) ||
                (margin === previous.margin && ownScore === previous.ownScore && String(game.id ?? '').localeCompare(String(previous.id ?? ''), 'cs') < 0);
            if (isBetter) {
                largestResults[key] = {
                    id: game.id,
                    margin,
                    ownScore,
                    opponentId,
                    opponent: teamNames.get(String(opponentId)) || 'Soupeř',
                    score: `${ownScore}:${opponentScore}`,
                    goalDiff: margin,
                    date: game.date
                };
            }
        }
    });

    const publicResult = result => result ? {
        opponentId: result.opponentId,
        opponent: result.opponent,
        score: result.score,
        goalDiff: result.goalDiff,
        date: result.date
    } : null;
    profile.biggestWin = publicResult(largestResults.biggestWin);
    profile.biggestLoss = publicResult(largestResults.biggestLoss);
    return profile;
}

function calculateHomeAwayDelta(homeStats, awayStats) {
    const delta = (homeValue, awayValue, homeMatches, awayMatches) =>
        homeMatches > 0 && awayMatches > 0 && homeValue !== null && awayValue !== null
            ? Number((homeValue - awayValue).toFixed(2))
            : null;

    return {
        pointsPerGame: delta(homeStats.pointsPerGame, awayStats.pointsPerGame, homeStats.matchesPlayed, awayStats.matchesPlayed),
        gfPerGame: delta(homeStats.gfPerGame, awayStats.gfPerGame, homeStats.matchesPlayed, awayStats.matchesPlayed),
        gaPerGame: delta(homeStats.gaPerGame, awayStats.gaPerGame, homeStats.matchesPlayed, awayStats.matchesPlayed)
    };
}

function calculateTeamTipStatistics(matches, users, teamId, { season, liga } = {}) {
    const relevantMatches = new Map();
    (Array.isArray(matches) ? matches : []).forEach(match => {
        if (!match || match.id == null ||
            (season != null && String(match.season) !== String(season)) ||
            (liga != null && String(match.liga) !== String(liga))) return;

        const homeTeam = String(match.homeTeamId) === String(teamId);
        const awayTeam = String(match.awayTeamId) === String(teamId);
        if (homeTeam === awayTeam) return;

        const result = match.result && typeof match.result === 'object' ? match.result : match;
        const scoreHome = parseScore(result.scoreHome ?? match.scoreHome);
        const scoreAway = parseScore(result.scoreAway ?? match.scoreAway);
        const winner = getWinnerSide(result, scoreHome, scoreAway);
        if (winner !== 'home' && winner !== 'away') return;

        const matchKey = String(match.id);
        if (!relevantMatches.has(matchKey)) {
            relevantMatches.set(matchKey, {
                winner,
                teamSide: homeTeam ? 'home' : 'away',
                votes: { home: 0, away: 0 }
            });
        }
    });

    let correct = 0;
    let total = 0;
    (Array.isArray(users) ? users : []).forEach(user => {
        if (!user || !user.username || user.username === 'Admin') return;

        const userTips = user.tips && Object.prototype.hasOwnProperty.call(user.tips, season)
            ? user.tips[season]
            : null;
        const leagueTips = userTips && Object.prototype.hasOwnProperty.call(userTips, liga)
            ? userTips[liga]
            : null;
        const tips = Array.isArray(leagueTips)
            ? leagueTips
            : leagueTips && typeof leagueTips === 'object'
                ? Object.values(leagueTips)
                : [];
        const seenMatches = new Set();

        tips.forEach(tip => {
            if (!tip || tip.matchId == null || (tip.winner !== 'home' && tip.winner !== 'away')) return;
            const matchKey = String(tip.matchId);
            if (seenMatches.has(matchKey)) return;
            const match = relevantMatches.get(matchKey);
            if (!match) return;

            seenMatches.add(matchKey);
            total++;
            match.votes[tip.winner]++;
            if (tip.winner === match.winner) correct++;
        });
    });

    let matchesAgainstMajority = 0;
    let winsAgainstMajority = 0;
    relevantMatches.forEach(match => {
        if (match.votes.home === match.votes.away) return;
        const majoritySide = match.votes.home > match.votes.away ? 'home' : 'away';
        if (majoritySide === match.teamSide) return;

        matchesAgainstMajority++;
        if (match.winner === match.teamSide) winsAgainstMajority++;
    });

    return {
        accuracy: {
            correct,
            total,
            percentage: total > 0 ? Number(((correct / total) * 100).toFixed(1)) : null
        },
        majorityOpposed: {
            wins: winsAgainstMajority,
            matches: matchesAgainstMajority
        }
    };
}

function buildTeamStatisticsDetail(matches, teams, teamId, {
    season,
    liga,
    position = null,
    historicalMatches = matches,
    historicalTeams = teams,
    teamLinks = [],
    teamLinkExclusions = [],
    users = []
} = {}) {
    const team = (Array.isArray(teams) ? teams : []).find(item => String(item.id ?? item.teamId) === String(teamId));
    if (!team) return null;

    const { games, scheduled } = collectTeamGames(matches, { season, liga });
    const teamGames = games.filter(game =>
        String(game.homeTeamId) === String(teamId) || String(game.awayTeamId) === String(teamId)
    );
    const fullForm = getTeamForm(teamGames, teamId);
    const form = fullForm.slice(0, MAX_RECENT_MATCHES);
    const homeGames = getGamesForScope(teamGames, teamId, 'home');
    const awayGames = getGamesForScope(teamGames, teamId, 'away');
    const homeStats = calculateStats(homeGames, teamId);
    const awayStats = calculateStats(awayGames, teamId);
    const regularGames = teamGames.filter(game => !game.isPlayoff);
    const playoffGames = teamGames.filter(game => game.isPlayoff);

    const teamNames = new Map((Array.isArray(teams) ? teams : []).map(item => [getTeamId(item), item.name || 'Soupeř']));
    const participatingIds = new Set();
    games.forEach(game => {
        participatingIds.add(String(game.homeTeamId));
        participatingIds.add(String(game.awayTeamId));
    });
    (Array.isArray(matches) ? matches : [])
        .filter(match => match &&
            (season == null || String(match.season) === String(season)) &&
            (liga == null || String(match.liga) === String(liga)))
        .forEach(match => {
            if (match.homeTeamId !== undefined && match.homeTeamId !== null && match.homeTeamId !== '') participatingIds.add(String(match.homeTeamId));
            if (match.awayTeamId !== undefined && match.awayTeamId !== null && match.awayTeamId !== '') participatingIds.add(String(match.awayTeamId));
        });
    const streakRecords = getLongestStreaks(fullForm);
    const matchProfile = getSeasonMatchProfile(teamGames, teamId, teamNames);
    const opponentGames = new Map();
    teamGames.forEach(game => {
        const isHome = String(game.homeTeamId) === String(teamId);
        const opponentId = isHome ? game.awayTeamId : game.homeTeamId;
        const key = String(opponentId);
        if (!opponentGames.has(key)) opponentGames.set(key, []);
        opponentGames.get(key).push(game);
    });

    const participants = new Map();
    (Array.isArray(teams) ? teams : []).forEach(item => {
        const id = getTeamId(item);
        if (id && participatingIds.has(id) && id !== String(teamId)) participants.set(id, item);
    });
    participatingIds.forEach(id => {
        if (id !== String(teamId) && !participants.has(id)) participants.set(id, { id, name: teamNames.get(id) || 'Soupeř' });
    });
    const allHeadToHeadTeams = [...participants.values()];
    const includeAllHeadToHeadTeams = allHeadToHeadTeams.length + (participatingIds.has(String(teamId)) ? 1 : 0) <= MAX_HEAD_TO_HEAD_TEAMS;
    const orderedHeadToHeadTeams = allHeadToHeadTeams
        .map(opponent => ({
            teamId: opponent.id ?? opponent.teamId,
            team: opponent.name || 'Soupeř',
            ...calculateStats(opponentGames.get(getTeamId(opponent)) || [], teamId)
        }))
        .sort((a, b) => b.matchesPlayed - a.matchesPlayed || b.goalDiff - a.goalDiff || String(a.team).localeCompare(String(b.team), 'cs'));
    const headToHead = includeAllHeadToHeadTeams
        ? orderedHeadToHeadTeams.sort((a, b) => String(a.team).localeCompare(String(b.team), 'cs'))
        : orderedHeadToHeadTeams.filter(opponent => opponent.matchesPlayed > 0).slice(0, MAX_HEAD_TO_HEAD_TEAMS);

    const allHistoricalTeams = Array.isArray(historicalTeams) ? historicalTeams : teams;
    const sameIdRecords = allHistoricalTeams.filter(item => getTeamId(item) === String(teamId));
    const sameIdStats = new Set(sameIdRecords.map(item => getContextKey(item.season, item.liga))).size > 1
        ? buildHistoricalAggregate(historicalMatches, sameIdRecords)
        : null;
    const linkedRecords = getLinkedTeamRecords(team, allHistoricalTeams, teamLinks, teamLinkExclusions);
    const linkedIds = new Set(linkedRecords.map(getTeamId).filter(Boolean));
    const linkedTeamStats = linkedIds.size > 1
        ? buildHistoricalAggregate(historicalMatches, linkedRecords)
        : null;

    const upcoming = scheduled
        .filter(match => String(match.homeTeamId) === String(teamId) || String(match.awayTeamId) === String(teamId))
        .filter(match => match.postponed || match.timestamp >= Date.now())
        .sort((a, b) => a.timestamp - b.timestamp)
        .slice(0, MAX_RECENT_MATCHES)
        .map(match => {
            const isHome = String(match.homeTeamId) === String(teamId);
            const opponentId = isHome ? match.awayTeamId : match.homeTeamId;
            return {
                id: match.id,
                date: match.date,
                opponentId,
                opponent: teamNames.get(String(opponentId)) || 'Soupeř',
                location: isHome ? 'home' : 'away',
                status: match.postponed ? 'Odloženo' : (match.status || 'Naplánováno'),
                isPlayoff: match.isPlayoff,
                format: match.isPlayoff ? `BO${match.bo}` : null
            };
        });

    const formats = new Map();
    playoffGames.forEach(game => {
        const format = `BO${game.bo || 1}`;
        if (!formats.has(format)) formats.set(format, []);
        formats.get(format).push(game);
    });

    return {
        season: String(season),
        liga: String(liga),
        team: {
            id: team.id ?? team.teamId,
            name: team.name || 'Neznámý tým',
            logo: typeof team.logo === 'string' ? team.logo : null,
            group: team.group ?? null
        },
        position,
        overview: calculateStats(teamGames, teamId),
        tipperStats: calculateTeamTipStatistics(matches, users, teamId, { season, liga }),
        homeAway: {
            home: homeStats,
            away: awayStats
        },
        homeAwayDelta: calculateHomeAwayDelta(homeStats, awayStats),
        matchProfile,
        ...streakRecords,
        phaseBreakdown: {
            regular: calculateStats(regularGames, teamId),
            playoff: calculateStats(playoffGames, teamId)
        },
        formatBreakdown: Array.from(formats, ([format, formatGames]) => ({
            format,
            ...calculateStats(formatGames, teamId)
        })).sort((a, b) => a.format.localeCompare(b.format, undefined, { numeric: true })),
        currentStreak: getCurrentStreak(fullForm),
        recentForm: form,
        recentMatches: form.map(match => ({
            ...match,
            opponent: teamNames.get(String(match.opponentId)) || 'Soupeř',
            status: 'Odehráno'
        })),
        upcoming,
        headToHead,
        headToHeadMeta: {
            totalTeams: participants.size + (participatingIds.has(String(teamId)) ? 1 : 0),
            displayedTeams: headToHead.length,
            limited: !includeAllHeadToHeadTeams
        },
        sameIdStats,
        linkedTeamStats
    };
}

module.exports = {
    buildTeamStatisticsOverview,
    buildTeamStatisticsDetail,
    collectTeamGames,
    calculateStats,
    calculateTeamTipStatistics
};