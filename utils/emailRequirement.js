const { Settings } = require('./mongoDataAccess');

async function isEmailRequired() {
    const settings = await Settings.findAll();
    return settings?.emailRequired !== false;
}

module.exports = { isEmailRequired };