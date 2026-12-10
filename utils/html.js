const escapeHtml = require('escape-html');

/**
 * Escapuje hodnotu pro vložení do HTML textu i atributů.
 * Vždy používat při interpolaci `${...}` do HTML stringů.
 */
function esc(value) {
    if (value === null || value === undefined) return '';
    return escapeHtml(String(value));
}

/**
 * Escapuje hodnotu pro vložení do JS stringu uvnitř HTML
 * (např. onclick="fn('${escJs(x)}')").
 */
function escJs(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/\\/g, '\\\\')
        .replace(/'/g, "\\'")
        .replace(/"/g, '\\"')
        .replace(/</g, '\\x3C')
        .replace(/>/g, '\\x3E')
        .replace(/\//g, '\\/')
        .replace(/\n/g, '\\n')
        .replace(/\r/g, '\\r');
}

module.exports = { esc, escJs };
