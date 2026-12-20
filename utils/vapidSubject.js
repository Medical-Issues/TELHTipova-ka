const DEFAULT_VAPID_SUBJECT = 'mailto:admin@example.com';

function getVapidSubject(env = process.env) {
    const subject = (env.VAPID_SUBJECT || env.SERVER_ORIGIN || '').trim();
    return /^(https:\/\/|mailto:)/i.test(subject) ? subject : DEFAULT_VAPID_SUBJECT;
}

module.exports = { getVapidSubject };