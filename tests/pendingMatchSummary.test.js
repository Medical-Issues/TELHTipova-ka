const assert = require('node:assert/strict');
const test = require('node:test');
const { summarizePendingMatches } = require('../utils/pendingMatchSummary');

const toPragueDateTime = value => value || null;

test('summarizes untipped future matches and picks the nearest deadline', () => {
    const summary = summarizePendingMatches([
        { id: 1, datetime: '2026-12-30T20:00' },
        { id: 2, datetime: '2026-12-30T18:00' },
        { id: 3, datetime: '2026-12-30T17:00', result: { scoreHome: 1, scoreAway: 0 } },
        { id: 4, datetime: '2026-12-30T16:00', postponed: true },
        { id: 5, datetime: '2026-12-30T15:00', locked: true },
        { id: 6, datetime: '2026-12-30T14:00' }
    ], [{ matchId: '1' }, { matchId: '6' }], {
        nowPrague: '2026-12-29T22:00',
        toPragueDateTime
    });

    assert.equal(summary.availableCount, 3);
    assert.equal(summary.pendingCount, 1);
    assert.equal(summary.nextMatch.id, 2);
    assert.equal(summary.nextMatchStart, '2026-12-30T18:00');
});

test('does not count matches whose tip deadline has already passed', () => {
    const summary = summarizePendingMatches([
        { id: 1, datetime: '2026-12-29T21:59' }
    ], [], {
        nowPrague: '2026-12-29T22:00',
        toPragueDateTime
    });

    assert.deepEqual(summary, {
        availableCount: 0,
        pendingCount: 0,
        nextMatch: null,
        nextMatchStart: null
    });
});

test('reports no pending matches when all available games have a tip', () => {
    const summary = summarizePendingMatches([
        { id: 1, datetime: '2026-12-30T18:00' }
    ], [{ matchId: 1 }], {
        nowPrague: '2026-12-29T22:00',
        toPragueDateTime
    });

    assert.equal(summary.availableCount, 1);
    assert.equal(summary.pendingCount, 0);
    assert.equal(summary.nextMatch, null);
});