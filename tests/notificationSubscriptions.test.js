const test = require('node:test');
const assert = require('node:assert/strict');
const {
    normalizeSubscriptions,
    getSubscriptionId,
    getSubscriptionLabel,
    findSubscriptionById,
    buildSubscriptionRemovalUpdate
} = require('../utils/notificationSubscriptions');

const currentSubscription = {
    endpoint: 'https://push.example.test/device/one',
    keys: { p256dh: 'public-key', auth: 'auth-key' }
};

test('subscriptions include legacy records once and expose only a stable opaque id', () => {
    const user = {
        subscriptions: [currentSubscription],
        subscription: currentSubscription
    };
    const subscriptions = normalizeSubscriptions(user);

    assert.equal(subscriptions.length, 1);
    assert.equal(findSubscriptionById(user, getSubscriptionId(currentSubscription)).endpoint, currentSubscription.endpoint);
    assert.match(getSubscriptionId(currentSubscription), /^[a-f0-9]{64}$/);
    assert.notEqual(getSubscriptionId(currentSubscription), currentSubscription.endpoint);
    assert.equal(getSubscriptionLabel(currentSubscription), 'push.example.test');
    assert.equal(getSubscriptionLabel({
        ...currentSubscription,
        deviceInfo: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36' }
    }), 'Chrome · Windows (push.example.test)');
});

test('removing a legacy subscription only clears the matching legacy entry', () => {
    const matchingLegacy = buildSubscriptionRemovalUpdate({ subscription: currentSubscription }, currentSubscription);
    assert.deepEqual(matchingLegacy.$pull, { subscriptions: { endpoint: currentSubscription.endpoint } });
    assert.deepEqual(matchingLegacy.$unset, { subscription: '' });

    const otherLegacy = buildSubscriptionRemovalUpdate({ subscription: { endpoint: 'https://push.example.test/device/two' } }, currentSubscription);
    assert.equal(otherLegacy.$unset, undefined);
});