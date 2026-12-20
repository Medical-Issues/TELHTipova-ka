const crypto = require('crypto');

function normalizeSubscriptions(user) {
    const subscriptions = Array.isArray(user?.subscriptions) ? [...user.subscriptions] : [];
    if (user?.subscription?.endpoint) subscriptions.push(user.subscription);

    const uniqueSubscriptions = new Map();
    subscriptions.forEach(subscription => {
        if (subscription?.endpoint && !uniqueSubscriptions.has(subscription.endpoint)) {
            uniqueSubscriptions.set(subscription.endpoint, subscription);
        }
    });
    return [...uniqueSubscriptions.values()];
}

function getSubscriptionId(subscription) {
    return crypto.createHash('sha256').update(String(subscription?.endpoint || '')).digest('hex');
}

function getSubscriptionLabel(subscription) {
    try {
        const provider = new URL(subscription.endpoint).hostname;
        const userAgent = subscription.deviceInfo?.userAgent || '';
        const browser = /Edg\//i.test(userAgent)
            ? 'Edge'
            : /OPR\//i.test(userAgent)
                ? 'Opera'
                : /Firefox\//i.test(userAgent)
                    ? 'Firefox'
                    : /CriOS|Chrome\//i.test(userAgent)
                        ? 'Chrome'
                        : /Safari\//i.test(userAgent)
                            ? 'Safari'
                            : '';
        const platform = /Android/i.test(userAgent)
            ? 'Android'
            : /iPhone|iPad|iPod/i.test(userAgent)
                ? 'iOS'
                : /Windows/i.test(userAgent)
                    ? 'Windows'
                    : /Macintosh|Mac OS X/i.test(userAgent)
                        ? 'macOS'
                        : /Linux/i.test(userAgent)
                            ? 'Linux'
                            : '';
        const device = [browser, platform].filter(Boolean).join(' · ');
        return device ? `${device} (${provider})` : provider;
    } catch (error) {
        return 'Neznámé zařízení';
    }
}

function findSubscriptionById(user, subscriptionId) {
    return normalizeSubscriptions(user).find(subscription => getSubscriptionId(subscription) === subscriptionId) || null;
}

function buildSubscriptionRemovalUpdate(user, subscription) {
    const update = { $pull: { subscriptions: { endpoint: subscription.endpoint } } };
    if (user?.subscription?.endpoint === subscription.endpoint) update.$unset = { subscription: '' };
    return update;
}

module.exports = {
    normalizeSubscriptions,
    getSubscriptionId,
    getSubscriptionLabel,
    findSubscriptionById,
    buildSubscriptionRemovalUpdate
};