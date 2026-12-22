function applyChristmasTheme(html, enabled = false) {
    if (typeof html !== 'string' || enabled !== true) return html;
    return html.replace(/<body\b([^>]*)>/i, (openingTag, attributes) => {
        const classAttribute = attributes.match(/\bclass=(["'])(.*?)\1/i);
        if (!classAttribute) return openingTag;

        const classNames = classAttribute[2].split(/\s+/).filter(Boolean);
        if (!classNames.includes('usersite') || classNames.includes('christmas-theme')) return openingTag;

        return openingTag.replace(
            classAttribute[0],
            `class=${classAttribute[1]}${[...classNames, 'christmas-theme'].join(' ')}${classAttribute[1]}`
        );
    });
}

module.exports = { applyChristmasTheme };