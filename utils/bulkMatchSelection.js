function getBulkMatchSelection(query = {}) {
    return {
        liga: typeof query.liga === 'string' ? query.liga : '',
        season: typeof query.season === 'string' ? query.season : ''
    };
}

module.exports = { getBulkMatchSelection };