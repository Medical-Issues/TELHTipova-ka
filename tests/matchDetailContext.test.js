const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const userRoutes = fs.readFileSync(path.join(__dirname, '../routes/user.js'), 'utf8');

test('match detail links pass the displayed league and season to the API', () => {
    const scopedMatchLinks = userRoutes.match(
        /onclick="openMatchDetailModal\('\$\{escapeHtmlGlobal\(String\(match\.id\)\)\}',\s*\{ liga: '\$\{escapeHtmlGlobal\(selectedLiga\)\}', season: '\$\{escapeHtmlGlobal\(selectedSeason\)\}' \}\)"/g
    ) || [];

    assert.equal(scopedMatchLinks.length, 3);
    assert.doesNotMatch(
        userRoutes,
        /onclick="openMatchDetailModal\('\$\{escapeHtmlGlobal\(String\(match\.id\)\)\}'\)"/
    );
});