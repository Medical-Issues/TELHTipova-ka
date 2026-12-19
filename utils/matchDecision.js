const DECIDED_IN = Object.freeze({
    REG: 'REG',
    OT: 'OT',
    SO: 'SO'
});

const VALID_DECISIONS = new Set(Object.values(DECIDED_IN));

function getResult(matchOrResult) {
    if (!matchOrResult || typeof matchOrResult !== 'object') return {};
    return Object.prototype.hasOwnProperty.call(matchOrResult, 'result')
        ? (matchOrResult.result && typeof matchOrResult.result === 'object' ? matchOrResult.result : {})
        : matchOrResult;
}

function getOptionalScore(value) {
    if (value === undefined || value === null || value === '') return null;
    const score = Number(value);
    return Number.isInteger(score) && score >= 0 ? score : null;
}

function hasShootoutScores(result) {
    return getOptionalScore(result.shootoutScoreHome) !== null &&
        getOptionalScore(result.shootoutScoreAway) !== null;
}

function getMatchDecision(matchOrResult) {
    const result = getResult(matchOrResult);
    const decision = typeof result.decidedIn === 'string' ? result.decidedIn.toUpperCase() : '';
    const shootoutScoreHome = getOptionalScore(result.shootoutScoreHome);
    const shootoutScoreAway = getOptionalScore(result.shootoutScoreAway);

    if (VALID_DECISIONS.has(decision)) {
        return {
            decidedIn: decision,
            overtimeSplitUnavailable: false,
            shootoutScoreHome: decision === DECIDED_IN.SO ? shootoutScoreHome : null,
            shootoutScoreAway: decision === DECIDED_IN.SO ? shootoutScoreAway : null
        };
    }

    const explicitlyShootout = result.shootout === true || result.isShootout === true || result.so === true ||
        (hasShootoutScores(result) && shootoutScoreHome !== shootoutScoreAway);
    if (explicitlyShootout) {
        return {
            decidedIn: DECIDED_IN.SO,
            overtimeSplitUnavailable: false,
            shootoutScoreHome,
            shootoutScoreAway
        };
    }

    if (result.overtimeSplitUnavailable === true ||
        Object.prototype.hasOwnProperty.call(result, 'decidedIn')) {
        return {
            decidedIn: null,
            overtimeSplitUnavailable: true,
            shootoutScoreHome: null,
            shootoutScoreAway: null
        };
    }

    if (typeof result.ot === 'boolean') {
        return {
            decidedIn: result.ot ? null : DECIDED_IN.REG,
            overtimeSplitUnavailable: result.ot,
            shootoutScoreHome: null,
            shootoutScoreAway: null
        };
    }

    if (matchOrResult !== result && typeof matchOrResult?.ot === 'boolean') {
        return {
            decidedIn: matchOrResult.ot ? null : DECIDED_IN.REG,
            overtimeSplitUnavailable: matchOrResult.ot,
            shootoutScoreHome: null,
            shootoutScoreAway: null
        };
    }

    return {
        decidedIn: null,
        overtimeSplitUnavailable: true,
        shootoutScoreHome: null,
        shootoutScoreAway: null
    };
}

function serializeMatchDecision(matchOrResult) {
    const result = getResult(matchOrResult);
    const decision = getMatchDecision(matchOrResult);
    return {
        decidedIn: decision.decidedIn,
        shootoutScoreHome: decision.shootoutScoreHome,
        shootoutScoreAway: decision.shootoutScoreAway,
        overtimeSplitUnavailable: decision.overtimeSplitUnavailable,
        ot: result.ot === true
    };
}

function serializePlayedMatch(match = {}) {
    return {
        scoreHome: match.scoreHome,
        scoreAway: match.scoreAway,
        ...serializeMatchDecision(match),
        sideSwap: !!match.sideSwap
    };
}

function getMatchDecisionLabel(matchOrResult, swapShootoutSides = false) {
    const result = getResult(matchOrResult);
    const decision = getMatchDecision(matchOrResult);
    if (decision.decidedIn === DECIDED_IN.OT) return 'OT';
    if (decision.decidedIn === DECIDED_IN.SO) {
        const scoreHome = swapShootoutSides ? decision.shootoutScoreAway : decision.shootoutScoreHome;
        const scoreAway = swapShootoutSides ? decision.shootoutScoreHome : decision.shootoutScoreAway;
        return scoreHome !== null && scoreAway !== null
            ? `SN (${scoreHome}:${scoreAway})`
            : 'SN';
    }
    if (result.ot === true || (matchOrResult !== result && matchOrResult?.ot === true)) return 'OT/SN';
    return decision.overtimeSplitUnavailable ? '?' : '';
}

function formatMatchScore(matchOrResult) {
    if (!matchOrResult || typeof matchOrResult !== 'object') return '';
    const result = getResult(matchOrResult);
    const score = `${result.scoreHome ?? ''}:${result.scoreAway ?? ''}`;
    const decisionLabel = getMatchDecisionLabel(matchOrResult);
    return `${score}${decisionLabel ? ` ${decisionLabel}` : ''}`;
}

function isLegacyNonRegulation(matchOrResult) {
    const result = getResult(matchOrResult);
    const decision = getMatchDecision(matchOrResult).decidedIn;
    if (decision === DECIDED_IN.OT || decision === DECIDED_IN.SO) return true;
    if (decision === DECIDED_IN.REG) return false;
    if (typeof result.ot === 'boolean') return result.ot;
    return matchOrResult !== result && matchOrResult?.ot === true;
}

function getWinnerSide(result, homeGoals, awayGoals) {
    if (homeGoals > awayGoals) return 'home';
    if (awayGoals > homeGoals) return 'away';
    const shootoutScoreHome = getOptionalScore(result.shootoutScoreHome);
    const shootoutScoreAway = getOptionalScore(result.shootoutScoreAway);
    if (shootoutScoreHome !== null && shootoutScoreAway !== null && shootoutScoreHome !== shootoutScoreAway) {
        return shootoutScoreHome > shootoutScoreAway ? 'home' : 'away';
    }
    if (result.overtimeWinner === 'home' || result.overtimeWinner === 'away') return result.overtimeWinner;
    if (result.winner === 'home' || result.winner === 'away') return result.winner;
    return null;
}

function getMatchPoints(matchOrResult, isHome) {
    const result = getResult(matchOrResult);
    const homeGoals = getOptionalScore(result.scoreHome ?? matchOrResult?.scoreHome);
    const awayGoals = getOptionalScore(result.scoreAway ?? matchOrResult?.scoreAway);
    if (homeGoals === null || awayGoals === null) return null;

    const winner = getWinnerSide(result, homeGoals, awayGoals);
    if (!winner) {
        const decision = getMatchDecision(matchOrResult).decidedIn;
        if (decision === DECIDED_IN.OT || decision === DECIDED_IN.SO) return null;
        return { points: 1, opponentPoints: 1 };
    }

    const nonRegulation = isLegacyNonRegulation(matchOrResult);
    const teamWon = (isHome && winner === 'home') || (!isHome && winner === 'away');
    if (nonRegulation) {
        return teamWon
            ? { points: 2, opponentPoints: 1 }
            : { points: 1, opponentPoints: 2 };
    }
    return teamWon
        ? { points: 3, opponentPoints: 0 }
        : { points: 0, opponentPoints: 3 };
}

function validateMatchResultInput(input = {}, { allowUndetermined = false, allowTiedShootoutFinalScore = false } = {}) {
    const hasValue = value => value !== undefined && value !== null && String(value).trim() !== '';
    const homeProvided = hasValue(input.scoreHome);
    const awayProvided = hasValue(input.scoreAway);
    if (!homeProvided && !awayProvided) return null;
    if (!homeProvided || !awayProvided) {
        return 'Vyplňte skóre domácích i hostů, nebo obě pole nechte prázdná.';
    }

    const scoreHome = Number(input.scoreHome);
    const scoreAway = Number(input.scoreAway);
    if (!Number.isInteger(scoreHome) || scoreHome < 0 || !Number.isInteger(scoreAway) || scoreAway < 0) {
        return 'Skóre musí být nezáporná celá čísla.';
    }

    const decision = typeof input.decidedIn === 'string' ? input.decidedIn.toUpperCase() : '';
    if (!decision) {
        return allowUndetermined
            ? null
            : 'Vyberte, zda bylo rozhodnuto v základní době, prodloužení nebo nájezdech.';
    }
    if (!VALID_DECISIONS.has(decision)) {
        return 'Rozhodnutí zápasu musí být REG, OT nebo SO.';
    }

    if (decision === DECIDED_IN.OT && scoreHome === scoreAway) {
        return 'Zápas rozhodnutý v prodloužení musí mít rozdílné konečné skóre.';
    }
    if (decision === DECIDED_IN.SO) {
        const shootoutHomeProvided = hasValue(input.shootoutScoreHome);
        const shootoutAwayProvided = hasValue(input.shootoutScoreAway);
        if (!shootoutHomeProvided || !shootoutAwayProvided) {
            return 'U nájezdů vyplňte počet proměněných nájezdů obou týmů.';
        }

        const shootoutScoreHome = Number(input.shootoutScoreHome);
        const shootoutScoreAway = Number(input.shootoutScoreAway);
        if (!Number.isInteger(shootoutScoreHome) || shootoutScoreHome < 0 ||
            !Number.isInteger(shootoutScoreAway) || shootoutScoreAway < 0) {
            return 'Počet proměněných nájezdů musí být nezáporná celá čísla.';
        }
        if (shootoutScoreHome === shootoutScoreAway) {
            return 'U nájezdů musí být počet proměněných nájezdů rozdílný.';
        }
        if (scoreHome === scoreAway && !allowTiedShootoutFinalScore) {
            return 'Konečné skóre po nájezdech musí být rozhodnuté (např. 4:3), nikoli nerozhodné.';
        }

        if (scoreHome !== scoreAway) {
            const matchWinner = scoreHome > scoreAway ? 'home' : 'away';
            const shootoutWinner = shootoutScoreHome > shootoutScoreAway ? 'home' : 'away';
            if (matchWinner !== shootoutWinner) {
                return 'Vítěz nájezdů musí odpovídat vítězi uvedenému v konečném skóre zápasu.';
            }
        }
    }

    return null;
}

function normalizeResultForMigration(result = {}) {
    const original = result && typeof result === 'object' ? result : {};
    const decision = getMatchDecision(original);
    const migrated = {
        ...original,
        decidedIn: decision.decidedIn,
        overtimeSplitUnavailable: decision.overtimeSplitUnavailable
    };

    if (decision.decidedIn === DECIDED_IN.REG) migrated.ot = false;
    else if (decision.decidedIn === DECIDED_IN.OT || decision.decidedIn === DECIDED_IN.SO) migrated.ot = true;
    if (decision.decidedIn === DECIDED_IN.SO) {
        if (decision.shootoutScoreHome !== null) migrated.shootoutScoreHome = decision.shootoutScoreHome;
        if (decision.shootoutScoreAway !== null) migrated.shootoutScoreAway = decision.shootoutScoreAway;
    }
    return migrated;
}

function normalizeResultForStorage(result = {}) {
    const original = result && typeof result === 'object' ? result : {};
    const decision = typeof original.decidedIn === 'string' ? original.decidedIn.toUpperCase() : '';
    if (!VALID_DECISIONS.has(decision)) throw new Error('Rozhodnutí zápasu musí být REG, OT nebo SO.');

    const normalized = {
        ...original,
        decidedIn: decision,
        overtimeSplitUnavailable: false,
        ot: decision !== DECIDED_IN.REG
    };
    delete normalized.shootout;
    delete normalized.isShootout;
    delete normalized.so;

    const shootoutScoreHome = getOptionalScore(original.shootoutScoreHome);
    const shootoutScoreAway = getOptionalScore(original.shootoutScoreAway);
    if (decision === DECIDED_IN.SO) {
        if (shootoutScoreHome === null || shootoutScoreAway === null || shootoutScoreHome === shootoutScoreAway) {
            throw new Error('U nájezdů zadejte rozdílné výsledné skóre nájezdů.');
        }
        normalized.shootoutScoreHome = shootoutScoreHome;
        normalized.shootoutScoreAway = shootoutScoreAway;
    } else {
        delete normalized.shootoutScoreHome;
        delete normalized.shootoutScoreAway;
    }
    return normalized;
}

module.exports = {
    DECIDED_IN,
    formatMatchScore,
    getMatchDecision,
    getMatchDecisionLabel,
    serializeMatchDecision,
    serializePlayedMatch,
    getMatchPoints,
    getWinnerSide,
    isLegacyNonRegulation,
    normalizeResultForMigration,
    normalizeResultForStorage,
    validateMatchResultInput
};