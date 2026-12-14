const { getLeagueLogoFilename } = require('./leagueBranding');

function getStoredLeagueLogoBuffer(data) {
    if (Buffer.isBuffer(data)) return data;

    if (data && typeof data.value === 'function') {
        const value = data.value(true);
        if (Buffer.isBuffer(value)) return value;
        if (value instanceof Uint8Array) {
            return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
    }

    if (data?.buffer && Buffer.isBuffer(data.buffer)) return data.buffer;
    return null;
}

function createStoredLeagueLogoHandler(findLogo) {
    return async (req, res, next) => {
        const filename = String(req.path || '').replace(/^\/+/, '');
        if (!getLeagueLogoFilename(filename)) return next();

        try {
            const branding = await findLogo(filename);
            const imageBuffer = getStoredLeagueLogoBuffer(branding?.logoData);
            if (!imageBuffer) return next();

            res.set('Content-Type', 'image/png');
            res.set('Cache-Control', 'public, max-age=86400, immutable');
            return res.send(imageBuffer);
        } catch (error) {
            return next(error);
        }
    };
}

module.exports = {
    getStoredLeagueLogoBuffer,
    createStoredLeagueLogoHandler
};