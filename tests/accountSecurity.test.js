const test = require('node:test');
const assert = require('node:assert/strict');
const {
    createOneTimeToken,
    hashToken,
    normalizeEmail,
    isValidEmail,
    isValidPassword,
    hasVerifiedEmail,
    isEmailExemptAdmin,
    isEmailVerificationExempt
} = require('../utils/accountSecurity');

test('one-time reset tokens are random and stored as a SHA-256 digest', () => {
    const first = createOneTimeToken();
    const second = createOneTimeToken();

    assert.match(first.token, /^[A-Za-z0-9_-]{43}$/);
    assert.match(first.tokenHash, /^[a-f0-9]{64}$/);
    assert.equal(first.tokenHash, hashToken(first.token));
    assert.notEqual(first.token, first.tokenHash);
    assert.notEqual(first.token, second.token);
});

test('email addresses are normalized and validated before use', () => {
    assert.equal(normalizeEmail('  Fan@example.com '), 'fan@example.com');
    assert.equal(isValidEmail('fan@example.com'), true);
    assert.equal(isValidEmail('fan@example.com,other@example.com'), false);
    assert.equal(isValidEmail('not-an-email'), false);
    assert.equal(isValidEmail(`${'a'.repeat(245)}@example.com`), false);
});

test('only accounts with a valid verified email satisfy the account requirement', () => {
    assert.equal(hasVerifiedEmail({}), false);
    assert.equal(hasVerifiedEmail({ email: 'fan@example.com', emailVerified: false }), false);
    assert.equal(hasVerifiedEmail({ email: 'not-an-email', emailVerified: true }), false);
    assert.equal(hasVerifiedEmail({ email: 'fan@example.com', emailVerified: true }), true);
});

test('only the Admin account is exempt from the verified email requirement', () => {
    assert.equal(isEmailExemptAdmin({ username: 'Admin', role: 'admin' }), true);
    assert.equal(isEmailExemptAdmin({ username: 'admin', role: 'admin' }), false);
    assert.equal(isEmailExemptAdmin({ username: 'AnotherAdmin', role: 'admin' }), false);
    assert.equal(isEmailExemptAdmin({ username: 'Admin', role: 'user' }), false);
});

test('admin-created accounts can be explicitly exempt from email verification', () => {
    assert.equal(isEmailVerificationExempt({ username: 'no-email', role: 'user', emailVerificationExempt: true }), true);
    assert.equal(isEmailVerificationExempt({ username: 'regular-user', role: 'user' }), false);
    assert.equal(isEmailVerificationExempt({ username: 'Admin', role: 'admin' }), true);
});

test('new passwords respect bcrypt length limits', () => {
    assert.equal(isValidPassword('12345678'), true);
    assert.equal(isValidPassword('short'), false);
    assert.equal(isValidPassword('é'.repeat(36)), true);
    assert.equal(isValidPassword('é'.repeat(37)), false);
    assert.equal(isValidPassword(undefined), false);
});