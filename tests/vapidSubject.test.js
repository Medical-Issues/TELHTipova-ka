const test = require('node:test');
const assert = require('node:assert/strict');
const { getVapidSubject } = require('../utils/vapidSubject');

test('local HTTP origin falls back to a valid mailto VAPID subject', () => {
    assert.equal(
        getVapidSubject({ SERVER_ORIGIN: 'http://localhost:3000' }),
        'mailto:veselsky.honza@gmail.com'
    );
});

test('HTTPS origin remains a valid default VAPID subject', () => {
    assert.equal(
        getVapidSubject({ SERVER_ORIGIN: 'https://tipovacka.example' }),
        'https://tipovacka.example'
    );
});

test('explicit VAPID subject takes precedence over the server origin', () => {
    assert.equal(
        getVapidSubject({
            VAPID_SUBJECT: 'mailto:admin@example.test',
            SERVER_ORIGIN: 'http://localhost:3000'
        }),
        'mailto:admin@example.test'
    );
});