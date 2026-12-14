const DEFAULT_LEAGUE_COLORS = {
    primaryColor: '#ff5500',
    secondaryColor: '#171a22',
    accentColor: '#00d4ff'
};

const COLOR_FIELDS = Object.keys(DEFAULT_LEAGUE_COLORS);

function isHexColor(value) {
    return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

function normalizeLeagueColors(branding = {}) {
    if (!branding || typeof branding !== 'object') branding = {};
    return Object.fromEntries(COLOR_FIELDS.map(field => [
        field,
        isHexColor(branding[field]) ? branding[field].toLowerCase() : DEFAULT_LEAGUE_COLORS[field]
    ]));
}

function validateLeagueColors(input = {}) {
    if (!COLOR_FIELDS.every(field => isHexColor(input[field]))) return null;
    return normalizeLeagueColors(input);
}

function getLeagueBrandingKey(season, league) {
    return JSON.stringify([String(season || ''), String(league || '')]);
}

function findLeagueBranding(brandings, league, season) {
    if (!Array.isArray(brandings)) return null;
    const exact = brandings.find(item =>
        String(item?.league || '') === String(league || '') &&
        String(item?.season || '') === String(season || '')
    );
    return exact || brandings.find(item =>
        String(item?.league || '') === String(league || '') && !item?.season
    ) || null;
}

function getLeagueBrandingVariables(branding) {
    const colors = normalizeLeagueColors(branding);
    const primaryRgb = colors.primaryColor.match(/[0-9a-f]{2}/gi).map(value => parseInt(value, 16)).join(', ');
    return {
        '--league-primary': colors.primaryColor,
        '--league-secondary': colors.secondaryColor,
        '--league-accent': colors.accentColor,
        '--primary-glow': `rgba(${primaryRgb}, 0.25)`,
        '--primary-subtle': `rgba(${primaryRgb}, 0.12)`,
        '--border-hover': `rgba(${primaryRgb}, 0.4)`
    };
}

function getLeagueBrandingStyle(branding) {
    return Object.entries(getLeagueBrandingVariables(branding))
        .map(([property, value]) => `${property}: ${value}`)
        .join('; ');
}

function getLeagueLogoFilename(filename) {
    return typeof filename === 'string' && /^league-[a-f0-9]{24}\.png$/i.test(filename)
        ? filename
        : '';
}

function getLeagueBrandingImageFilename(filename) {
    return typeof filename === 'string' && /^(?!\.)[^/\\\x00-\x1f\x7f]{1,200}\.(?:png|jpe?g|gif|webp)$/i.test(filename)
        ? filename
        : '';
}

function getConfiguredLeagueNames(leaguesBySeason) {
    if (!leaguesBySeason || typeof leaguesBySeason !== 'object') return [];
    return [...new Set(Object.values(leaguesBySeason).flatMap(season =>
        Array.isArray(season?.leagues)
            ? season.leagues.map(league => league?.name).filter(name => typeof name === 'string' && name.trim()).map(name => name.trim())
            : []
    ))];
}

function getConfiguredSeasonNames(leaguesBySeason, teams = [], brandings = []) {
    return [...new Set([
        ...(leaguesBySeason && typeof leaguesBySeason === 'object' ? Object.keys(leaguesBySeason) : []),
        ...(Array.isArray(teams) ? teams.map(team => team?.season) : []),
        ...(Array.isArray(brandings) ? brandings.map(item => item?.season) : [])
    ].filter(season => typeof season === 'string' && season.trim()))];
}

function getConfiguredLeagueNamesForSeason(leaguesBySeason, season, teams = [], brandings = []) {
    const names = [
        ...(Array.isArray(leaguesBySeason?.[season]?.leagues)
            ? leaguesBySeason[season].leagues.map(league => typeof league === 'string' ? league : league?.name)
            : []),
        ...(Array.isArray(teams) ? teams.filter(team => String(team?.season || '') === String(season || '')).map(team => team?.liga) : []),
        ...(Array.isArray(brandings) ? brandings.filter(item => String(item?.season || '') === String(season || '')).map(item => item?.league) : [])
    ];
    return [...new Set(names.filter(name => typeof name === 'string' && name.trim()).map(name => name.trim()))];
}

module.exports = {
    DEFAULT_LEAGUE_COLORS,
    normalizeLeagueColors,
    validateLeagueColors,
    getLeagueBrandingKey,
    findLeagueBranding,
    getLeagueBrandingVariables,
    getLeagueBrandingStyle,
    getLeagueLogoFilename,
    getLeagueBrandingImageFilename,
    getConfiguredLeagueNames,
    getConfiguredSeasonNames,
    getConfiguredLeagueNamesForSeason
};