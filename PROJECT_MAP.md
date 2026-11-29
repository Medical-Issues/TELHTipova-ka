# PROJECT MAP — TELH Tipovačka

> Kontext pro AI asistenty. Tento soubor shrnuje strukturu projektu, aby nebylo nutné prohledávat celý kód.
> Projekt: **tipovací webová aplikace** (hokej/ligy, sezóny, tipování zápasů, tabulky, playoff, přestupy, export obrázků, push notifikace).

## Stack

- **Backend:** Node.js + Express 5 (`server.js` = entry point, ~870 řádků)
- **DB:** MongoDB (`mongodb` driver, DB `telhtipovaka`) — viz `config/database.js`
- **Session:** `express-session` + `connect-mongo` (MongoStore)
- **Frontend:** vanilla JS + inline HTML generované na serveru (žádný framework, žádný build krok). CSS v `public/css/`, JS v `public/js/`
- **Obrázky:** `sharp`, `canvas`, `puppeteer-core`; zálohy na GitHub přes `@octokit`
- **Testy:** Mocha + Chai + Supertest (`tests/`), `node --test` pro některé
- **Jazyk UI:** čeština. Komentáře v kódu většinou česky.

## Struktura

```
server.js            # Hlavní soubor: middleware, session, mountování rout, keep-alive endpointy
routes/
  user.js            # ~310 KB — VŠECHNY uživatelské stránky a API (největší soubor v projektu)
  admin.js           # ~640 KB — admin panel, CRUD, import/export, lockování (největší soubor)
  auth.js            # login / register / logout, brute-force ochrana
  health.js          # health checky
  security.js        # security endpointy (CSRF apod.)
  version.js         # verze aplikace, notifikace o nové verzi
  notificationService.js  # push notifikace (web-push), generování "versus" obrázků
utils/
  mongoDataAccess.js # ★ Hlavní datová vrstva — instance MongoDataAccess pro všechny kolekce
  fileUtils.js       # ★ Obří util (~145 KB): HTML generování, tabulky, playoff, obrázky, sezóny
  imageBranding.js   # branding/šablony pro exportované obrázky
  imageUtils.js      # pomocné funkce pro obrázky
  clinchStatus.js    # výpočet postupů do playoff / clinch scénáře
  standings.js       # výpočet tabulek
  zoneProbability.js # pravděpodobnost zón/pořadí
  playoffBracket.js  # generování playoff pavouka
  playoffEditor.js   # admin editor playoff
  livesportService.js# integrace Livesport (zápasy, výsledky)
  statisticsBoard.js # statistiky
  backupService.js   # lokální snapshoty + záloha na GitHub
  githubBackup.js / githubLoadBackup.js / githubRestore.js  # GitHub zálohy/restore
  aggressiveKeepAlive.js / extremeKeepAlive.js  # keep-alive pingy (Render free tier)
  monitoring.js / securityMonitoring.js         # monitoring
models/             # Mongoose-style model třídy (User, Match, Team, League, AuditLog, BaseModel, ConfigModels)
config/database.js  # MongoDB připojení (connectToDatabase, getCollection)
public/             # statické soubory (css/, js/, images/, sw.js = service worker, manifest)
views/              # login.html, register.html (statické šablony)
data/               # JSON data, obrázky (data/images), session fallback
tests/              # testy (mocha + node:test)
scripts/            # pomocné skripty (simulate-clinch-model.js, selfPing.js)
migrate-all-to-mongodb.js  # migrace JSON → MongoDB
```

## Klíčové soubory — kde hledat co

| Úkol | Soubor |
|---|---|
| Datová vrstva / kolekce MongoDB | `utils/mongoDataAccess.js` |
| Všechny uživatelské routy a stránky | `routes/user.js` |
| Admin routy (import, lock, sezóny, export) | `routes/admin.js` |
| Přihlášení / registrace | `routes/auth.js` |
| Tipování zápasů (`/tip`, `/table-tip`) | `routes/user.js` |
| Detail zápasu (modal) | API `/api/match-detail` v `routes/user.js` + `openMatchDetailModal` v `public/js/match-tips.js` (akceptuje `opts.liga/season/showMainLink`); H2H počítá spárované týmy napříč ligami, playoff série se rozbalí na jednotlivé zápasy, sekce „Ostatní soutěže" |
| FAQ (uživatel + admin) | `/faq` v `routes/user.js`, `/admin/faq*` v `routes/admin.js`, kolekce `Faq` v `mongoDataAccess.js` |
| Kalendář zápasů | `/calendar` v `routes/user.js` – měsíc, tečky lig, legenda, detail dne s `openMatchDetailModal` |
| Párování týmů (H2H napříč ligami) | `/admin/team-links` v `routes/admin.js`, kolekce `TeamLinks` (`{ id, teamIds: [...] }`), H2H v `/api/match-detail` (`routes/user.js`) + sekce „Ostatní soutěže" v `match-tips.js`. Barevná rozlišení skupin (paleta v admin.js), výchozí duplicitní skupiny (stejný ID/název, union-find) a jejich vyloučení přes kolekci `TeamLinkExclusions` + routy `/admin/team-links/exclude-member`, `/exclude/delete` |
| Profil uživatele / H2H modal | API `/api/user-profile-h2h` + `/api/recent-activity` v `routes/user.js` + modaly v `public/js/match-tips.js` |
| Odpočet uzávěrky tipování | `data-deadline-epoch` v řádcích zápasů (`routes/user.js`) + `updateMatchDeadlines` v `match-tips.js` + `.match-deadline` v CSS |
| Sdílení exportovaných obrázků | `shareExportImage` v exporter scriptu (`routes/user.js`) — Web Share API → clipboard → download |
| Historie (prestupy, tipy, tabulky, soupisky) | `routes/user.js` (`/history*`) |
| Export obrázků | `routes/user.js` (`/image-exporter*`) + `utils/fileUtils.js` + `utils/imageBranding.js` |
| Push notifikace | `routes/notificationService.js` + `server.js` (`/api/subscribe` apod.) |
| Výpočet tabulek / playoff / clinch | `utils/standings.js`, `utils/playoffBracket.js`, `utils/clinchStatus.js`, `utils/zoneProbability.js` |
| Livesport data | `utils/livesportService.js` |
| Zálohy / restore | `utils/backupService.js`, `utils/githubRestore.js` |
| Keep-alive (důležité na Renderu) | `utils/aggressiveKeepAlive.js`, `utils/extremeKeepAlive.js`, `scripts/selfPing.js` |
| Vzhled | `public/css/modern-design.css` (hlavní), `public/css/styles.css` (starší) |

## Datová vrstva

- `utils/mongoDataAccess.js` exportuje instance `MongoDataAccess` pro kolekce:
  `Users, Matches, Teams, Leagues, AllowedLeagues, ChosenSeason, Settings, Playoff, PlayoffTemplates, TransferLeagues, TableTips, TeamBonuses, LeagueStatus, Transfers, Tips, Players, AuditLogs, Faq, TeamLinks, TeamLinkExclusions`
- `config/database.js` → `connectToDatabase()`, `getCollection(name)`; DB jméno `telhtipovaka`
- Existuje i `models/` (User, Match, Team, League…) — legacy/abstrakce, reálná data jdou přes `mongoDataAccess`

## Routování (server.js)

- `app.use('/auth', authRoutes)`, `/health`, `/security`
- `app.use('/admin', ..., adminRoutes)` — admin routa
- `app.use('/api', csrfMiddleware, versionRoutes)` — API verze
- `app.use('/', csrfMiddleware, userRoutes)` — **všechny ostatní routy** (user.js je catch-all pro stránky)
- CSRF: `req.session.csrfToken`, middleware `csrfMiddleware` v `server.js`
- Session: `req.session.user` (username), `req.session.role === 'admin'`
- `requireLogin` middleware v `routes/user.js`

## Konvence a poznámky

- **Žádný build krok** — frontend je vanilla JS + inline HTML stringy v routách. UI se generuje serverově.
- **Velké soubory:** `admin.js` (~640 KB) a `user.js` (~310 KB) a `fileUtils.js` (~145 KB) jsou monolity — při editaci hledej podle komentářů/sekcí, ne podle řádků.
- **CSRF** se kontroluje přes `_csrf` hidden field / `x-csrf-token` header; localhost je vyňat.
- **Sezóny:** `ChosenSeason` kolekce + `?season=` query parametr; hodně logiky závisí na zvolené sezóně.
- **Keep-alive:** app běží na Render free tier — `aggressiveKeepAlive`/`extremeKeepAlive` pingají `/wake` a `/warm`, aby se server neuspával.
- **Obrázky:** `DEBUG_NO_IMAGES=true` v `.env` vypne stahování z GitHubu (použijí se lokální).
- **Zálohy:** `backupService` + GitHub restore endpointy v `server.js` (`/admin/restore-from-github`).
- **Testy:** `npm test` (vše), `npm run test:unit`, `test:clinch`, `test:standings` apod.
- **README.txt** v kořeni = TODO/bug wishlist projektu (česky).

## Rychlé příkazy

```bash
npm start          # node server.js
npm run dev        # nodemon
npm test           # všechny testy
npm run migrate    # migrace dat do MongoDB
```

## Tipy pro AI asistenty

- Při dotazu "kde je X" nejdřív zkus `utils/mongoDataAccess.js` (data) a `routes/user.js` / `routes/admin.js` (logika).
- `fileUtils.js` je obří — hledej funkce podle jména (např. `getChosenSeason`, `createTransferImage`), ne čti celý soubor.
- V `admin.js` a `user.js` jsou sekce oddělené komentáři — použij grep na klíčové slovo.
- Nikdy neupravuj `.env` (obsahuje secrets: MONGODB_URI, SESSION_SECRET, VAPID, GitHub token).
