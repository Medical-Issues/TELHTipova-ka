const assert = require('node:assert/strict');
const test = require('node:test');

const {
    DECIDED_IN,
    formatMatchScore,
    getMatchDecision,
    getMatchDecisionLabel,
    serializeMatchDecision,
    serializePlayedMatch,
    getMatchPoints,
    normalizeResultForMigration,
    normalizeResultForStorage,
    validateMatchResultInput
} = require('../utils/matchDecision');

test('reads canonical REG, OT and SO decisions including shootout score', () => {
    assert.deepEqual(getMatchDecision({ result: { decidedIn: 'REG', ot: false } }), {
        decidedIn: DECIDED_IN.REG,
        overtimeSplitUnavailable: false,
        shootoutScoreHome: null,
        shootoutScoreAway: null
    });
    assert.equal(getMatchDecision({ result: { decidedIn: 'OT', ot: true } }).decidedIn, DECIDED_IN.OT);
    assert.deepEqual(getMatchDecision({ result: {
        decidedIn: 'SO',
        shootoutScoreHome: 2,
        shootoutScoreAway: 1
    } }), {
        decidedIn: DECIDED_IN.SO,
        overtimeSplitUnavailable: false,
        shootoutScoreHome: 2,
        shootoutScoreAway: 1
    });
});

test('formats shootout scores alongside the final match score and respects swapped sides', () => {
    const result = {
        scoreHome: 4,
        scoreAway: 3,
        decidedIn: 'SO',
        shootoutScoreHome: 2,
        shootoutScoreAway: 1
    };

    assert.equal(formatMatchScore(result), '4:3 SN (2:1)');
    assert.equal(getMatchDecisionLabel(result, true), 'SN (1:2)');
    assert.equal(formatMatchScore({ scoreHome: 2, scoreAway: 1, decidedIn: 'OT' }), '2:1 OT');
});

test('does not guess whether legacy overtime results were OT or SO', () => {
    const decision = getMatchDecision({ result: { scoreHome: 3, scoreAway: 2, ot: true } });

    assert.equal(decision.decidedIn, null);
    assert.equal(decision.overtimeSplitUnavailable, true);
    assert.equal(decision.shootoutScoreHome, null);
    assert.equal(decision.shootoutScoreAway, null);
});

test('serializes the current playoff H2H decision and shootout score after an edit', () => {
    const updatedShootoutResult = serializeMatchDecision({
        scoreHome: 4,
        scoreAway: 3,
        decidedIn: 'SO',
        shootoutScoreHome: 2,
        shootoutScoreAway: 1,
        ot: true
    });

    assert.deepEqual(updatedShootoutResult, {
        decidedIn: DECIDED_IN.SO,
        shootoutScoreHome: 2,
        shootoutScoreAway: 1,
        overtimeSplitUnavailable: false,
        ot: true
    });
    assert.equal(getMatchDecisionLabel(updatedShootoutResult), 'SN (2:1)');
    assert.deepEqual(serializeMatchDecision({ ot: true }), {
        decidedIn: null,
        shootoutScoreHome: null,
        shootoutScoreAway: null,
        overtimeSplitUnavailable: true,
        ot: true
    });
});

test('serializes playoff games for the main match detail modal', () => {
    const playedMatch = serializePlayedMatch({
        scoreHome: 4,
        scoreAway: 3,
        decidedIn: 'SO',
        shootoutScoreHome: 2,
        shootoutScoreAway: 1,
        ot: true,
        sideSwap: true
    });

    assert.deepEqual(playedMatch, {
        scoreHome: 4,
        scoreAway: 3,
        decidedIn: DECIDED_IN.SO,
        shootoutScoreHome: 2,
        shootoutScoreAway: 1,
        overtimeSplitUnavailable: false,
        ot: true,
        sideSwap: true
    });
    assert.equal(getMatchDecisionLabel(playedMatch, playedMatch.sideSwap), 'SN (1:2)');
});

test('uses explicit legacy non-overtime marker as regulation and keeps legacy points intact', () => {
    const match = { result: { scoreHome: 2, scoreAway: 1, ot: false } };

    assert.equal(getMatchDecision(match).decidedIn, DECIDED_IN.REG);
    assert.deepEqual(getMatchPoints(match, true), { points: 3, opponentPoints: 0 });
    assert.deepEqual(getMatchPoints({ result: { scoreHome: 2, scoreAway: 1, ot: true } }, true), {
        points: 2,
        opponentPoints: 1
    });
    assert.deepEqual(getMatchPoints({ scoreHome: 2, scoreAway: 1, ot: true }, true), {
        points: 2,
        opponentPoints: 1
    });
});

test('reads legacy shootout markers and awards the winner correctly when the game score is tied', () => {
    const match = {
        result: {
            scoreHome: 3,
            scoreAway: 3,
            shootout: true,
            shootoutScoreHome: 2,
            shootoutScoreAway: 1
        }
    };

    assert.equal(getMatchDecision(match).decidedIn, DECIDED_IN.SO);
    assert.deepEqual(getMatchPoints(match, true), { points: 2, opponentPoints: 1 });
    assert.deepEqual(getMatchPoints(match, false), { points: 1, opponentPoints: 2 });
});

test('does not award points for an incomplete OT result with no declared winner', () => {
    assert.equal(getMatchPoints({ result: {
        scoreHome: 2,
        scoreAway: 2,
        decidedIn: 'OT'
    } }, true), null);
});

test('normalizes new result writes and requires a decisive shootout score', () => {
    assert.deepEqual(normalizeResultForStorage({
        scoreHome: 4,
        scoreAway: 3,
        decidedIn: 'SO',
        shootoutScoreHome: '2',
        shootoutScoreAway: '1'
    }), {
        scoreHome: 4,
        scoreAway: 3,
        decidedIn: DECIDED_IN.SO,
        shootoutScoreHome: 2,
        shootoutScoreAway: 1,
        overtimeSplitUnavailable: false,
        ot: true
    });
    assert.throws(() => normalizeResultForStorage({
        decidedIn: 'SO',
        shootoutScoreHome: 1,
        shootoutScoreAway: 1
    }));
});

test('validates incomplete, tied and inconsistent match result inputs', () => {
    assert.match(validateMatchResultInput({ scoreHome: 3 }), /obě pole/);
    assert.match(validateMatchResultInput({ scoreHome: 2, scoreAway: 2, decidedIn: 'OT' }), /rozdílné konečné skóre/);
    assert.match(validateMatchResultInput({
        scoreHome: 4,
        scoreAway: 3,
        decidedIn: 'SO',
        shootoutScoreHome: 2
    }), /obou týmů/);
    assert.match(validateMatchResultInput({
        scoreHome: 4,
        scoreAway: 3,
        decidedIn: 'SO',
        shootoutScoreHome: 1,
        shootoutScoreAway: 2
    }), /musí odpovídat/);
    assert.match(validateMatchResultInput({
        scoreHome: 3,
        scoreAway: 3,
        decidedIn: 'SO',
        shootoutScoreHome: 2,
        shootoutScoreAway: 1
    }), /Konečné skóre/);
    assert.equal(validateMatchResultInput({
        scoreHome: 3,
        scoreAway: 3,
        decidedIn: 'SO',
        shootoutScoreHome: 2,
        shootoutScoreAway: 1
    }, { allowTiedShootoutFinalScore: true }), null);
    assert.equal(validateMatchResultInput({
        scoreHome: 4,
        scoreAway: 3,
        decidedIn: 'SO',
        shootoutScoreHome: 2,
        shootoutScoreAway: 1
    }), null);
    assert.equal(validateMatchResultInput({ scoreHome: '', scoreAway: '' }), null);
});

test('migration marks legacy records without inventing their OT/SO subtype', () => {
    const migratedOvertime = normalizeResultForMigration({ scoreHome: 2, scoreAway: 1, ot: true });
    const migratedRegulation = normalizeResultForMigration({ scoreHome: 2, scoreAway: 1, ot: false });

    assert.equal(migratedOvertime.decidedIn, null);
    assert.equal(migratedOvertime.overtimeSplitUnavailable, true);
    assert.equal(migratedOvertime.ot, true);
    assert.equal(migratedRegulation.decidedIn, DECIDED_IN.REG);
    assert.equal(migratedRegulation.overtimeSplitUnavailable, false);
});