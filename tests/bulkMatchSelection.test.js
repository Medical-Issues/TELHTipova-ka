const assert = require('node:assert/strict');
const test = require('node:test');
const { getBulkMatchSelection } = require('../utils/bulkMatchSelection');

test('missing bulk-lock query values open the league and season selection page', () => {
    assert.deepEqual(getBulkMatchSelection({}), { liga: '', season: '' });
    assert.deepEqual(getBulkMatchSelection(), { liga: '', season: '' });
});

test('bulk-lock query values remain raw for matching stored league names', () => {
    assert.deepEqual(
        getBulkMatchSelection({ liga: 'Liga & pohár', season: '2026/27' }),
        { liga: 'Liga & pohár', season: '2026/27' }
    );
});

test('repeated query parameters are treated as an invalid empty selection', () => {
    assert.deepEqual(
        getBulkMatchSelection({ liga: ['TELH', 'MAXA'], season: ['2026/27'] }),
        { liga: '', season: '' }
    );
});