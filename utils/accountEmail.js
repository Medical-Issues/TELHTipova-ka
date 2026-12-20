const nodemailer = require('nodemailer');

function getPublicOrigin() {
    const configuredOrigin = process.env.SERVER_ORIGIN;
    if (!configuredOrigin) throw new Error('SERVER_ORIGIN není nakonfigurován.');

    const origin = new URL(configuredOrigin);
    const isLocalOrigin = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
    if ((origin.protocol !== 'https:' && !(origin.protocol === 'http:' && isLocalOrigin))
        || origin.username || origin.password || (origin.pathname !== '/' && origin.pathname !== '')) {
        throw new Error('SERVER_ORIGIN není platná adresa aplikace.');
    }
    return origin.origin;
}

async function sendAccountEmail({ to, subject, text, html }) {
    const host = process.env.SMTP_HOST;
    const from = process.env.SMTP_FROM;
    if (!host || !from) throw new Error('SMTP_HOST a SMTP_FROM nejsou nakonfigurovány.');

    const port = Number(process.env.SMTP_PORT || 587);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('SMTP_PORT není platný.');
    }

    const auth = process.env.SMTP_USER && process.env.SMTP_PASS
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        : undefined;
    if (Boolean(process.env.SMTP_USER) !== Boolean(process.env.SMTP_PASS)) {
        throw new Error('SMTP_USER a SMTP_PASS musí být nastavené společně.');
    }
    const transporter = nodemailer.createTransport({
        host,
        port,
        secure: process.env.SMTP_SECURE === 'true' || port === 465,
        ...(auth ? { auth } : {})
    });

    return transporter.sendMail({ from, to, subject, text, html });
}

module.exports = { getPublicOrigin, sendAccountEmail };