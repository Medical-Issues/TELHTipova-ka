const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { buildAdminMatchRedirect, hasExistingMatchResult } = require('../utils/adminMatchRedirect');

const adminRoutes = fs.readFileSync(path.join(__dirname, '../routes/admin.js'), 'utf8');
const adminStyles = fs.readFileSync(path.join(__dirname, '../public/css/styles.css'), 'utf8');

test('admin settings cards use natural row heights', () => {
    const settingsGrid = adminStyles.match(/\.settings-card \.settings-grid\s*\{([^}]*)}/)?.[1];

    assert.ok(settingsGrid, 'admin settings grid should have a layout rule');
    assert.match(settingsGrid, /grid-auto-rows:\s*auto\s*!important/);
    assert.match(settingsGrid, /align-items:\s*stretch\s*!important/);
    assert.doesNotMatch(settingsGrid, /grid-auto-rows:\s*1fr/);
});

test('both admin score-save handlers focus a match only when it already had a result', () => {
    assert.equal((adminRoutes.match(/hasExistingMatchResult\(match\)/g) || []).length, 2);
    assert.equal((adminRoutes.match(/buildAdminMatchRedirect\(match, shouldFocusMatch\)/g) || []).length, 2);
});

test('first result entry does not focus the match, but later edits do', () => {
    const newMatch = { id: 21, liga: 'TELH', season: '26/27' };
    const existingMatch = { ...newMatch, result: { scoreHome: 0, scoreAway: 1 } };

    assert.equal(hasExistingMatchResult(newMatch), false);
    assert.equal(buildAdminMatchRedirect(newMatch, hasExistingMatchResult(newMatch)), '/admin?liga=TELH&season=26%2F27');
    assert.equal(hasExistingMatchResult(existingMatch), true);
    assert.equal(buildAdminMatchRedirect(existingMatch, hasExistingMatchResult(existingMatch)), '/admin?liga=TELH&season=26%2F27#match-21');
});

test('existing score from a playoff game also counts as an edit', () => {
    assert.equal(hasExistingMatchResult({ playedMatches: [{ scoreHome: 0, scoreAway: 0 }] }), true);
    assert.equal(hasExistingMatchResult({ playedMatches: [{ scoreHome: 1 }] }), false);
});