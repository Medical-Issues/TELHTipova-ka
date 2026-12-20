const test = require('node:test');
const assert = require('node:assert/strict');
process.env.MONGODB_URI ||= 'mongodb://localhost:27017/tipovacka';
const { requireLogin, requireAdmin } = require('../utils/fileUtils');
const { Users, Settings } = require('../utils/mongoDataAccess');

const originalSettingsFindAll = Settings.findAll;
Settings.findAll = async () => ({ emailRequired: true });
test.after(() => {
    Settings.findAll = originalSettingsFindAll;
});

function makeResponse() {
    return {
        redirectUrl: null,
        redirect(url) {
            this.redirectUrl = url;
            return this;
        },
        status() {
            return this;
        },
        send() {
            return this;
        }
    };
}

test('legacy sessions without a verified email are directed to account settings', async () => {
    const originalFindOne = Users.findOne;
    Users.findOne = async () => ({ username: 'legacy-user' });

    try {
        const req = { session: { user: 'legacy-user' }, originalUrl: '/' };
        const res = makeResponse();
        let nextCalled = false;

        await requireLogin(req, res, () => { nextCalled = true; });

        assert.equal(res.redirectUrl, '/auth/account?status=email-required');
        assert.equal(req.session.emailVerified, false);
        assert.equal(nextCalled, false);
    } finally {
        Users.findOne = originalFindOne;
    }
});

test('users without a verified email can open account settings to add one', async () => {
    const req = {
        session: { user: 'legacy-user', emailVerified: false },
        originalUrl: '/auth/account'
    };
    const res = makeResponse();
    let nextCalled = false;

    await requireLogin(req, res, () => { nextCalled = true; });

    assert.equal(res.redirectUrl, null);
    assert.equal(nextCalled, true);
});

test('admin-created accounts marked email-exempt can access the application without a verified email', async () => {
    const req = {
        session: { user: 'no-email-user', role: 'user', emailVerified: false, emailVerificationExempt: true },
        originalUrl: '/'
    };
    const res = makeResponse();
    let nextCalled = false;

    await requireLogin(req, res, () => { nextCalled = true; });

    assert.equal(res.redirectUrl, null);
    assert.equal(nextCalled, true);
});

test('users can access the application without verified email when the requirement is disabled', async () => {
    Settings.findAll = async () => ({ emailRequired: false });
    try {
        const req = {
            session: { user: 'regular-user', role: 'user', emailVerified: false },
            originalUrl: '/'
        };
        const res = makeResponse();
        let nextCalled = false;

        await requireLogin(req, res, () => { nextCalled = true; });

        assert.equal(req.emailRequired, false);
        assert.equal(res.redirectUrl, null);
        assert.equal(nextCalled, true);
    } finally {
        Settings.findAll = async () => ({ emailRequired: true });
    }
});

test('admin routes do not require verified email when the global requirement is disabled', async () => {
    Settings.findAll = async () => ({ emailRequired: false });
    try {
        const req = {
            session: { user: 'another-admin', role: 'admin', emailVerified: false },
            originalUrl: '/admin'
        };
        const res = makeResponse();
        let nextCalled = false;

        await requireAdmin(req, res, () => { nextCalled = true; });

        assert.equal(req.emailRequired, false);
        assert.equal(res.redirectUrl, null);
        assert.equal(nextCalled, true);
    } finally {
        Settings.findAll = async () => ({ emailRequired: true });
    }
});

test('admin routes require verified email for administrators other than Admin', async () => {
    const req = {
        session: { user: 'another-admin', role: 'admin', emailVerified: false },
        originalUrl: '/admin'
    };
    const res = makeResponse();
    let nextCalled = false;

    await requireAdmin(req, res, () => { nextCalled = true; });

    assert.equal(res.redirectUrl, '/auth/account?status=email-required');
    assert.equal(nextCalled, false);
});

test('regular application routes require verified email for administrators other than Admin', async () => {
    const req = {
        session: { user: 'another-admin', role: 'admin', emailVerified: false },
        originalUrl: '/'
    };
    const res = makeResponse();
    let nextCalled = false;

    await requireLogin(req, res, () => { nextCalled = true; });

    assert.equal(res.redirectUrl, '/auth/account?status=email-required');
    assert.equal(nextCalled, false);
});

test('the Admin account can access admin routes without a verified email', async () => {
    const req = {
        session: { user: 'Admin', role: 'admin', emailVerified: false },
        originalUrl: '/admin'
    };
    const res = makeResponse();
    let nextCalled = false;

    await requireAdmin(req, res, () => { nextCalled = true; });

    assert.equal(res.redirectUrl, null);
    assert.equal(nextCalled, true);
});

test('the Admin account can access regular routes without a verified email', async () => {
    const req = {
        session: { user: 'Admin', role: 'admin', emailVerified: false },
        originalUrl: '/'
    };
    const res = makeResponse();
    let nextCalled = false;

    await requireLogin(req, res, () => { nextCalled = true; });

    assert.equal(res.redirectUrl, null);
    assert.equal(nextCalled, true);
});