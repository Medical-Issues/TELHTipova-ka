const { applySeasonalTheme } = require('./seasonalThemes');

function applyChristmasTheme(html, enabled = false) {
    if (enabled !== true) return html;
    return applySeasonalTheme(html, { seasonalThemes: { manualThemeId: 'christmas', schedules: {} } });
}

module.exports = { applyChristmasTheme };