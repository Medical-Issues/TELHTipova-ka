const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const styles = fs.readFileSync(path.join(__dirname, '../public/css/modern-design.css'), 'utf8');
const userRoutes = fs.readFileSync(path.join(__dirname, '../routes/user.js'), 'utf8');

test('dashboard left column uses page scrolling instead of a nested sticky scroll container', () => {
    const statsContainerRule = styles.match(/\.stats-container\s*\{([^}]*)\}/)?.[1];
    const leftPanelRule = styles.match(/\.left-panel\s*\{([^}]*)\}/)?.[1];
    const rootRule = styles.match(/html\s*\{([^}]*)\}/)?.[1];

    assert.ok(statsContainerRule, 'stats container should have its own layout rule');
    assert.doesNotMatch(statsContainerRule, /position:\s*sticky|overflow-y\s*:|max-height\s*:/);
    assert.doesNotMatch(styles, /\.stats-container::-webkit-scrollbar/);
    assert.ok(rootRule, 'page root should have its own scrollbar theme');
    assert.match(rootRule, /scrollbar-color:\s*var\(--primary\)\s+var\(--bg-surface\)/);
    assert.ok(leftPanelRule, 'inner left panel should have its own layout rule');
    assert.doesNotMatch(leftPanelRule, /position:\s*sticky|overflow-y\s*:/);
    assert.doesNotMatch(userRoutes, /sidebar\.style\.top\s*=/);
});