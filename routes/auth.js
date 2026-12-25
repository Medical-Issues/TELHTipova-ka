const path = require('path');
const fs = require('fs');
const bcrypt = require("bcrypt");
const express = require("express");
const { rateLimit } = require('express-rate-limit');
const router = express.Router();
const escapeHtml = require('escape-html');
const { renderErrorHtml, logUserAction, logAdminAction, requireLogin } = require("../utils/fileUtils");
const { Settings, Users } = require('../utils/mongoDataAccess');
const { createOneTimeToken, hashToken, normalizeEmail, isValidEmail, isValidPassword, hasVerifiedEmail, isEmailVerificationExempt } = require('../utils/accountSecurity');
const { isEmailRequired } = require('../utils/emailRequirement');
const { getPublicOrigin, sendAccountEmail } = require('../utils/accountEmail');
const { normalizeSubscriptions, getSubscriptionId, getSubscriptionLabel, findSubscriptionById, buildSubscriptionRemovalUpdate } = require('../utils/notificationSubscriptions');
const { NOTIFICATION_CATEGORIES, REMINDER_PRESETS, getNotificationPreferences, parseNotificationPreferences } = require('../utils/notificationPreferences');

const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
const EMAIL_VERIFICATION_TTL_MS = 30 * 60 * 1000;
const forgotPasswordLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: 'Příliš mnoho žádostí o obnovu hesla. Zkuste to prosím později.'
});
const registrationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: true,
    legacyHeaders: false,
    message: 'Příliš mnoho pokusů o registraci. Zkuste to prosím později.'
});

function ensureCsrfToken(req) {
    if (!req.session.csrfToken) {
        req.session.csrfToken = require('crypto').randomBytes(32).toString('hex');
    }
    return req.session.csrfToken;
}

function hasValidCsrfToken(req) {
    const token = req.body?._csrf || req.headers['x-csrf-token'];
    return typeof token === 'string' && token.length > 0 && token === req.session.csrfToken;
}

function renderSimpleAuthPage(title, body) {
    return `<!DOCTYPE html><html lang="cs"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>${title} – Tipovačka</title><link rel="stylesheet" href="/css/modern-design.css"><link rel="icon" href="/images/logo.png"><style>.account-shell{max-width:760px;margin:40px auto;padding:24px}.account-card{margin:18px 0;padding:24px;border:1px solid var(--border-subtle,#334155);border-radius:16px;background:var(--surface-card,#111827)}.account-card h2{margin-top:0}.account-form{display:grid;gap:14px}.account-form label{display:grid;gap:6px}.account-form input{width:100%;padding:12px;border:1px solid var(--border-subtle,#475569);border-radius:8px}.account-form button,.account-action{padding:10px 16px;border:0;border-radius:8px;cursor:pointer}.account-notice{padding:12px;border-radius:8px;background:rgba(34,197,94,.12)}.account-error{background:rgba(239,68,68,.12)}.account-device{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid var(--border-subtle,#334155)}.account-device form{margin:0}.account-muted{color:var(--text-muted,#94a3b8)}.account-nav{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}.notification-option{display:flex!important;align-items:center;gap:10px;padding:8px 0}.notification-option input{width:auto!important;padding:0!important;margin:0}.notification-options{display:grid;gap:2px}.notification-reminder-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(190px,auto);align-items:center;gap:12px}.notification-reminder-row select{max-width:100%;padding:8px 10px;border:1px solid var(--border-subtle,#475569);border-radius:8px;background:var(--surface-card,#111827);color:inherit}.notification-mode{margin:0;padding:14px;border:1px solid var(--border-subtle,#334155);border-radius:10px}.notification-mode legend{padding:0 6px}.notification-mode label{display:flex;align-items:flex-start;gap:8px;padding:6px 0}.notification-mode input{width:auto;padding:0;margin-top:4px}@media(max-width:520px){.notification-reminder-row{grid-template-columns:1fr}}</style></head><body class="usersite"><main class="account-shell"><div class="account-nav"><a href="/">← Zpět do tipovačky</a><a href="/auth/logout">Odhlásit</a></div><h1>${title}</h1>${body}</main></body></html>`;
}

function renderForgotPasswordPage(req, notice = '') {
    const csrfToken = escapeHtml(ensureCsrfToken(req));
    const noticeHtml = notice ? `<p class="account-notice">${escapeHtml(notice)}</p>` : '';
    return renderSimpleAuthPage('Zapomenuté heslo', `<section class="account-card"><p>Zadejte e-mail, který jste ověřili ve svém účtu. Pokud je přiřazen k účtu, pošleme odkaz pro nastavení nového hesla.</p>${noticeHtml}<form class="account-form" method="POST" action="/auth/forgot-password"><input type="hidden" name="_csrf" value="${csrfToken}"><label>E-mail<input type="email" name="email" autocomplete="email" maxlength="254" required></label><button type="submit">Odeslat odkaz</button></form></section><a href="/auth/login">Zpět na přihlášení</a>`);
}

async function ensureVerifiedEmailIndex(collection) {
    await collection.createIndex({ email: 1 }, {
        unique: true,
        partialFilterExpression: { emailVerified: true, email: { $type: 'string' } }
    });
}

function renderAccountPage(req, user, notice = '') {
    const csrfToken = escapeHtml(ensureCsrfToken(req));
    const emailRequired = req.emailRequired !== false && !isEmailVerificationExempt(user) && !hasVerifiedEmail(user)
        ? '<p class="account-notice">Pro pokračování v používání tipovačky je potřeba doplnit a ověřit e-mail. Ověřená adresa bude sloužit také k obnově hesla.</p>'
        : '';
    const verifiedEmail = user.emailVerified && user.email
        ? `<p>Ověřený e-mail: <strong>${escapeHtml(user.email)}</strong></p>`
        : '<p class="account-muted">E-mail zatím není ověřený. Pro obnovu hesla musí být ověřen.</p>';
    const pendingEmail = user.emailChange?.email
        ? `<p class="account-muted">Čeká se na potvrzení adresy ${escapeHtml(user.emailChange.email)}. Platnost odkazu je 30 minut.</p>`
        : '';
    const noticeHtml = notice ? `<p class="account-notice">${escapeHtml(notice)}</p>` : '';
    const subscriptions = normalizeSubscriptions(user);
    const notificationPreferences = getNotificationPreferences(user);
    const notificationCategoryFields = NOTIFICATION_CATEGORIES.map(({ key, label }) => `
            <label class="notification-option"><input type="checkbox" name="categories" value="${key}" ${notificationPreferences.categories[key] ? 'checked' : ''}><span>${escapeHtml(label)}</span></label>
        `).join('');
    const reminderTimeFields = REMINDER_PRESETS.map(({ minutes, label }) => `
            <div class="notification-reminder-row"><label class="notification-option"><input type="checkbox" name="reminderMinutes" value="${minutes}" ${notificationPreferences.reminderMinutes.includes(minutes) ? 'checked' : ''}><span>${escapeHtml(label)} před začátkem</span></label><select name="reminderMode_${minutes}" aria-label="Připomínka ${escapeHtml(label)} před začátkem"><option value="only-missing" ${notificationPreferences.reminderModes[minutes] === 'only-missing' ? 'selected' : ''}>Jen pokud mi chybí tip</option><option value="all-games" ${notificationPreferences.reminderModes[minutes] === 'all-games' ? 'selected' : ''}>I když už mám tip</option></select></div>
        `).join('');
    const pendingEmailValue = !user.emailVerified ? (user.emailChange?.email || user.email || '') : '';
    const emailFieldLabel = user.emailVerified ? 'Nový e-mail' : 'E-mail';
    const subscriptionRows = subscriptions.length
        ? subscriptions.map(subscription => `<div class="account-device"><span>${escapeHtml(getSubscriptionLabel(subscription))}</span><form method="POST" action="/auth/account/notifications/${getSubscriptionId(subscription)}/remove" onsubmit="return confirm('Odebrat toto zařízení z push notifikací?')"><input type="hidden" name="_csrf" value="${csrfToken}"><button class="account-action" type="submit">Odebrat zařízení</button></form></div>`).join('')
        : '<p class="account-muted">K účtu nejsou uložené žádné aktivní odběry.</p>';

    return renderSimpleAuthPage('Nastavení účtu', `${noticeHtml}${emailRequired}
        <section class="account-card"><h2>E-mail pro obnovu hesla</h2>${verifiedEmail}${pendingEmail}<form class="account-form" method="POST" action="/auth/account/email"><input type="hidden" name="_csrf" value="${csrfToken}"><label>${emailFieldLabel}<input type="email" name="email" autocomplete="email" maxlength="254" value="${escapeHtml(pendingEmailValue)}" required></label><label>Potvrďte heslem<input type="password" name="currentPassword" autocomplete="current-password" required></label><button type="submit">Odeslat ověřovací odkaz</button></form></section>
        <section class="account-card"><h2>Změna hesla</h2><form class="account-form" method="POST" action="/auth/account/password"><input type="hidden" name="_csrf" value="${csrfToken}"><label>Současné heslo<input type="password" name="currentPassword" autocomplete="current-password" required></label><label>Nové heslo (alespoň 8 znaků)<input type="password" name="newPassword" autocomplete="new-password" minlength="8" maxlength="72" required></label><label>Nové heslo znovu<input type="password" name="confirmPassword" autocomplete="new-password" minlength="8" maxlength="72" required></label><button type="submit">Změnit heslo</button></form></section>
        <section class="account-card"><h2>Oznámení</h2><p class="account-muted">Vyber si, které automatické zprávy chceš dostávat. Push oznámení se týkají tohoto účtu a všech jeho připojených zařízení; novinky o verzi se zobrazují v aplikaci.</p><form class="account-form" method="POST" action="/auth/account/notifications"><input type="hidden" name="_csrf" value="${csrfToken}"><fieldset class="notification-mode"><legend>Typy oznámení</legend><div class="notification-options">${notificationCategoryFields}</div></fieldset><fieldset class="notification-mode"><legend>Časy připomínek před zápasem</legend><p class="account-muted">U každého času si vyber, zda připomenout jen chybějící tipy, nebo i zápasy, na které už máš natipováno. Nabídka začíná týden před zápasem.</p><div class="notification-options">${reminderTimeFields}</div><p class="account-muted">Potvrzení, že máš všechny tipy hotové, se posílá při zapnuté připomínce 1 hodinu před začátkem a zapnuté kategorii potvrzení výše.</p></fieldset><button type="submit">Uložit nastavení oznámení</button></form></section>
        <section class="account-card"><h2>Push notifikace · zařízení</h2><p class="account-muted">Odebráním se zařízení přestane dostávat push zprávy z tohoto účtu. Samotné nastavení prohlížeče se tím nemění.</p>${subscriptionRows}</section>`);
}

// Jednoduchý brute force protection - max 5 pokusů za 15 minut na IP
const loginAttempts = new Map();

// Tracking neúspěšných admin přihlášení - critical alert po 5 pokusech
const adminLoginAttempts = new Map();

// Funkce pro logování neúspěšných pokusů do MongoDB
async function logFailedLogin(ip, username, reason, req = null) {
    try {
        const { connectToDatabase } = require('../config/database');
        const db = await connectToDatabase();
        const logsCollection = db.collection('failed_logins');
        
        await logsCollection.insertOne({
            timestamp: new Date(),
            ip: ip,
            username: username || 'unknown',
            reason: reason, // 'user_not_found' nebo 'wrong_password'
            userAgent: req?.get?.('User-Agent') || 'unknown'
        });
    } catch (error) {
        // Ignorovat chyby logování - nesmí blokovat přihlášení
        console.error('Failed to log failed login:', error.message);
    }
}

function checkBruteForce(req, res, next) {
    const ip = req.ip || req.connection.remoteAddress;
    const now = Date.now();
    
    if (!loginAttempts.has(ip)) {
        loginAttempts.set(ip, []);
    }
    
    const attempts = loginAttempts.get(ip);
    // Odstranit staré pokusy (> 15 minut)
    const recentAttempts = attempts.filter(time => now - time < 15 * 60 * 1000);
    loginAttempts.set(ip, recentAttempts);
    
    if (recentAttempts.length >= 5) {
        return res.status(429).send("Příliš mnoho pokusů o přihlášení. Dostáváš 15 minut osobní trest na vychladnutí, ty netrpělivý kreténe.");
    }
    
    next();
}
router.get("/register", async (req, res) => {
    // Generate CSRF token if it doesn't exist
    if (!req.session.csrfToken) {
        req.session.csrfToken = require('crypto').randomBytes(32).toString('hex');
    }
    
    // Read the HTML file and inject the CSRF token
    const htmlPath = path.join(__dirname, "../views/register.html");
    const html = fs.readFileSync(htmlPath, 'utf8');
    const emailRequired = await isEmailRequired();
    const htmlWithToken = html
        .replace('<input type="hidden" name="_csrf" id="csrfToken" value="">',
            `<input type="hidden" name="_csrf" id="csrfToken" value="${req.session.csrfToken}">`)
        .replace('__EMAIL_REQUIRED__', String(emailRequired))
        .replace('__EMAIL_OPTIONAL__', emailRequired ? '' : ' (volitelný)');
    res.send(htmlWithToken);
});
router.post("/register", express.urlencoded({ extended: true }), registrationLimiter, async (req, res) => {
    // Pro localhost vývoj úplně vynecháme CSRF kontrolu
    const isLocalhost = req.hostname === 'localhost' || req.hostname === '127.0.0.1';
    
    if (!isLocalhost) {
        // CSRF kontrola jen pro produkci
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            return res.status(403).send('Neplatný CSRF token – nezkoušej na nás žádný levárny mimo pravidla, ty zmrde.');
        }
    }
    
    let {username, password} = req.body;
    const email = normalizeEmail(req.body?.email);
    
    // Validace - username musí být string
    if (typeof username !== 'string' || typeof password !== 'string') {
        return renderErrorHtml(res, "Poslal jsi úplnou hovadinu, tohle server nepřečte. Zkontroluj data, ty kopyto.", 400);
    }
    
    // Odstranit mezery
    username = username.trim();
    
    if (!username || !password) {
        return renderErrorHtml(res, "Bez jména a hesla se na soupisku nedostaneš. Vyplň obojí, ty lenochu.", 400);
    }
    const settings = await Settings.findAll();
    const emailRequired = settings?.emailRequired !== false;
    if ((emailRequired && !email) || (email && !isValidEmail(email))) {
        return res.redirect('/auth/register?error=email');
    }
    
    // Kontrola, zda jsou registrace blokovány
    if (settings && settings.registrationsBlocked) {
        return renderErrorHtml(res, "Přestupové okno je zavřené – admin teď nové registrace zablokoval. Zkus zaklepat na kabinu později.", 403);
    }
    
    // Kontrola existence uživatele v MongoDB
    const existingUser = await Users.findOne({ username: username.toString() });
    
    if (existingUser) {
        return res.redirect('/auth/register?error=1');
    }

    try {
        const collection = await Users.getCollection();
        let publicOrigin = null;
        let verification = null;
        if (email) {
            await ensureVerifiedEmailIndex(collection);
            const emailInUse = await collection.findOne({
                $or: [
                    { email },
                    { 'emailChange.email': email, 'emailChange.expiresAt': { $gt: new Date() } }
                ]
            });
            if (emailInUse) return res.redirect('/auth/register?error=email');

            if (!process.env.SMTP_HOST || !process.env.SMTP_FROM) {
                console.error('[auth] Registrace není nakonfigurována pro ověření e-mailu: SMTP není nakonfigurováno.');
                return renderErrorHtml(res, 'Registrace momentálně nemůže odeslat ověřovací e-mail. Zkuste to prosím později.', 503);
            }
            try {
                publicOrigin = getPublicOrigin();
            } catch (error) {
                console.error('[auth] Registrace není nakonfigurována pro ověření e-mailu:', error.message);
                return renderErrorHtml(res, 'Registrace momentálně nemůže odeslat ověřovací e-mail. Zkuste to prosím později.', 503);
            }
            const { token, tokenHash: tokenDigest } = createOneTimeToken();
            verification = { token, tokenDigest, expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS) };
        }

        const hashedPassword = await bcrypt.hash(password, 10);
        const newUser = {
            username,
            password: hashedPassword,
            role: "user",
            correct: 0,
            total: 0,
        };
        if (verification) {
            newUser.emailChange = {
                email,
                tokenHash: verification.tokenDigest,
                expiresAt: verification.expiresAt
            };
        }
        
        // Uložení do MongoDB
        await collection.insertOne(newUser);

        if (verification) {
            try {
                const verifyUrl = `${publicOrigin}/auth/verify-email?token=${encodeURIComponent(verification.token)}`;
                await sendAccountEmail({
                    to: email,
                    subject: 'Ověření e-mailu – Tipovačka',
                    text: `Pro ověření e-mailu otevřete tento odkaz (platí 30 minut): ${verifyUrl}`,
                    html: `<p>Pro ověření e-mailu klikněte na následující odkaz. Platí 30 minut.</p><p><a href="${verifyUrl}">Ověřit e-mail</a></p>`
                });
            } catch (error) {
                await collection.deleteOne({ username, 'emailChange.tokenHash': verification.tokenDigest });
                console.error('[auth] Registrační ověřovací e-mail se nepodařilo odeslat:', error.message);
                return renderErrorHtml(res, 'Ověřovací e-mail se nepodařilo odeslat. Registraci zkuste později.', 503);
            }
        }

        await logUserAction(username, "REGISTER", `Registrace nového uživatele: ${username}`, 'user', null, req, 'info', true);

        res.redirect('/auth/login?registered=1');
    } catch (err) {
        console.error(err);
        await logUserAction(username, "REGISTER", `Neúspěšná registrace: ${username} - ${err.message}`, 'user', null, req, 'error', false);
        await renderErrorHtml(res, "Při zápisu na soupisku se zasekla tiskárna na svazu. Zkus se zaregistrovat za chvíli.");
    }
});

router.get("/login", (req, res) => {
    // Generate CSRF token if it doesn't exist
    if (!req.session.csrfToken) {
        req.session.csrfToken = require('crypto').randomBytes(32).toString('hex');
    }
    
    // Read the HTML file and inject the CSRF token
    const htmlPath = path.join(__dirname, "../views/login.html");
    const html = fs.readFileSync(htmlPath, 'utf8');
    const htmlWithToken = html.replace('<input type="hidden" name="_csrf" id="csrfToken" value="">', 
        `<input type="hidden" name="_csrf" id="csrfToken" value="${req.session.csrfToken}">`);
    res.send(htmlWithToken);
});

router.post('/login', express.urlencoded({ extended: true }), checkBruteForce, async (req, res) => {
    // Pro localhost vývoj úplně vynecháme CSRF kontrolu
    const isLocalhost = req.hostname === 'localhost' || req.hostname === '127.0.0.1';
    
    if (!isLocalhost) {
        // CSRF kontrola jen pro produkci
        if (!req.body._csrf || req.body._csrf !== req.session.csrfToken) {
            console.error('CSRF failed - User:', req.body.username, 'Token:', req.body._csrf, 'Session:', req.session.csrfToken);
            return res.status(403).send('Neplatný CSRF token – nezkoušej na nás žádný levárny mimo pravidla, ty zmrde.');
        }
    }
    
    let {username, password} = req.body;
    
    // Validace - username musí být string
    if (typeof username !== 'string' || typeof password !== 'string') {
        return res.redirect('/auth/login?error=1');
    }
    
    username = username.trim();
    
    // Načtení uživatele z MongoDB - explicitně jako string
    const user = await Users.findOne({ username: username.toString() });

    if (!user) {
        // Zaznamenat neúspěšný pokus
        const ip = req.ip || req.connection.remoteAddress;
        if (loginAttempts.has(ip)) {
            loginAttempts.get(ip).push(Date.now());
        }
        // Logovat do DB
        await logFailedLogin(ip, username, 'user_not_found', req);
        await logUserAction(username, "LOGIN", `Neúspěšné přihlášení: uživatel nenalezen - ${username}`, 'user', null, req, 'warning', false);
        return res.redirect('/auth/login?error=1');
    }

    // Pokud se jedná o admin účet, trackingovat neúspěšné pokusy
    if (user.role === 'admin') {
        const ip = req.ip || req.connection.remoteAddress;
        const key = `${ip}:${username}`;
        
        if (!adminLoginAttempts.has(key)) {
            adminLoginAttempts.set(key, []);
        }
        
        const attempts = adminLoginAttempts.get(key);
        const now = Date.now();
        
        // Odstranit staré pokusy (> 1 hodina)
        const recentAttempts = attempts.filter(time => now - time < 60 * 60 * 1000);
        adminLoginAttempts.set(key, recentAttempts);
        
        // Přidat aktuální pokus
        recentAttempts.push(now);
        
        // Pokud je to 5. pokus, poslat critical alert
        if (recentAttempts.length === 5) {
            await logAdminAction(username, "BRUTE_FORCE_SUSPECTED", `5 neúspěšných pokusů o admin přihlášení z IP: ${ip}`, 'admin', null, req, 'critical', false);
        }
    }

    const passwordMatch = await bcrypt.compare(password, user.password);

    if (!passwordMatch) {
        // Zaznamenat neúspěšný pokus
        const ip = req.ip || req.connection.remoteAddress;
        if (loginAttempts.has(ip)) {
            loginAttempts.get(ip).push(Date.now());
        }
        // Logovat do DB
        await logFailedLogin(ip, username, 'wrong_password', req);
        await logUserAction(username, "LOGIN", `Neúspěšné přihlášení: špatné heslo - ${username}`, 'user', null, req, 'warning', false);
        return res.redirect("/auth/login?error=1");
    }

    // Reset admin pokusů po úspěšném přihlášení
    if (user.role === 'admin') {
        const ip = req.ip || req.connection.remoteAddress;
        const key = `${ip}:${username}`;
        adminLoginAttempts.delete(key);
    }

    // Reset pokusů po úspěšném přihlášení
    const ip = req.ip || req.connection.remoteAddress;
    loginAttempts.delete(ip);

    req.session.user = username;
    req.session.role = user.role || "user";
    req.session.emailVerified = hasVerifiedEmail(user);
    req.session.emailVerificationExempt = isEmailVerificationExempt(user);

    await logUserAction(username, "LOGIN", `Úspěšné přihlášení uživatele: ${username}`, 'user', null, req, 'info', true);
    const emailRequired = await isEmailRequired();

    req.session.save((err) => {
        if (err) {
            console.error('Chyba při ukládání session:', err);
            return renderErrorHtml(res, "Brankář serveru dostal jesle a přihlášení spadlo. Zkus to za chvíli znovu.");
        }

        res.redirect(!emailRequired || req.session.emailVerified || req.session.emailVerificationExempt ? '/' : '/auth/account?status=email-required');

    });
});

router.get('/account', requireLogin, async (req, res) => {
    const user = await Users.findOne({ username: req.session.user });
    if (!user) return res.status(404).send('Uživatelský účet nebyl nalezen.');
    req.session.emailVerified = hasVerifiedEmail(user);
    req.session.emailVerificationExempt = isEmailVerificationExempt(user);

    const messages = {
        'password-changed': 'Heslo bylo změněno.',
        'email-verified': 'E-mail byl úspěšně ověřen.',
        'device-removed': 'Odběr zařízení byl odebrán.',
        'notifications-saved': 'Nastavení oznámení bylo uloženo.',
        'email-required': 'Než budete pokračovat, doplňte a ověřte svůj e-mail.'
    };
    res.send(renderAccountPage(req, user, messages[req.query.status] || ''));
});

router.post('/account/notifications', requireLogin, async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).send('Neplatný CSRF token.');

    try {
        const preferences = parseNotificationPreferences(req.body || {});
        const collection = await Users.getCollection();
        const result = await collection.updateOne(
            { username: req.session.user },
            { $set: { notificationPreferences: preferences, updatedAt: new Date() } }
        );
        if (!result.matchedCount) return res.status(404).send('Uživatelský účet nebyl nalezen.');
        res.redirect('/auth/account?status=notifications-saved');
    } catch (error) {
        console.error('[auth] Uložení nastavení oznámení selhalo:', error.message);
        const user = await Users.findOne({ username: req.session.user });
        res.status(500).send(renderAccountPage(req, user || {}, 'Nastavení oznámení se nepodařilo uložit. Zkuste to prosím znovu.'));
    }
});

router.post('/account/password', requireLogin, async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).send('Neplatný CSRF token.');
    const { currentPassword, newPassword, confirmPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string' || newPassword !== confirmPassword) {
        const user = await Users.findOne({ username: req.session.user });
        return res.status(400).send(renderAccountPage(req, user, 'Zkontrolujte zadaná hesla.'));
    }
    if (!isValidPassword(newPassword)) {
        const user = await Users.findOne({ username: req.session.user });
        return res.status(400).send(renderAccountPage(req, user, 'Nové heslo musí mít alespoň 8 znaků a nejvýše 72 bajtů.'));
    }

    const user = await Users.findOne({ username: req.session.user });
    if (!user || !(await bcrypt.compare(currentPassword, user.password))) {
        return res.status(400).send(renderAccountPage(req, user || {}, 'Současné heslo není správné.'));
    }

    const collection = await Users.getCollection();
    await collection.updateOne(
        { username: req.session.user },
        { $set: { password: await bcrypt.hash(newPassword, 10), updatedAt: new Date() }, $unset: { passwordReset: '' } }
    );
    res.redirect('/auth/account?status=password-changed');
});

router.post('/account/email', requireLogin, async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).send('Neplatný CSRF token.');
    const email = normalizeEmail(req.body?.email);
    const currentPassword = req.body?.currentPassword;
    const user = await Users.findOne({ username: req.session.user });
    if (!user || typeof currentPassword !== 'string' || !(await bcrypt.compare(currentPassword, user.password))) {
        return res.status(400).send(renderAccountPage(req, user || {}, 'Současné heslo není správné.'));
    }
    if (!isValidEmail(email)) {
        return res.status(400).send(renderAccountPage(req, user, 'Zadejte platnou e-mailovou adresu.'));
    }
    if (user.email === email && user.emailVerified) {
        return res.send(renderAccountPage(req, user, 'Tato adresa je již ověřená.'));
    }

    const collection = await Users.getCollection();
    try {
        await ensureVerifiedEmailIndex(collection);
        const addressInUse = await collection.findOne({
            username: { $ne: req.session.user },
            $or: [
                { email },
                { 'emailChange.email': email, 'emailChange.expiresAt': { $gt: new Date() } }
            ]
        });
        if (addressInUse) return res.status(400).send(renderAccountPage(req, user, 'Tato e-mailová adresa už je přiřazená k jinému účtu.'));

        const { token, tokenHash: tokenDigest } = createOneTimeToken();
        const expiresAt = new Date(Date.now() + EMAIL_VERIFICATION_TTL_MS);
        await collection.updateOne(
            { username: req.session.user },
            { $set: { emailChange: { email, tokenHash: tokenDigest, expiresAt }, updatedAt: new Date() } }
        );

        try {
            const verifyUrl = `${getPublicOrigin()}/auth/verify-email?token=${encodeURIComponent(token)}`;
            await sendAccountEmail({
                to: email,
                subject: 'Ověření e-mailu – Tipovačka',
                text: `Pro ověření e-mailu otevřete tento odkaz (platí 30 minut): ${verifyUrl}`,
                html: `<p>Pro ověření e-mailu klikněte na následující odkaz. Platí 30 minut.</p><p><a href="${verifyUrl}">Ověřit e-mail</a></p>`
            });
        } catch (error) {
            await collection.updateOne({ username: req.session.user, 'emailChange.tokenHash': tokenDigest }, { $unset: { emailChange: '' } });
            console.error('[auth] E-mail pro ověření se nepodařilo odeslat:', error.message);
            return res.status(503).send(renderAccountPage(req, user, 'Ověřovací e-mail se nepodařilo odeslat. Zkuste to později.'));
        }
        return res.send(renderAccountPage(req, { ...user, emailChange: { email } }, 'Ověřovací odkaz byl odeslán a platí 30 minut.'));
    } catch (error) {
        console.error('[auth] Nastavení ověřeného e-mailu selhalo:', error.message);
        return res.status(500).send(renderAccountPage(req, user, 'E-mail se nepodařilo nastavit. Zkuste to později.'));
    }
});

router.get('/verify-email', async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return res.status(400).send('Ověřovací odkaz je neplatný nebo již vypršel.');

    try {
        const collection = await Users.getCollection();
        await ensureVerifiedEmailIndex(collection);
        const tokenDigest = hashToken(token);
        const user = await collection.findOne({
            'emailChange.tokenHash': tokenDigest,
            'emailChange.expiresAt': { $gt: new Date() }
        });
        if (!user) return res.status(400).send('Ověřovací odkaz je neplatný nebo již vypršel.');

        await collection.updateOne(
            { username: user.username, 'emailChange.tokenHash': tokenDigest, 'emailChange.expiresAt': { $gt: new Date() } },
            {
                $set: { email: user.emailChange.email, emailVerified: true, updatedAt: new Date() },
                $unset: { emailChange: '', passwordReset: '' }
            }
        );
        if (req.session.user === user.username) {
            req.session.emailVerified = true;
            return req.session.save(error => {
                if (error) {
                    console.error('[auth] Session po ověření e-mailu se nepodařilo uložit:', error.message);
                    return res.status(500).send('E-mail byl ověřen, ale relaci se nepodařilo aktualizovat. Přihlaste se znovu.');
                }
                res.redirect('/auth/account?status=email-verified');
            });
        }
        res.send(renderSimpleAuthPage('E-mail ověřen', '<section class="account-card"><p>E-mail byl úspěšně ověřen. Nyní se můžete přihlásit.</p><a href="/auth/login">Přihlásit se</a></section>'));
    } catch (error) {
        console.error('[auth] Ověření e-mailu selhalo:', error.message);
        res.status(500).send('E-mail se nepodařilo ověřit. Zkuste to prosím později.');
    }
});

router.post('/account/notifications/:subscriptionId/remove', requireLogin, async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).send('Neplatný CSRF token.');
    if (!/^[a-f0-9]{64}$/.test(req.params.subscriptionId)) return res.status(400).send('Neplatný identifikátor zařízení.');

    const collection = await Users.getCollection();
    const user = await collection.findOne({ username: req.session.user });
    if (!user) return res.status(404).send('Uživatelský účet nebyl nalezen.');
    const subscription = findSubscriptionById(user, req.params.subscriptionId);
    if (!subscription) return res.status(404).send('Odběr zařízení nebyl nalezen.');

    await collection.updateOne({ username: req.session.user }, buildSubscriptionRemovalUpdate(user, subscription));
    res.redirect('/auth/account?status=device-removed');
});

router.get('/forgot-password', (req, res) => {
    res.send(renderForgotPasswordPage(req));
});

router.post('/forgot-password', forgotPasswordLimiter, async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).send('Neplatný CSRF token.');
    const email = normalizeEmail(req.body?.email);
    let publicOrigin;
    if (!process.env.SMTP_HOST || !process.env.SMTP_FROM) {
        console.error('[auth] Obnova hesla není nakonfigurovaná: SMTP není nakonfigurováno.');
        return res.status(503).send(renderForgotPasswordPage(req, 'E-mailová obnova není momentálně dostupná. Kontaktujte administrátora.'));
    }
    try {
        publicOrigin = getPublicOrigin();
    } catch (error) {
        console.error('[auth] Obnova hesla není nakonfigurovaná:', error.message);
        return res.status(503).send(renderForgotPasswordPage(req, 'E-mailová obnova není momentálně dostupná. Kontaktujte administrátora.'));
    }

    if (isValidEmail(email)) {
        try {
            const collection = await Users.getCollection();
            const user = await collection.findOne({ email, emailVerified: true });
            if (user) {
                const { token, tokenHash: tokenDigest } = createOneTimeToken();
                await collection.updateOne(
                    { username: user.username },
                    { $set: { passwordReset: { tokenHash: tokenDigest, expiresAt: new Date(Date.now() + PASSWORD_RESET_TTL_MS) } } }
                );
                try {
                    const resetUrl = `${publicOrigin}/auth/reset-password?token=${encodeURIComponent(token)}`;
                    await sendAccountEmail({
                        to: email,
                        subject: 'Obnova hesla – Tipovačka',
                        text: `Pro nastavení nového hesla otevřete tento odkaz (platí 30 minut): ${resetUrl}`,
                        html: `<p>Požádali jste o obnovu hesla. Odkaz platí 30 minut a lze jej použít pouze jednou.</p><p><a href="${resetUrl}">Nastavit nové heslo</a></p>`
                    });
                } catch (error) {
                    await collection.updateOne({ username: user.username, 'passwordReset.tokenHash': tokenDigest }, { $unset: { passwordReset: '' } });
                    console.error('[auth] E-mail pro obnovu hesla se nepodařilo odeslat:', error.message);
                }
            }
        } catch (error) {
            console.error('[auth] Žádost o obnovu hesla selhala:', error.message);
        }
    }
    res.send(renderForgotPasswordPage(req, 'Pokud je adresa ověřená a patří k účtu, odešleme na ni odkaz pro obnovu hesla.'));
});

router.get('/reset-password', async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return res.status(400).send('Odkaz pro obnovu hesla je neplatný nebo vypršel.');

    const collection = await Users.getCollection();
    const user = await collection.findOne({
        'passwordReset.tokenHash': hashToken(token),
        'passwordReset.expiresAt': { $gt: new Date() }
    });
    if (!user) return res.status(400).send('Odkaz pro obnovu hesla je neplatný nebo vypršel.');

    const csrfToken = escapeHtml(ensureCsrfToken(req));
    const safeToken = escapeHtml(token);
    res.send(renderSimpleAuthPage('Nastavení nového hesla', `<section class="account-card"><form class="account-form" method="POST" action="/auth/reset-password"><input type="hidden" name="_csrf" value="${csrfToken}"><input type="hidden" name="token" value="${safeToken}"><label>Nové heslo (alespoň 8 znaků)<input type="password" name="newPassword" autocomplete="new-password" minlength="8" maxlength="72" required></label><label>Nové heslo znovu<input type="password" name="confirmPassword" autocomplete="new-password" minlength="8" maxlength="72" required></label><button type="submit">Uložit nové heslo</button></form></section>`));
});

router.post('/reset-password', async (req, res) => {
    if (!hasValidCsrfToken(req)) return res.status(403).send('Neplatný CSRF token.');
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    const { newPassword, confirmPassword } = req.body || {};
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return res.status(400).send('Odkaz pro obnovu hesla je neplatný nebo vypršel.');
    if (typeof newPassword !== 'string' || newPassword !== confirmPassword || !isValidPassword(newPassword)) {
        return res.status(400).send('Hesla se musí shodovat, mít alespoň 8 znaků a nejvýše 72 bajtů.');
    }

    const collection = await Users.getCollection();
    const result = await collection.updateOne(
        { 'passwordReset.tokenHash': hashToken(token), 'passwordReset.expiresAt': { $gt: new Date() } },
        { $set: { password: await bcrypt.hash(newPassword, 10), updatedAt: new Date() }, $unset: { passwordReset: '' } }
    );
    if (!result.matchedCount) return res.status(400).send('Odkaz pro obnovu hesla je neplatný nebo vypršel.');
    res.send(renderSimpleAuthPage('Heslo změněno', '<section class="account-card"><p>Heslo bylo změněno. Nyní se můžete přihlásit.</p><a href="/auth/login">Přihlásit se</a></section>'));
});

router.get("/logout", (req, res) => {
    const username = req.session.user;
    req.session.destroy(async () => {
        if (username) {
            await logUserAction(username, "LOGOUT", `Odhlášení uživatele: ${username}`, 'user', null, req, 'info', true);
        }
        res.redirect('/auth/login');
    });
});

module.exports = router;

