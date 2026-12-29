const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { applyChristmasTheme } = require('../utils/christmasTheme');
const styles = fs.readFileSync(path.join(__dirname, '../public/css/modern-design.css'), 'utf8');
const dashboardTemplate = fs.readFileSync(path.join(__dirname, '../utils/fileUtils.js'), 'utf8');

test('Christmas theme is applied only to user-site pages when enabled by the admin', () => {
    const userPage = '<body class="usersite"><header></header></body>';
    const adminPage = '<body class="admin-management-page"><header></header></body>';

    assert.equal(
        applyChristmasTheme(userPage, true),
        '<body class="usersite christmas-theme"><header></header></body>'
    );
    assert.equal(applyChristmasTheme(userPage, false), userPage);
    assert.equal(applyChristmasTheme(adminPage, true), adminPage);
});

test('Christmas theme is applied when league branding has already added body attributes', () => {
    const brandedUserPage = '<body class="usersite" data-league-branding="true"><header></header></body>';

    assert.equal(
        applyChristmasTheme(brandedUserPage, true),
        '<body class="usersite christmas-theme" data-league-branding="true"><header></header></body>'
    );
});

test('Christmas theme adds snow, festive header lights, and reduced-motion support', () => {
    assert.match(styles, /body\.usersite\.christmas-theme::after\s*\{[^}]*animation:\s*christmas-snowfall/);
    assert.match(styles, /body\.usersite\.christmas-theme \.app-header::before\s*\{[^}]*radial-gradient/);
    assert.match(styles, /body\.usersite\.christmas-theme \.matches-container/);
    assert.match(styles, /@media \(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*christmas-theme::after,[\s\S]*animation:\s*none;/);
    assert.match(styles, /body\.usersite\.christmas-theme \.section-title svg\s*\{\s*color:\s*var\(--primary\);/);
});

test('rules toolbar uses the same stats card style and scoring card has no extra top gap', () => {
    assert.match(dashboardTemplate, /class="standings-rules-toolbar modern-stats-card"/);
    assert.match(dashboardTemplate, /class="team-stats-controls control-bubble"/);
    assert.match(styles, /\.modern-stats-card\s*\{[^}]*background:\s*var\(--bg-surface\);[^}]*border:\s*1px solid var\(--border-subtle\);[^}]*border-radius:\s*var\(--radius-lg\);[^}]*padding:\s*18px 20px;[^}]*box-shadow:\s*var\(--shadow-card\);/);
    assert.match(styles, /\.scoring-rules-wrapper\s*\{\s*margin-top:\s*0;/);
});