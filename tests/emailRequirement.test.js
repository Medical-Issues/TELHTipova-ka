const test = require('node:test');
const assert = require('node:assert/strict');
const { Settings } = require('../utils/mongoDataAccess');
const { isEmailRequired } = require('../utils/emailRequirement');

test('email verification is required by default for existing settings documents', async () => {
    const originalFindAll = Settings.findAll;
    Settings.findAll = async () => ({});
    try {
        assert.equal(await isEmailRequired(), true);
    } finally {
        Settings.findAll = originalFindAll;
    }
});

test('email verification follows the administrator setting', async () => {
    const originalFindAll = Settings.findAll;
    Settings.findAll = async () => ({ emailRequired: false });
    try {
        assert.equal(await isEmailRequired(), false);
    } finally {
        Settings.findAll = originalFindAll;
    }
});