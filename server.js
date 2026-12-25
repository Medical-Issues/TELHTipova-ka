require('dotenv').config();

// Debug mód pro vypnutí obrázků
const DEBUG_NO_IMAGES = process.env.DEBUG_NO_IMAGES === 'true';
console.log("=== BEZÍCÍ VERZE NODE.JS ===", process.version);
const express = require('express');
const path = require('path');
const bodyParser = require("body-parser");
const crypto = require('crypto');
const session = require("express-session");
const { default: MongoStore } = require('connect-mongo');
const fs = require('fs');
const userRoutes = require('./routes/user');
const adminRoutes = require('./routes/admin');
const authRoutes = require('./routes/auth');
const healthRoutes = require('./routes/health');
const { router: securityRoutes } = require('./routes/security');
const versionRoutes = require('./routes/version');
const helmet = require('helmet');
const mongoSanitize = require('express-mongo-sanitize');
const { Users, LeagueBrandings } = require('./utils/mongoDataAccess');
const { createStoredLeagueLogoHandler } = require('./utils/leagueLogoStorage');
const { normalizeSubscriptions, buildSubscriptionRemovalUpdate } = require('./utils/notificationSubscriptions');
const { shouldSendNotification } = require('./utils/notificationPreferences');
const { checkAllTableTipsLockers, renderErrorHtml } = require('./utils/fileUtils');

// MongoDB připojení a zálohování
const { connectToDatabase } = require('./config/database');
const { restoreFromGitHub, fullRestoreFromGitHub } = require("./utils/githubRestore");
const { createLocalSnapshot, backupToGitHub } = require("./utils/backupService");
const app = express();

// Nastavit debug mód pro všechny routy
app.locals.debugNoImages = DEBUG_NO_IMAGES;

// Injektovat PWA manifest a barvy lišt do všech HTML stránek
// Každý tag se kontroluje zvlášť, aby stránky s již existujícím manifest odkazem
// (např. login.html, register.html) dostaly i meta tagy
app.use((req, res, next) => {
    const originalSend = res.send;
    res.send = function (body) {
        if (typeof body === 'string' && body.includes('<!DOCTYPE html>')) {
            const pwaTags = [];
            if (!body.includes('rel="manifest"')) {
                // noinspection HtmlUnknownTarget
                pwaTags.push('<link rel="manifest" href="/manifest.json">');
            }
            if (!body.includes('name="theme-color"')) {
                pwaTags.push('<meta name="theme-color" content="#0f172a">');
            }
            if (!body.includes('apple-mobile-web-app-capable')) {
                pwaTags.push('<meta name="apple-mobile-web-app-capable" content="yes">');
            }
            if (!body.includes('apple-mobile-web-app-status-bar-style')) {
                pwaTags.push('<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">');
            }
            if (!body.includes('name="view-transition"')) {
                pwaTags.push('<meta name="view-transition" content="same-origin">');
            }
            if (pwaTags.length > 0) {
                body = body.replace(/(<head[^>]*>)/i, `$1\n    ${pwaTags.join('\n    ')}`);
            }
            // Adminům přidat rychlý odkaz do admin panelu vedle zvonku
            if (req.session && req.session.role === 'admin' && body.includes('bell-btn') && !body.includes('admin-nav-btn')) {
                body = body.replace('<div class="user-avatar">', '<a href="/admin" class="admin-nav-btn" title="Admin panel">Admin</a>\n                <div class="user-avatar">');
            }
        }
        return originalSend.call(this, body);
    };
    next();
});

// Debug mód bez stahování obrázků (DEBUG_NO_IMAGES=true v .env)
if (DEBUG_NO_IMAGES) {
    console.log('⚡ [DEBUG] DEBUG_NO_IMAGES je aktivní - stahování obrázků z GitHubu je vypnuté (použijí se již stažené lokální obrázky)');

    // Injektovat debug odznak
    app.use((req, res, next) => {
        const originalSend = res.send;
        res.send = function (body) {
            if (typeof body === 'string' && body.includes('<!DOCTYPE html>')) {
                const badgeHtml = `<div id="debug-no-images-badge" style="position: fixed; bottom: 12px; right: 12px; background: rgba(220, 38, 38, 0.88); color: #ffffff; padding: 5px 12px; border-radius: 20px; font-size: 11px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-weight: 600; letter-spacing: 0.3px; z-index: 999999; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35); pointer-events: none; user-select: none;">⚡ DEBUG: Bez stahování obrázků</div>`;

                if (/<body[^>]*>/i.test(body)) {
                    body = body.replace(/(<body[^>]*>)/i, `$1${badgeHtml}`);
                }
            }
            return originalSend.call(this, body);
        };
        next();
    });
}

const serveStoredLeagueLogo = createStoredLeagueLogoHandler(filename =>
    LeagueBrandings.findOne({ logo: filename })
);

// Google Search Console ověření
app.get(/\/google.*\.html$/, (req, res) => {
    const fileName = req.path.replace(/^\//, '');
    const filePath = path.join(__dirname, 'public', fileName);

    if (fs.existsSync(filePath)) {
        res.sendFile(filePath);
    } else {
        res.status(404).send('Soubor pro ověření zmizel mimo mantinely');
    }
});

// Obrázky - zkusíme nejprve public/images, pak data/images
app.use('/images', (req, res, next) => {
    const filename = req.path.replace(/^\//, '');
    const publicPath = path.join(__dirname, 'public', 'images', filename);
    const dataPath = path.join(__dirname, 'data', 'images', filename);

    if (fs.existsSync(publicPath)) {
        return res.sendFile(publicPath);
    }
    if (fs.existsSync(dataPath)) {
        return res.sendFile(dataPath);
    }
    return serveStoredLeagueLogo(req, res, next);
});

// Service Worker file
app.get('/sw.js', (req, res) => {
    const swPath = path.join(__dirname, 'public', 'sw.js');
    if (fs.existsSync(swPath)) {
        res.setHeader('Content-Type', 'application/javascript');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.sendFile(swPath);
    } else {
        res.status(404).send('Service Worker nenalezen na ledě');
    }
});

// Favicon endpoint
app.get('/favicon.ico', (req, res) => {
    const logoPath = path.join(__dirname, 'data', 'images', 'logo.png');
    if (fs.existsSync(logoPath)) {
        res.sendFile(logoPath);
    } else {
        res.status(404).send('Favicona se ztratila v rolbě');
    }
});

// Also serve from /logoteamu/ for backward compatibility
app.use('/logoteamu', (req, res, next) => {
    const filename = req.path.replace(/^\//, '');
    const dataPath = path.join(__dirname, 'data', 'images', filename);
    const publicPath = path.join(__dirname, 'public', 'images', filename);

    if (fs.existsSync(dataPath)) {
        return res.sendFile(dataPath);
    }
    if (fs.existsSync(publicPath)) {
        return res.sendFile(publicPath);
    }
    if (DEBUG_NO_IMAGES) {
        const fallbackPublic = path.join(__dirname, 'public', 'images', 'logo.png');
        const fallbackData = path.join(__dirname, 'data', 'images', 'logo.png');
        if (fs.existsSync(fallbackPublic)) return res.sendFile(fallbackPublic);
        if (fs.existsSync(fallbackData)) return res.sendFile(fallbackData);
    }
    next();
});

// Security headers s plnou podporou pro Google Fonts i CDNs (povoluje style-src-elem i font-src)
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('Content-Security-Policy',
        "default-src 'self'; " +
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net; " +
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
        "style-src-elem 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
        "font-src 'self' https://fonts.gstatic.com; " +
        "img-src 'self' data: blob:;"
    );
    next();
});

// CSRF token generátor a middleware
function generateCsrfToken() {
    return crypto.randomBytes(32).toString('hex');
}

function csrfMiddleware(req, res, next) {
    if (!req.session.csrfToken) {
        req.session.csrfToken = generateCsrfToken();
    }

    res.locals.csrfToken = req.session.csrfToken;
    res.locals.csrfField = `<input type="hidden" name="_csrf" value="${req.session.csrfToken}">`;

    if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
        const token = req.body?._csrf || req.headers['x-csrf-token'] || req.query._csrf;

        if (typeof token !== 'string' || !token) {
            return res.status(403).json({ error: 'CSRF token missing' });
        }

        const expectedToken = req.session.csrfToken;
        const tokenBuf = Buffer.from(token, 'utf8');
        const expectedBuf = Buffer.from(expectedToken, 'utf8');

        if (
            tokenBuf.length !== expectedBuf.length ||
            !crypto.timingSafeEqual(tokenBuf, expectedBuf)
        ) {
            return res.status(403).json({ error: 'CSRF token invalid' });
        }
    }

    next();
}

app.set('trust proxy', true);

// Secure cookie: true na Renderu, v produkci (NODE_ENV=production) nebo když SERVER_ORIGIN je HTTPS (mimo localhost)
const serverOrigin = process.env.SERVER_ORIGIN || '';
const isHttpsOrigin = serverOrigin.startsWith('https://') && !serverOrigin.includes('localhost');
const isProductionServer = process.env.RENDER === 'true' || process.env.NODE_ENV === 'production' || isHttpsOrigin;

const sessionStore = MongoStore.create({
    mongoUrl: process.env.MONGODB_URI || 'mongodb://localhost:27017/tipovacka',
    touchAfter: 24 * 3600,
    stringify: true,
    autoCreate: true
});

sessionStore.on('error', (err) => {
    console.error('❌ MongoDB Session Store Error:', err.message);
});

app.use(session({
    store: sessionStore,
    secret: process.env.SESSION_SECRET || 'tajnyklic',
    resave: false,
    saveUninitialized: true,
    cookie: {
        maxAge: 1000 * 60 * 60 * 24 * 30, // 30 dní
        httpOnly: true,
        secure: isProductionServer,
        sameSite: 'lax'
    }
}));

// Body parser middleware
app.use(bodyParser.urlencoded({ extended: true, limit: '50mb' }));
app.use(bodyParser.json({ limit: '50mb' }));
app.use(helmet({
    contentSecurityPolicy: false, // Ponecháno vypnuté, aby neblokovalo inline skripty a CDN v EJS šablonách
}));
// Ochrana proti NoSQL injection kompatibilní s Express 5
app.use((req, res, next) => {
    if (req.body) mongoSanitize.sanitize(req.body);
    if (req.params) mongoSanitize.sanitize(req.params);
    if (req.query) mongoSanitize.sanitize(req.query);
    next();
});

// Dynamický PWA manifest - zkratku na /admin dostanou jen přihlášení admini
app.get('/manifest.json', (req, res) => {
    const shortcuts = [
        {
            name: 'Tabulka',
            short_name: 'Tabulka',
            url: '/history/table',
            icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }]
        }
    ];

    if (req.session && req.session.role === 'admin') {
        shortcuts.unshift({
            name: 'Admin panel',
            short_name: 'Admin',
            url: '/admin',
            icons: [{ src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' }]
        });
    }

    res.setHeader('Content-Type', 'application/manifest+json');
    res.setHeader('Cache-Control', 'no-store');
    res.json({
        name: 'TELHTipovačka',
        short_name: 'TELH Tip',
        start_url: '/',
        display: 'standalone',
        background_color: '#0f172a',
        theme_color: '#0f172a',
        shortcuts,
        icons: [
            {
                src: '/icons/icon-192.png',
                sizes: '192x192',
                type: 'image/png',
                purpose: 'any maskable'
            },
            {
                src: '/icons/icon-512.png',
                sizes: '512x512',
                type: 'image/png',
                purpose: 'any maskable'
            }
        ]
    });
});

// Serve static files after dynamic routes so the PWA manifest is generated here.
app.use(express.static(path.join(__dirname, 'public')));
app.use('/css', express.static(path.join(__dirname, 'public', 'css')));
app.use('/js', express.static(path.join(__dirname, 'public', 'js')));

app.get('/health', (req, res) => {
    const uptime = process.uptime();
    const memoryUsage = process.memoryUsage();

    res.status(200).json({
        status: 'OK',
        timestamp: new Date().toISOString(),
        service: 'TELH Tipovačka',
        uptime: uptime,
        uptimeHours: Math.floor(uptime / 3600),
        memory: {
            rss: Math.round(memoryUsage.rss / 1024 / 1024) + ' MB',
            heapUsed: Math.round(memoryUsage.heapUsed / 1024 / 1024) + ' MB',
            heapTotal: Math.round(memoryUsage.heapTotal / 1024 / 1024) + ' MB',
            external: Math.round(memoryUsage.external / 1024 / 1024) + ' MB'
        },
        requestInfo: {
            ip: req.ip || req.connection.remoteAddress,
            userAgent: req.get('User-Agent') || 'Unknown',
            method: req.method,
            url: req.url
        }
    });
});

// Keep-alive endpointy
app.get('/wake', async (req, res) => {
    try {
        const startTime = Date.now();
        const db = await connectToDatabase();
        const collections = await db.listCollections().toArray();
        const operations = [db.admin().ping(), db.listCollections().toArray()];

        try {
            operations.push(db.collection('users').findOne({}));
            operations.push(db.collection('matches').findOne({}));
            operations.push(db.collection('ligy').findOne({}));
        } catch (e) {
            console.error('Chyba při přístupu k kolekcím v wake endpoint:', e);
        }

        try {
            const clientIP = req.ip || req.connection.remoteAddress;
            const isLocalhost = clientIP === '::1' || clientIP === '127.0.0.1' || clientIP === 'localhost';

            if (!isLocalhost) {
                const logsCollection = db.collection('wake_logs');
                await logsCollection.insertOne({
                    timestamp: new Date(),
                    ip: clientIP,
                    userAgent: req.get('User-Agent') || 'cron-job',
                    responseTime: Date.now() - startTime,
                    collectionsCount: collections.length
                });
            }
        } catch (logError) {
            console.error('Chyba při zápisu do wake_logs:', logError);
        }

        await Promise.all(operations);

        let result = 0;
        for (let i = 0; i < 500000; i++) {
            result += Math.sin(i) * Math.cos(i);
        }

        const testArray = [];
        for (let i = 0; i < 10000; i++) {
            testArray.push(Math.random() * i);
        }
        testArray.sort();

        const responseTime = Date.now() - startTime;
        console.log(`✅ Wake endpoint called at: ${new Date().toISOString()}, Response time: ${responseTime}ms, Collections: ${collections.length}`);

        res.json({
            status: 'OK',
            message: 'Application is awake and active',
            timestamp: new Date().toISOString(),
            responseTime: responseTime,
            collectionsCount: collections.length,
            computationResult: Math.round(result),
            memoryTest: testArray.length
        });

    } catch (error) {
        console.error('❌ Wake endpoint error:', error);
        res.status(500).json({
            status: 'ERROR',
            message: 'Error keeping app awake',
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

app.get('/warm', async (req, res) => {
    try {
        const startTime = Date.now();
        const db = await connectToDatabase();
        const operations = [db.admin().ping(), db.listCollections().toArray()];

        try { operations.push(db.collection('users').findOne({})); } catch (e) {}
        try { operations.push(db.collection('ligy').findOne({})); } catch (e) {}

        await Promise.all(operations);

        let result = 0;
        for (let i = 0; i < 100000; i++) {
            result += Math.random();
        }

        console.log(`🔥 Warm endpoint called at: ${new Date().toISOString()}, Response time: ${Date.now() - startTime}ms`);

        res.json({
            status: 'WARM',
            message: 'Application is fully warmed up',
            timestamp: new Date().toISOString(),
            responseTime: Date.now() - startTime,
            computationResult: result
        });

    } catch (error) {
        console.error('❌ Warm endpoint error:', error);
        res.status(500).json({
            status: 'ERROR',
            message: 'Error warming up app',
            error: error.message,
            timestamp: new Date().toISOString()
        });
    }
});

// Admin restore endpointy
app.post('/admin/restore-from-github', async (req, res) => {
    const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
    if (!csrfToken || csrfToken !== req.session.csrfToken) {
        return res.status(403).json({ error: 'Neplatný CSRF token' });
    }

    if (!process.env.GITHUB_TOKEN) {
        return res.status(400).json({ success: false, message: 'Chybí GITHUB_TOKEN – bez klíče od kabiny zálohu nespustíš.' });
    }

    const { logAdminAction } = require('./utils/fileUtils');
    await logAdminAction(req.session.user, "GITHUB_RESTORE_START", `Spuštěn restore obrázků z GitHubu`, 'admin', null, req, 'info', true);

    restoreFromGitHub().then(async (success) => {
        if (success) {
            await logAdminAction(req.session.user, "GITHUB_RESTORE_SUCCESS", `Restore obrázků z GitHubu úspěšný`, 'admin', null, req, 'info', true);
            res.json({ success: true, message: 'Restore obrázků z GitHubu úspěšný' });
        } else {
            await logAdminAction(req.session.user, "GITHUB_RESTORE_FAILED", `Restore obrázků z GitHubu selhal`, 'admin', null, req, 'error', false);
            res.status(500).json({ success: false, message: 'Restore obrázků z GitHubu selhal' });
        }
    }).catch(async (error) => {
        await logAdminAction(req.session.user, "GITHUB_RESTORE_ERROR", `Chyba při restore z GitHubu: ${error.message}`, 'admin', null, req, 'critical', false);
        res.status(500).json({ success: false, message: error.message });
    });
});

app.post('/admin/full-restore-from-github', async (req, res) => {
    const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
    if (!csrfToken || csrfToken !== req.session.csrfToken) {
        return res.status(403).json({ error: 'Neplatný CSRF token' });
    }

    if (!process.env.GITHUB_TOKEN) {
        return res.status(400).json({ success: false, message: 'Chybí GITHUB_TOKEN – bez klíče od kabiny zálohu nespustíš.' });
    }

    const { logAdminAction } = require('./utils/fileUtils');
    await logAdminAction(req.session.user, "GITHUB_FULL_RESTORE_START", `Spuštěn kompletní restore (JSON + obrázky) z GitHubu`, 'admin', null, req, 'warning', true);

    fullRestoreFromGitHub().then(async (success) => {
        if (success) {
            await logAdminAction(req.session.user, "GITHUB_FULL_RESTORE_SUCCESS", `Kompletní restore (JSON + obrázky) z GitHubu úspěšný`, 'admin', null, req, 'info', true);
            res.json({ success: true, message: 'Kompletní restore (JSON + obrázky) z GitHubu úspěšný' });
        } else {
            await logAdminAction(req.session.user, "GITHUB_FULL_RESTORE_FAILED", `Kompletní restore z GitHubu selhal`, 'admin', null, req, 'error', false);
            res.status(500).json({ success: false, message: 'Kompletní restore z GitHubu selhal' });
        }
    }).catch(async (error) => {
        await logAdminAction(req.session.user, "GITHUB_FULL_RESTORE_ERROR", `Chyba při kompletním restore z GitHubu: ${error.message}`, 'admin', null, req, 'critical', false);
        res.status(500).json({ success: false, message: error.message });
    });
});

app.use('/auth', authRoutes);
app.use('/health', healthRoutes);
app.use('/security', securityRoutes);

app.use('/admin', express.json({ limit: '50mb' }), express.urlencoded({ extended: true, limit: '50mb' }), adminRoutes);

app.use('/api', csrfMiddleware, versionRoutes);
app.use('/', csrfMiddleware, userRoutes);

app.get('/api/csrf-token', (req, res) => {
    if (!req.session.csrfToken) {
        req.session.csrfToken = generateCsrfToken();
    }
    res.json({ csrfToken: req.session.csrfToken });
});

app.get('/api/vapid-public-key', (req, res) => {
    if (!process.env.VAPID_PUBLIC_KEY) {
        return res.status(500).send("VAPID_PUBLIC_KEY chybí na serveru");
    }
    res.send(process.env.VAPID_PUBLIC_KEY);
});

app.post('/api/subscribe', async (req, res) => {
    if (!req.session.user) {
        return res.status(401).json({ error: "Pro zapnutí notifikací musíš být přihlášen." });
    }

    const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
    if (!csrfToken || csrfToken !== req.session.csrfToken) {
        return res.status(403).json({ error: 'Neplatný CSRF token' });
    }

    const incomingSubscription = req.body;
    let subscriptionUrl;
    try {
        subscriptionUrl = new URL(incomingSubscription?.endpoint);
    } catch (error) {
        return res.status(400).json({ error: "Neplatná data odběru." });
    }
    if (subscriptionUrl.protocol !== 'https:' || subscriptionUrl.username || subscriptionUrl.password
        || typeof incomingSubscription?.endpoint !== 'string' || incomingSubscription.endpoint.length > 2048
        || typeof incomingSubscription?.keys?.p256dh !== 'string' || incomingSubscription.keys.p256dh.length > 200
        || typeof incomingSubscription?.keys?.auth !== 'string' || incomingSubscription.keys.auth.length > 100) {
        return res.status(400).json({ error: "Neplatná data odběru." });
    }
    const subscription = {
        endpoint: incomingSubscription.endpoint,
        expirationTime: Number.isFinite(incomingSubscription.expirationTime) ? incomingSubscription.expirationTime : null,
        keys: {
            p256dh: incomingSubscription.keys.p256dh,
            auth: incomingSubscription.keys.auth
        },
        deviceInfo: {
            userAgent: String(req.get('User-Agent') || '').slice(0, 300),
            registeredAt: new Date()
        }
    };

    try {
        const collection = await Users.getCollection();
        const user = await collection.findOne({ username: req.session.user });
        if (!user) return res.status(404).json({ error: "Tenhle hráč na soupisce v databázi vůbec není." });

        await collection.updateMany(
            { username: { $ne: req.session.user }, 'subscriptions.endpoint': subscription.endpoint },
            { $pull: { subscriptions: { endpoint: subscription.endpoint } } }
        );
        await collection.updateMany(
            { username: { $ne: req.session.user }, 'subscription.endpoint': subscription.endpoint },
            { $unset: { subscription: '' } }
        );

        if (user.subscription?.endpoint) {
            await collection.updateOne(
                {
                    username: req.session.user,
                    'subscription.endpoint': user.subscription.endpoint,
                    'subscriptions.endpoint': { $ne: user.subscription.endpoint }
                },
                { $push: { subscriptions: user.subscription } }
            );
            await collection.updateOne(
                { username: req.session.user, 'subscription.endpoint': user.subscription.endpoint },
                { $unset: { subscription: '' } }
            );
        }
        await collection.updateOne(
            { username: req.session.user, 'subscriptions.endpoint': subscription.endpoint },
            { $set: { 'subscriptions.$': subscription, updatedAt: new Date() } }
        );
        await collection.updateOne(
            { username: req.session.user, 'subscriptions.endpoint': { $ne: subscription.endpoint } },
            { $push: { subscriptions: subscription }, $set: { updatedAt: new Date() } }
        );
        console.log(`✅ Notifikace nastaveny pro uživatele: ${req.session.user}`);
        res.status(201).json({ success: true });
    } catch (err) {
        console.error("Chyba při ukládání odběru do MongoDB:", err);
        res.status(500).json({ error: "Server dostal bodyček a data se neuložila." });
    }
});

app.post('/api/check-subscription', async (req, res) => {
    const { endpoint } = req.body;
    const username = req.session.user;

    if (!username || !endpoint) {
        return res.json({ belongsToMe: false });
    }

    const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
    if (!csrfToken || csrfToken !== req.session.csrfToken) {
        return res.status(403).json({ error: 'Neplatný CSRF token' });
    }

    try {
        const users = await Users.findAll();
        const user = users.find(u => u.username === username);

        if (!user) return res.json({ belongsToMe: false });

        const hasIt = normalizeSubscriptions(user).some(s => s.endpoint === endpoint);
        res.json({ belongsToMe: !!hasIt });
    } catch (e) {
        console.error("Chyba check-subscription:", e);
        res.json({ belongsToMe: false });
    }
});

app.post('/api/check-subscription-legacy', async (req, res) => {
    const { endpoint } = req.body;
    const users = await Users.findAll();
    const user = users.find(u => u.username === req.session.user);

    const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
    if (!csrfToken || csrfToken !== req.session.csrfToken) {
        return res.status(403).json({ error: 'Neplatný CSRF token' });
    }

    const belongsToMe = normalizeSubscriptions(user).some(sub => sub.endpoint === endpoint);
    res.json({ belongsToMe });
});

app.post('/api/unsubscribe', async (req, res) => {
    const { endpoint } = req.body;

    if (!req.session.user) {
        return res.status(401).json({ error: 'Pro vypnutí notifikací musíš být přihlášen.' });
    }
    if (typeof endpoint !== 'string' || endpoint.length > 2048) {
        return res.status(400).json({ error: 'Neplatný odběr zařízení.' });
    }

    const csrfToken = req.headers['x-csrf-token'] || req.body._csrf;
    if (!csrfToken || csrfToken !== req.session.csrfToken) {
        return res.status(403).json({ error: 'Neplatný CSRF token' });
    }

    const collection = await Users.getCollection();
    const user = await collection.findOne({ username: req.session.user });
    if (user) {
        const update = buildSubscriptionRemovalUpdate(user, { endpoint });
        update.$set = { updatedAt: new Date() };
        await collection.updateOne({ username: req.session.user }, update);
    }
    res.json({ success: true });
});

// Počet neotipovaných zápasů pro Badging API (odznak na ikoně PWA)
app.get('/api/unpredicted-count', async (req, res) => {
    if (!req.session.user) {
        return res.json({ count: 0 });
    }
    try {
        const users = await Users.findAll();
        const user = users.find(u => u.username === req.session.user);
        if (!user) return res.json({ count: 0 });

        const { getUnpredictedCountForUser } = require('./routes/notificationService');
        const count = await getUnpredictedCountForUser(user);
        res.json({ count });
    } catch (e) {
        console.error('Chyba /api/unpredicted-count:', e);
        res.json({ count: 0 });
    }
});

// Odložená připomínka (snooze) z push notifikace - za 15 minut znovu upozornit, pokud tip stále chybí
app.post('/api/push/snooze', async (req, res) => {
    if (!req.session.user) {
        return res.status(401).json({ error: 'Pro odložení připomínky musíš být přihlášen.' });
    }

    const { matchId, matchIds } = req.body || {};
    // Podporujeme pole matchIds (agregovaná notifikace na kolo) i jeden matchId
    const ids = Array.isArray(matchIds) && matchIds.length > 0
        ? matchIds
        : (matchId !== undefined && matchId !== null ? [matchId] : []);
    if (ids.length === 0) {
        return res.status(400).json({ error: 'matchId/matchIds chybí.' });
    }

    try {
        const users = await Users.findAll();
        const userIndex = users.findIndex(u => u.username === req.session.user);
        if (userIndex === -1) {
            return res.status(404).json({ error: 'Tenhle hráč na soupisce v databázi vůbec není.' });
        }

        const user = users[userIndex];
        if (!shouldSendNotification(user, 'snoozedReminders')) {
            return res.status(403).json({ error: 'Odložené připomínky máš vypnuté v nastavení oznámení.' });
        }

        const reminders = Array.isArray(user.snoozedReminders) ? user.snoozedReminders : [];
        const idSet = new Set(ids.map(Number));

        // Jedna připomínka na zápas - starší nahradíme novou
        const filtered = reminders.filter(r => !idSet.has(Number(r.matchId)));
        const remindAt = Date.now() + 15 * 60 * 1000;
        ids.forEach(id => filtered.push({ matchId: Number(id), remindAt }));

        users[userIndex].snoozedReminders = filtered;
        await Users.updateAll(users);

        console.log(`⏰ Snooze připomínky pro ${req.session.user}, matchIds=${ids.join(',')}`);
        res.json({ success: true });
    } catch (e) {
        console.error('Chyba /api/push/snooze:', e);
        res.status(500).json({ error: "V útrobách serveru něco prasklo (chyba 500)." });
    }
});

// 404 Handler
app.use((req, res) => {
    res.status(404).send(`
        <!DOCTYPE html>
        <html lang="cs">
        <head>
            <link rel="preconnect" href="https://fonts.googleapis.com">
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
            <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;600;700&display=swap" rel="stylesheet">
            <meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com;">
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
            <title>404 – Zakázané uvolnění</title>
            <link rel="icon" href="/images/logo.png">
            <style>
                body { background-color: #121212; color: white; font-family: Arial, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100vh; margin: 0; text-align: center; }
                h1 { color: orangered; font-size: 3em; margin-bottom: 0.2em; }
                p { font-size: 1.2em; color: #ccc; }
                a { color: white; text-decoration: underline; margin-top: 20px; font-size: 1.1em; }
                a:hover { color: orangered; }
                .logo { width: 400px; margin-bottom: 20px; }
            </style>
        </head>
        <body>
            <img src="/images/logo.png" alt="Logo" class="logo">
            <h1>404 – Zakázané uvolnění</h1>
            <p>Jejda! Tuhle stránku jsme na ledě nenašli.</p>
            <p>Zabloudil jsi úplně mimo mantinely, tady puk nehledej, ty blbe.</p>
            <a href="/">Zpátky na střídačku (Domů)</a>
        </body>
        </html>
    `);
});

// Globální error handler - zachytí neošetřené chyby z rout a middleware
// (Express 5 automaticky předává rejecty z async handlerů sem)
app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    console.error(`❌ Neošetřená chyba [${status}] ${req.method} ${req.originalUrl}:`, err);

    if (res.headersSent) {
        return next(err);
    }

    let message;
    if (status === 400) {
        message = "To, co jsi poslal, je pro server nesrozumitelné. Buď jsi rozbil formulář, nebo zkoušíš server napálit. Posílej data, kterým se dá rozumět – bez faulu, ty zmrde.";
    } else if (status === 401) {
        message = "Nejsi přihlášený. Server tě nezná, netuší, kdo jsi, a na led tě bez dresu nepustí. Přihlas se, ty anonymní kryso.";
    } else if (status === 403) {
        message = "Sem nemáš přístup. Jsou tu dveře, ale ty na ně nemáš klíče ani mozek. Zkus se přihlásit jinak, nebo táhni zpátky na střídačku, ty zmrde.";
    } else if (status === 404) {
        message = "Tahle stránka neexistuje. Možná jsi ji smazal, možná nikdy nebyla – přesně jako tvoje šance na výhru, ta je taky mimo mantinely. Hledej jinde, ty blbe.";
    } else if (status === 405) {
        message = "Tahle adresa existuje, ale tohle zakončení ne. Takhle se do branky nestřílí, zkus to jinou metodou, ty trpaslíku.";
    } else if (status === 408) {
        message = "Server na tebe čekal tak dlouho, až odešel do šatny. Zkus to znovu a tentokrát pohni zadkem, ty lenochu.";
    } else if (status === 413) {
        message = "To, co jsi poslal, má větší váhu než rolba i s řidičem. Server to odpískal dřív, než mu praskla helma. Zmenši to a zkus to znovu, ty debílku.";
    } else if (status === 429) {
        message = "Příliš mnoho střel za krátkou dobu. Server je utahaný a tvoje spamování ho nebaví – 2 minuty za zdržování hry. Dej si pauzu a zkus to později, ty netrpělivý kreténe.";
    } else if (status >= 502 && status <= 504) {
        message = "Něco mezi serverem a zbytkem internetu vypadlo ze sestavy. Není to tvoje vina, ale ani naše radost. Zkus to za chvíli, ty chudáčku.";
    } else {
        message = "Někde v útrobách serveru prasklo plexisklo a ledaři to teď dávají dohromady. Zkus to za chvíli, nebo napiš adminovi, že jsi rozbil internet. Za tohle by ti rozhodčí napařil 5 + do konce a ještě tě poslal do prdele.";
    }

    const safeStatus = status >= 400 && status < 600 ? status : 500;
    renderErrorHtml(res, message, safeStatus)
        .catch(() => {
            if (!res.headersSent) {
                res.status(500).send('Nastala chyba serveru.');
            }
        });
});

// JEDNOTNÝ KEEP-ALIVE SYSTÉM
function startUnifiedKeepAlive() {
    const WAKE_URL = process.env.WAKE_URL || 'https://telhtipovacka.duckdns.org/wake';
    console.log(`💓 Starting unified keep-alive system (every 5 min), WAKE_URL: ${WAKE_URL}`);

    const axios = require('axios');
    let counter = 0;

    setInterval(async () => {
        counter++;
        try {
            const wakePromise = axios.get(WAKE_URL, {
                timeout: 8000,
                headers: {
                    'User-Agent': 'Render-Keep-Alive',
                    'Cache-Control': 'no-cache'
                }
            });

            let dbPromise = Promise.resolve();
            if (counter % 6 === 0) {
                const { connectToDatabase } = require('./config/database');
                dbPromise = connectToDatabase().then(db => db.admin().ping());
            }

            const [wakeResponse] = await Promise.all([wakePromise, dbPromise]);

            if (counter % 10 === 0) {
                console.log(`💓 Keep-alive #${counter}: wake=${wakeResponse.status}, db=${counter % 6 === 0 ? 'pinged' : 'skipped'}`);
            }

        } catch (error) {
            console.error(`❌ Keep-alive #${counter} error:`, error.message);
            if (error.response) {
                console.error(`   Status: ${error.response.status}, URL: ${WAKE_URL}`);
            }
        }
    }, 5 * 60 * 1000);
}

async function startServer() {
    await connectToDatabase();

    if (DEBUG_NO_IMAGES) {
        console.log('⚡ [DEBUG] DEBUG_NO_IMAGES je aktivní -> Automatický restore obrázků z GitHubu přeskočen');
    } else if (process.env.GITHUB_TOKEN) {
        console.log('🔄 Spouštím automatický restore obrázků z GitHubu...');
        const restoreSuccess = await restoreFromGitHub();
        if (restoreSuccess) {
            console.log('✅ Restore obrázků z GitHubu úspěšný');
        } else {
            console.log('⚠️ Restore obrázků z GitHubu selhal, pokračuji bez něj');
        }
    } else {
        console.log('⚠️ GITHUB_TOKEN nenalezen, přeskočuji restore z GitHubu');
    }

    app.listen(3000, () => {
        console.log('Server běží na portu 3000.');

        let checkingTableTipsLocks = false;
        const checkTableTipsLocks = async () => {
            if (checkingTableTipsLocks) return;
            checkingTableTipsLocks = true;
            try {
                await checkAllTableTipsLockers();
            } catch (error) {
                console.error('❌ Chyba při plánované kontrole zámků tabulek:', error);
            } finally {
                checkingTableTipsLocks = false;
            }
        };
        void checkTableTipsLocks();
        setInterval(checkTableTipsLocks, 30 * 1000);

        setTimeout(() => {
            console.log('🔄 Monitoring service skipped (unified keep-alive handles this)');
            setTimeout(() => {
                console.log('🔒 Security monitoring disabled - using Render protection');
                startUnifiedKeepAlive();
            }, 5000);
        }, 10000);
    });

    // 1. Lokální periodic snapshot (každé 4 hodiny)
    setInterval(async () => {
        try {
            console.log('⏰ [SNAPSHOT] Spouštím automatický lokální snapshot databáze...');
            await createLocalSnapshot('periodic', 'scheduled_4h', 'scheduler');
        } catch (e) {
            console.error('❌ Chyba při plánovaném lokálním snapshotu:', e.message);
        }
    }, 4 * 60 * 60 * 1000);

    // 2. Off-site záloha na GitHub (každých 12 hodin)
    setInterval(async () => {
        try {
            console.log('⏰ [GITHUB BACKUP] Spouštím automatickou zálohu na GitHub...');
            await backupToGitHub('scheduler_12h');
        } catch (e) {
            console.error('❌ Chyba při plánované záloze na GitHub:', e.message);
        }
    }, 12 * 60 * 60 * 1000);

    // 3. Po startu serveru po 15 sekundách vytvořit počáteční snapshot
    setTimeout(async () => {
        try {
            console.log('🚀 [STARTUP] Vytvářím startovní lokální snapshot...');
            await createLocalSnapshot('periodic', 'server_startup', 'system');
        } catch (e) {
            console.warn('⚠️ Varování při startovním snapshotu:', e.message);
        }
    }, 15000);
}

startServer().catch(err => {
    console.error('❌ Selhal start serveru:', err);
});

module.exports.csrfMiddleware = csrfMiddleware;
