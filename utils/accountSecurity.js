const crypto = require('crypto');

function createOneTimeToken() {
    const token = crypto.randomBytes(32).toString('base64url');
    return { token, tokenHash: hashToken(token) };
}

function hashToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function normalizeEmail(email) {
    return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function isValidEmail(email) {
    return typeof email === 'string'
        && email.length <= 254
        && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(email);
}

function hasVerifiedEmail(user) {
    return Boolean(user && user.emailVerified === true && isValidEmail(user.email));
}

function isEmailExemptAdmin(user) {
    return Boolean(user && user.username === 'Admin' && user.role === 'admin');
}

function isEmailVerificationExempt(user) {
    return isEmailExemptAdmin(user) || Boolean(user && user.emailVerificationExempt === true);
}

function isValidPassword(password) {
    return typeof password === 'string'
        && password.length >= 8
        && Buffer.byteLength(password, 'utf8') <= 72;
}

module.exports = {
    createOneTimeToken,
    hashToken,
    normalizeEmail,
    isValidEmail,
    hasVerifiedEmail,
    isEmailExemptAdmin,
    isEmailVerificationExempt,
    isValidPassword
};