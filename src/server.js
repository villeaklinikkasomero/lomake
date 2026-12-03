'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');

const { db, ensureAdmin, audit, RECORDER_ROLES, RECORD_KINDS, DIGITAL_LOCATION, FEATURES, featureEnabled, setFeature, features } = require('./db');
const perms = require('./permissions');
const { can, scope, allowsEncounter } = perms;
const recorderRoleOf = (role) => RECORDER_ROLES[perms.recorderIndex(role)] || RECORDER_ROLES[0];
const { buildWorkbook } = require('./export');
const { buildUsersWorkbook } = require('./userexport');
const demo = require('./demo');
const clients = require('./clients');
const errorlog = require('./errorlog');
const configsync = require('./configsync');
const { dashboard, filterQuestions, commonFilterQuestions } = require('./dashboard');
const auth = require('./auth');
const QRCode = require('qrcode');

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
// Tuotannossa istuntoavain on pakollinen: satunnainen oletusavain katkaisisi istunnot jokaisessa
// uudelleenkäynnistyksessä ja useamman instanssin välillä.
if (IS_PROD && String(process.env.SESSION_SECRET || '').length < 32) throw new Error('SESSION_SECRET puuttuu tai on alle 32 merkkiä.');
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_HOURS = Number(process.env.SESSION_HOURS || 10);
// Istunnon ehdoton enimmäiskesto kirjautumisesta (rolling-evästeestä riippumatta)
const SESSION_MAX_HOURS = Number(process.env.SESSION_MAX_HOURS || 12);

// ---------------------------------------------------------------------------
// Istuntovarasto SQLiteen (ei muistivuotoja, istunnot säilyvät uudelleenkäynnistyksessä)
// ---------------------------------------------------------------------------
class SqliteStore extends session.Store {
  constructor() {
    super();
    this.getStmt = db.prepare('SELECT sess FROM sessions WHERE sid = ? AND expires > ?');
    this.setStmt = db.prepare('INSERT OR REPLACE INTO sessions (sid, sess, expires) VALUES (?, ?, ?)');
    this.delStmt = db.prepare('DELETE FROM sessions WHERE sid = ?');
    setInterval(() => db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now()), 15 * 60 * 1000).unref();
  }
  get(sid, cb) { try { const r = this.getStmt.get(sid, Date.now()); cb(null, r ? JSON.parse(r.sess) : null); } catch (e) { cb(e); } }
  set(sid, sess, cb) {
    try {
      const exp = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : Date.now() + SESSION_HOURS * 3600e3;
      this.setStmt.run(sid, JSON.stringify(sess), exp); cb && cb(null);
    } catch (e) { cb && cb(e); }
  }
  destroy(sid, cb) { try { this.delStmt.run(sid); cb && cb(null); } catch (e) { cb && cb(e); } }
  touch(sid, sess, cb) { this.set(sid, sess, cb); }
}

const app = express();
app.disable('x-powered-by');
if (IS_PROD) app.set('trust proxy', 1);
app.use(helmet({
  contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], imgSrc: ["'self'", 'data:'] } },
}));
// JSON-runko enintään 200 kt. Asetustiedoston tuonti (enintään 5 Mt) jäsennetään vasta reitillä
// kirjautumis- ja oikeustarkistuksen jälkeen, jotta suurta runkoa ei käsitellä kirjautumattomalta.
const jsonBody = express.json({ limit: '200kb' });
const configJsonBody = express.json({ limit: '5mb' });
app.use((req, res, next) => (req.path === '/api/admin/config/import' ? next() : jsonBody(req, res, next)));
app.use(session({
  name: 'kr.sid',
  secret: SESSION_SECRET,
  store: new SqliteStore(),
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: { httpOnly: true, sameSite: 'strict', secure: IS_PROD, maxAge: SESSION_HOURS * 3600e3 },
}));

// Terveystarkistus (Render health check)
app.get('/healthz', (req, res) => { db.prepare('SELECT 1').get(); res.json({ ok: true }); });

// Yksinkertainen CSRF-suoja: muuttavat pyynnöt vaativat oman otsakkeen,
// jota selain ei lähetä ristiinsivustopyynnöissä ilman CORS-lupaa.
app.use('/api', (req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.get('X-Requested-With') !== 'kohtaamiset') {
    return res.status(403).json({ error: 'Pyyntö hylätty.' });
  }
  next();
});

// Virheloki: hylätyt muutospyynnöt (esim. tallennuksen tarkistus) ja oikeusvirheet kirjataan
// Hallinta → Virheloki -näkymään. Palvelinvirheet kirjaa virheenkäsittelijä pinojälkineen.
// Kirjautumisen virheitä (väärä salasana tms.) ei kirjata tänne; ne ovat tapahtumalokissa.
const NO_ERRORLOG = /^\/(login|auth|logout|client-errors|me\/password)/;
function requestContext(req) {
  const uid = req.user ? req.user.id : req.session && req.session.userId;
  const role = req.user ? req.user.role : uid ? (db.prepare('SELECT role FROM users WHERE id = ?').get(uid) || {}).role : null;
  return { user_id: uid || null, role: role || null, device: errorlog.deviceOf(req.get('user-agent')), build: BUILD_ID,
    method: req.method, path: req.originalUrl.split('?')[0], view: req.get('X-View') || null };
}
app.use('/api', (req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    const st = res.statusCode;
    if (!req._errorLogged && body && body.error && (st === 403 || st === 409 || st === 413 || st === 429 || (st === 400 && req.method !== 'GET'))
        && !NO_ERRORLOG.test(req.originalUrl.replace(/^\/api/, ''))) {
      req._errorLogged = true;
      body = { ...body, code: errorlog.log({ source: 'server', kind: 'rejected', status: st, message: body.error, ...requestContext(req) }) };
    }
    return json(body);
  };
  next();
});

// ---------------------------------------------------------------------------
// Apufunktiot
// ---------------------------------------------------------------------------
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

function loadUser(req) {
  if (!req.session.userId) return null;
  const u = db.prepare('SELECT id, email, name, role, active, must_change_password, recorder_role, auth_method, mfa_enabled FROM users WHERE id = ?').get(req.session.userId);
  return u && u.active ? u : null;
}

function userProjectIds(user) {
  if (user.role === 'admin') return db.prepare('SELECT id FROM projects').all().map(r => r.id);
  return db.prepare('SELECT project_id FROM user_projects WHERE user_id = ?').all(user.id).map(r => r.project_id);
}

function requireAuth(req, res, next) {
  if (req.session.userId) {
    // Vanhat istunnot (ennen loginAt-kenttää) saavat aikaleiman ensimmäisestä pyynnöstä
    if (!req.session.loginAt) req.session.loginAt = Date.now();
    else if (Date.now() - req.session.loginAt > SESSION_MAX_HOURS * 3600e3) {
      req.session.destroy(() => {});
      return bad(res, 'Istunto vanheni. Kirjaudu uudelleen.', 401);
    }
  }
  const user = loadUser(req);
  if (!user) { if (req.session.userId) req.session.destroy(() => {}); return bad(res, 'Kirjaudu sisään.', 401); }
  req.user = user;
  req.projectIds = userProjectIds(user);
  if (user.must_change_password && !req.originalUrl.startsWith('/api/me')) return bad(res, 'Vaihda salasana ennen jatkamista.', 403);
  next();
}
const requirePerm = (perm) => (req, res, next) => (can(req.user, perm) ? next() : bad(res, 'Ei oikeutta.', 403));
// Pääkäyttäjätason toiminnot (roolien muokkaus, admin-roolin myöntäminen ja pääkäyttäjien muokkaus) vain
// pääkäyttäjälle, vaikka käyttäjienhallinnan oikeus annettaisiin muullekin roolille.
const requireAdminRole = (req, res, next) => (req.user.role === 'admin' ? next() : bad(res, 'Vain pääkäyttäjä voi tehdä tämän.', 403));
const touchesAdmin = (req, target) => req.user.role !== 'admin' && (req.body.role === 'admin' || (target && target.role === 'admin'));

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
// Päivämäärä Suomen ajassa (palvelin voi olla UTC-ajassa, jolloin yöllä päivä olisi väärä)
const APP_TZ = process.env.APP_TIMEZONE || 'Europe/Helsinki';
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: APP_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const toInt = (v) => (v === '' || v == null ? null : Number.isInteger(Number(v)) ? Number(v) : NaN);

// Henkilötunnus, sähköposti ja puhelinnumero – estetään vapaatekstikentissä.
const SENSITIVE_PATTERNS = [
  { re: /\b\d{6}[-+A-FU-Y]\d{3}[0-9A-FHJ-NPR-Y]\b/i, what: 'henkilötunnukselta' },
  { re: /[^\s@]+@[^\s@]+\.[a-z]{2,}/i, what: 'sähköpostiosoitteelta' },
  { re: /(\+358|\b0)\s?\d{1,3}[\s-]?\d{3}[\s-]?\d{3,4}\b/, what: 'puhelinnumerolta' },
];
function sensitiveHit(text) {
  for (const p of SENSITIVE_PATTERNS) if (p.re.test(text)) return p.what;
  return null;
}

function parseQ(q) {
  return { ...q, options: q.options ? JSON.parse(q.options) : null, required: !!q.required, active: !!q.active, free_text_warning: !!q.free_text_warning,
    suggest: !!q.suggest, dash_filter: !!q.dash_filter, applies: q.applies ? JSON.parse(q.applies) : null, show_if: q.show_if ? JSON.parse(q.show_if) : null };
}

// Kirjaustyypit (ylläpidettävät). kind määrää määräkentät ja tilastoinnin.
const recordTypes = (all) => db.prepare(`SELECT * FROM record_types ${all ? '' : 'WHERE active = 1'} ORDER BY sort, label`).all();
const recordType = (key) => db.prepare('SELECT * FROM record_types WHERE key = ?').get(String(key || ''));

function activeQuestionsFor(projectId, type) {
  return db.prepare(`SELECT * FROM questions WHERE active = 1 AND (project_id IS NULL OR project_id = ?)
                     AND (applies IS NULL OR EXISTS (SELECT 1 FROM json_each(questions.applies) WHERE value = ?))
                     ORDER BY project_id IS NOT NULL, sort, id`)
    .all(projectId, type).map(parseQ);
}
// Ehdollinen kysymys: näytetään vain, jos toisen kysymyksen vastaus (tai toteuttajan rooli) on jokin arvoista
function conditionMet(cond, given, recorderRole) {
  if (!cond || !cond.key) return true;
  const v = cond.key === '_toteuttaja' ? recorderRole : given[cond.key];
  const vals = Array.isArray(v) ? v : v == null || v === '' ? [] : [String(v)];
  return vals.some(x => (cond.values || []).includes(x));
}

// Validoi lomaketallennuksen. Palauttaa { data, answers } tai { error }.
// Kirjaajan rooli tulee kirjautuneen käyttäjän profiilista, ei lomakkeelta.
function validateEncounter(body, user, projectIds, existing) {
  const projectId = Number(body.project_id);
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!project || !project.active) return { error: 'Valitse hanke.' };
  if (!projectIds.includes(projectId)) return { error: 'Sinulla ei ole oikeutta kirjata tähän hankkeeseen.' };

  if (!isDate(body.encounter_date)) return { error: 'Anna kohtaamisen ajankohta.' };
  if (body.encounter_date > today()) return { error: 'Kohtaamisen ajankohta ei voi olla tulevaisuudessa.' };
  if (body.encounter_date < '2020-01-01') return { error: 'Tarkista kohtaamisen ajankohta.' };

  const type = String(body.encounter_type || '');
  const rt = recordType(type);
  // Käytöstä poistettu tyyppi kelpaa vain korjattaessa kirjausta, jolla tyyppi jo on
  if (!rt || (!rt.active && !(existing && existing.encounter_type === type))) return { error: 'Valitse, mitä raportoit.' };
  const kind = rt.kind;

  // Selväkielistä nimimerkkiä ei tallenneta: asiakastunniste käsitellään clients.js:ssä tiivisteenä.
  let encounterCount, personCount;
  const pseudonym = null;
  if (kind === 'yksilo') {
    encounterCount = 1; personCount = 1;
  } else {
    const what = rt.count_label || (kind === 'tavoittaminen' ? 'Tavoitettujen määrä' : 'Kohtaamisten määrä');
    encounterCount = toInt(body.encounter_count);
    personCount = kind === 'ryhma' ? toInt(body.person_count) : null;
    if (!Number.isInteger(encounterCount) || encounterCount < 1 || encounterCount > 9999) return { error: `${what} on oltava 1–9999.` };
    if (personCount !== null && (!Number.isInteger(personCount) || personCount < 1 || personCount > 9999)) return { error: 'Osallistujien määrä on oltava 1–9999 tai tyhjä.' };
  }
  const performer = resolvePerformer(body.performer, user, projectId, existing);
  if (performer.error) return performer;

  const answers = [];
  const given = body.answers && typeof body.answers === 'object' ? body.answers : {};
  // Sijainti valitaan joka kerta; jos se on "Digialustalla", kaupunkia ja katua ei kysytä eikä tallenneta
  const onDigital = String(given.sijainti || '').trim().toLowerCase() === DIGITAL_LOCATION.toLowerCase();
  for (const q of activeQuestionsFor(projectId, type)) {
    if (onDigital && q.digital_mode === 'hide') continue;
    if (!conditionMet(q.show_if, given, performer.recorder_role)) continue;   // piilotettua ei kysytä eikä tallenneta
    let v = given[q.key];
    const empty = v == null || v === '' || (Array.isArray(v) && v.length === 0);
    if (empty) { if (q.required) return { error: `Vastaa kysymykseen: ${q.label}` }; continue; }
    switch (q.type) {
      case 'text': case 'textarea': {
        v = String(v).trim().slice(0, q.type === 'text' ? 200 : 4000);
        if (q.key === 'kadunnimi') v = streets.streetOnly(v);   // vain kadun nimi, ei talonumeroa
        if (!v) { if (q.required) return { error: `Vastaa kysymykseen: ${q.label}` }; continue; }
        const hit = sensitiveHit(v);
        if (hit) return { error: `Kenttä "${q.label}" näyttää sisältävän ${hit} näyttävää tietoa. Älä kirjaa asiakkaan tunnistetietoja.` };
        break;
      }
      case 'number': {
        const n = Number(v), min = q.min_value ?? 0;
        if (!Number.isInteger(n) || n < min || n > 99999) return { error: `Anna kokonaisluku (vähintään ${min}): ${q.label}` };
        v = String(n); break;
      }
      case 'rating': { const n = Number(v); if (!q.options.map(Number).includes(n)) return { error: `Virheellinen arvio: ${q.label}` }; v = String(n); break; }
      case 'choice': if (!q.options.includes(v)) return { error: `Virheellinen valinta: ${q.label}` }; break;
      case 'multichoice': {
        if (!Array.isArray(v) || !v.every(x => q.options.includes(x))) return { error: `Virheellinen valinta: ${q.label}` };
        v = JSON.stringify(v); break;
      }
      case 'date': if (!isDate(v)) return { error: `Virheellinen päivämäärä: ${q.label}` }; break;
    }
    answers.push({ question_id: q.id, value: v });
  }

  return {
    data: { project_id: projectId, encounter_date: body.encounter_date, encounter_type: type, kind,
            encounter_count: encounterCount, person_count: personCount, pseudonym, ...performer },
    answers,
  };
}

// Kohtaamisen toteuttaja: kirjaaja itse (oletus), toinen hankkeen käyttäjä tai muu toteuttaja
// (Hallinta → Toteuttajat, esim. vapaaehtoinen tai vertainen).
// Kirjaajan rooli (raportoinnin "Olen"-tieto) määräytyy toteuttajasta.
const performerTypes = (all) => db.prepare(`SELECT * FROM performer_types ${all ? '' : 'WHERE active = 1'} ORDER BY sort, label`).all();
const performerType = (key) => db.prepare('SELECT * FROM performer_types WHERE key = ?').get(String(key || ''));
function projectMembers(projectId) {
  return db.prepare(`SELECT u.id, u.name, u.role FROM users u WHERE u.active = 1 AND u.is_test = 0
    AND (u.role = 'admin' OR EXISTS (SELECT 1 FROM user_projects up WHERE up.user_id = u.id AND up.project_id = ?)) ORDER BY u.name`).all(projectId)
    .filter(u => perms.permissionsOf(u.role).record);
}
function resolvePerformer(value, user, projectId, existing) {
  // Korjauksessa säilytetään alkuperäinen toteuttaja ja rooli, ellei toteuttajaa vaihdeta
  if (existing) {
    const cur = existing.performer_type !== 'kayttaja' ? existing.performer_type : String(existing.performed_by);
    if (value == null || value === '' || String(value) === cur) return { performer_type: existing.performer_type, performed_by: existing.performed_by, recorder_role: existing.recorder_role };
  }
  const pt = value != null && !/^\d+$/.test(String(value)) && value !== 'self' ? performerType(value) : null;
  if (pt && pt.active) return { performer_type: pt.key, performed_by: null, recorder_role: RECORDER_ROLES[pt.recorder_index] || RECORDER_ROLES[2] };
  const id = value == null || value === '' || value === 'self' ? user.id : Number(value);
  if (id === user.id) return { performer_type: 'kayttaja', performed_by: user.id, recorder_role: recorderRoleOf(user.role) };
  const u = db.prepare('SELECT id, role, active FROM users WHERE id = ?').get(id);
  if (!u || !projectMembers(projectId).some(m => m.id === id)) {
    return { error: 'Valitse kohtaamisen toteuttaja hankkeen käyttäjistä tai muista toteuttajista (esim. vapaaehtoinen).' };
  }
  return { performer_type: 'kayttaja', performed_by: u.id, recorder_role: recorderRoleOf(u.role) };
}

function encounterVisibleWhere(user, projectIds) {
  const s = scope(user, 'viewScope');
  if (s === 'all') return { sql: '1=1', params: [] };
  if (s === 'projects') return { sql: `e.project_id IN (${projectIds.map(() => '?').join(',') || 'NULL'})`, params: projectIds };
  if (s === 'own') return { sql: '(e.created_by = ? OR e.performed_by = ?)', params: [user.id, user.id] };
  return { sql: '0=1', params: [] };
}

// ---------------------------------------------------------------------------
// Kirjautuminen
// ---------------------------------------------------------------------------
// Tilikohtainen raja: vain epäonnistuneet yritykset lasketaan, joten hajautettu salasanaruiskutus
// samaan tunnukseen pysähtyy, vaikka IP vaihtuisi. (Laskurit ovat instanssikohtaisia.)
const accountLimiter = rateLimit({ windowMs: 15 * 60 * 1000,
  limit: Number(process.env.ACCOUNT_LOGIN_LIMIT || Math.max(20, Number(process.env.LOGIN_RATE_LIMIT || 10) * 2)),
  skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false, validate: false,
  keyGenerator: (req) => 'acct:' + String((req.body && req.body.email) || '').trim().toLowerCase(),
  message: { error: 'Liian monta epäonnistunutta kirjautumista tälle tunnukselle. Yritä uudelleen 15 minuutin kuluttua.' } });
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: Number(process.env.LOGIN_RATE_LIMIT || 10), standardHeaders: true, legacyHeaders: false,
  message: { error: 'Liian monta kirjautumisyritystä. Yritä uudelleen 15 minuutin kuluttua.' } });

const DUMMY_HASH = bcrypt.hashSync('dummy-password', 12);
const mfaLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: Number(process.env.LOGIN_RATE_LIMIT || 10) * 2, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Liian monta yritystä. Yritä uudelleen 15 minuutin kuluttua.' } });
const PENDING_MS = 10 * 60 * 1000;   // aikaa siirtyä todennussovellukseen ja takaisin

// "Muista tämä laite": allekirjoitettu eväste, jolla toisen vaiheen koodia ei kysytä uudelleen
// TRUSTED_DEVICE_DAYS päivään (0 = pois käytöstä). Mitätöityy, kun salasana tai todennussovellus
// vaihdetaan tai nollataan (sormenjälki) tai SESSION_SECRET vaihdetaan.
const TRUSTED_COOKIE = 'kr.td';
const TRUSTED_DAYS = Math.max(0, Number(process.env.TRUSTED_DEVICE_DAYS ?? 30));
const trustFingerprint = (u) => crypto.createHash('sha256').update(`${u.id}:${u.mfa_secret}:${u.password_hash}`).digest('base64url').slice(0, 22);
function trustedDevice(req, u) {
  if (!TRUSTED_DAYS || !u.mfa_enabled || !u.mfa_secret) return false;
  let st = null;
  try { st = auth.readState(auth.readCookie(req, TRUSTED_COOKIE), SESSION_SECRET); } catch { st = null; }
  return !!(st && st.t === 'td' && st.u === u.id && st.f === trustFingerprint(u));
}
function rememberDevice(res, u) {
  const maxAge = TRUSTED_DAYS * 86400e3;
  res.cookie(TRUSTED_COOKIE, auth.signState({ t: 'td', u: u.id, f: trustFingerprint(u), exp: Date.now() + maxAge }, SESSION_SECRET),
    { httpOnly: true, sameSite: 'strict', secure: IS_PROD, maxAge, path: '/api/login' });
}

// Kirjautuminen valmis: uusi istunto ja käyttäjä siihen
function completeLogin(req, res, u, method, done) {
  req.session.regenerate((err) => {
    if (err) return bad(res, 'Kirjautuminen epäonnistui.', 500);
    req.session.userId = u.id;
    req.session.authMethod = method;
    req.session.loginAt = Date.now();
    db.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(u.id);
    audit(u.id, 'login', 'user', u.id, { method });
    done();
  });
}

// ---------------------------------------------------------------------------
// Täydennysehdotukset tekstikysymyksiin (vähintään 2 merkkiä)
//  - kaupunki: Suomen kunnat + aiemmin kirjatut
//  - muut (esim. kadunnimi): aiemmin kirjatut omien hankkeiden kirjauksista. Arvo ehdotetaan,
//    jos sitä on käytetty vähintään kahdessa kirjauksessa tai käyttäjä on kirjannut sen itse
//    (yksittäinen, mahdollisesti virheellinen teksti ei näy muille). Kadunnimet rajataan
//    valittuun kaupunkiin, jos sellainen on annettu.
// ---------------------------------------------------------------------------
const MUNICIPALITIES = require('./kunnat.json');
const fold = (v) => String(v || '').normalize('NFKC').trim().toLocaleLowerCase('fi');
const suggestLimiter = rateLimit({ windowMs: 60 * 1000, limit: 120, standardHeaders: true, legacyHeaders: false, message: { error: 'Liian monta hakua.' } });
const streets = require('./streets');
app.get('/api/suggest', requireAuth, requirePerm('record'), suggestLimiter, (req, res) => {
  const key = String(req.query.key || '');
  const q = fold(req.query.q);
  const qrow = db.prepare("SELECT id FROM questions WHERE key = ? AND type = 'text' AND suggest = 1").get(key);
  if (!qrow || q.length < 2 || q.length > 60) return res.json({ items: [] });
  const ph = req.projectIds.map(() => '?').join(',') || 'NULL';
  let cityFilter = '', cityParams = [];
  const city = fold(req.query.kaupunki);
  const cityQ = db.prepare("SELECT id FROM questions WHERE key = 'kaupunki'").get();
  if (key !== 'kaupunki' && city && cityQ) {
    cityFilter = 'AND EXISTS (SELECT 1 FROM encounter_answers c WHERE c.encounter_id = e.id AND c.question_id = ? AND lower(trim(c.value)) = ?)';
    cityParams = [cityQ.id, city];
  }
  const history = (withCity) => db.prepare(`SELECT a.value, COUNT(*) n, MAX(e.created_by = ?) mine FROM encounter_answers a
      JOIN encounters e ON e.id = a.encounter_id
      WHERE a.question_id = ? AND e.deleted_at IS NULL AND e.project_id IN (${ph}) ${withCity ? cityFilter : ''}
      GROUP BY lower(trim(a.value))`).all(req.user.id, qrow.id, ...req.projectIds, ...(withCity ? cityParams : []))
    .filter(r => r.n >= 2 || r.mine).map(r => ({ value: String(r.value).trim(), n: r.n }));
  let rows = history(true);
  if (cityFilter && !rows.some(r => fold(r.value).includes(q))) rows = history(false);
  if (key === 'kaupunki') {
    const known = new Set(rows.map(r => fold(r.value)));
    for (const m of MUNICIPALITIES) if (!known.has(fold(m))) rows.push({ value: m, n: 0 });
  }
  // Kadunnimet: valitun kunnan kadut sovelluksen omasta aineistosta (DVV:n osoitetiedot)
  const ALIAS = { mariehamn: 'Maarianhamina', 'maarianhamina - mariehamn': 'Maarianhamina', 'pedersören kunta': 'Pedersöre' };
  const municipality = city && (ALIAS[city] || MUNICIPALITIES.find(m => fold(m) === city));
  if (key === 'kadunnimi' && municipality) {
    const names = streets.streetsFor(municipality);
    if (names) {
      const known = new Set(rows.map(r => fold(r.value)));
      for (const n of names) if (!known.has(fold(n)) && fold(n).includes(q)) rows.push({ value: n, n: 0 });
    }
  }
  // Alusta alkavat ensin, sitten sanan alusta, sitten muualta; käytetyimmät ensin
  const rank = (v) => { const f = fold(v); return f.startsWith(q) ? 0 : f.split(/[\s-]+/).some(w => w.startsWith(q)) ? 1 : f.includes(q) ? 2 : 9; };
  let ranked = rows.map(r => ({ ...r, r: rank(r.value) })).filter(r => r.r < 9);
  // Keskeltä sanaa osuvat näytetään vain, jos alkuosumia ei ole (vähemmän kohinaa)
  if (ranked.some(r => r.r < 2)) ranked = ranked.filter(r => r.r < 2);
  const items = ranked
    .sort((a, b) => a.r - b.r || b.n - a.n || a.value.localeCompare(b.value, 'fi')).slice(0, 8).map(r => r.value);
  res.json({ items });
});

// Kirjautumistavat kirjautumissivulle (ei vaadi kirjautumista)
app.get('/api/auth/config', (req, res) => res.json({ entra: auth.entraEnabled(), mfaRequired: auth.mfaRequired(), trustedDays: TRUSTED_DAYS }));

// 1. vaihe: sähköposti ja salasana (paikalliset tunnukset, esim. tuntityöntekijät)
app.post('/api/login', loginLimiter, accountLimiter, (req, res) => {
  const email = String(req.body.email || '').trim();
  const password = String(req.body.password || '');
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (u && u.auth_method === 'entra' && u.active) {
    return bad(res, auth.entraEnabled() ? 'Kirjaudu säätiön Microsoft-tunnuksella.' : 'Tämä tunnus käyttää Microsoft-kirjautumista, joka ei ole vielä käytössä. Ota yhteyttä pääkäyttäjään.', 401);
  }
  const ok = bcrypt.compareSync(password, u ? u.password_hash : DUMMY_HASH);
  if (!u || !ok || !u.active) { audit(u && u.id, 'login_failed', 'user', u && u.id, { email }); return bad(res, 'Virheellinen sähköposti tai salasana.', 401); }
  if (!(auth.mfaRequired() || u.mfa_enabled)) return completeLogin(req, res, u, 'password', () => res.json({ ok: true }));
  // Muistettu laite: koodia ei kysytä
  if (trustedDevice(req, u)) return completeLogin(req, res, u, 'password+trusted-device', () => res.json({ ok: true }));
  // 2. vaihe: todennussovelluksen koodi (tai sen käyttöönotto ensimmäisellä kerralla)
  req.session.regenerate(async (err) => {
    if (err) return bad(res, 'Kirjautuminen epäonnistui.', 500);
    req.session.pending = { userId: u.id, exp: Date.now() + PENDING_MS, fails: 0 };
    if (u.mfa_enabled) return res.json({ mfa: 'verify', trustedDays: TRUSTED_DAYS });
    const secret = auth.newSecret();
    req.session.pending.secret = auth.encrypt(secret);
    const uri = auth.otpauthUri(secret, u.email);
    const qr = await QRCode.toDataURL(uri, { margin: 1, width: 220, errorCorrectionLevel: 'M' });
    res.json({ mfa: 'setup', secret: secret.replace(/(.{4})/g, '$1 ').trim(), otpauth: uri, qr, trustedDays: TRUSTED_DAYS });
  });
});

// 2. vaihe: TOTP-koodi
app.post('/api/login/mfa', mfaLimiter, (req, res) => {
  const pend = req.session.pending;
  if (!pend || pend.exp < Date.now()) { delete req.session.pending; return bad(res, 'Kirjautuminen vanheni. Aloita alusta.', 401); }
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(pend.userId);
  if (!u || !u.active) { delete req.session.pending; return bad(res, 'Kirjautuminen epäonnistui.', 401); }
  const secret = pend.secret ? auth.decrypt(pend.secret) : (u.mfa_secret ? auth.decrypt(u.mfa_secret) : null);
  if (!secret) { delete req.session.pending; return bad(res, 'Kirjautuminen epäonnistui. Aloita alusta.', 401); }
  const step = auth.verifyTotp(secret, req.body.code, pend.secret ? null : u.mfa_last_step);
  if (step == null) {
    pend.fails = (pend.fails || 0) + 1;
    audit(u.id, 'mfa_failed', 'user', u.id);
    if (pend.fails >= 5) { delete req.session.pending; return bad(res, 'Liian monta väärää koodia. Aloita kirjautuminen alusta.', 401); }
    return bad(res, 'Koodi ei kelpaa. Tarkista koodi sovelluksesta ja yritä uudelleen.', 401);
  }
  if (pend.secret) {
    db.prepare('UPDATE users SET mfa_secret = ?, mfa_enabled = 1, mfa_last_step = ? WHERE id = ?').run(pend.secret, step, u.id);
    audit(u.id, 'mfa_enrolled', 'user', u.id);
  } else {
    db.prepare('UPDATE users SET mfa_last_step = ? WHERE id = ?').run(step, u.id);
  }
  if (TRUSTED_DAYS && (req.body.remember === true || req.body.remember === 'true')) {
    rememberDevice(res, db.prepare('SELECT * FROM users WHERE id = ?').get(u.id));
    audit(u.id, 'mfa_remember_device', 'user', u.id, { days: TRUSTED_DAYS });
  }
  completeLogin(req, res, u, 'password+mfa', () => res.json({ ok: true }));
});

// ---------------------------------------------------------------------------
// Microsoft Entra ID -kirjautuminen (säätiön työntekijät)
// Rooli tulee Entran sovellusroolista (roles-väite), jos se on annettu;
// muuten käytetään sovelluksessa määriteltyä roolia. Hankkeet hallitaan sovelluksessa.
// ---------------------------------------------------------------------------
const AUTH_COOKIE = 'kr.auth';
const loginError = (res, msg) => res.redirect('/#/kirjaudu?virhe=' + encodeURIComponent(msg));
app.get('/auth/entra', loginLimiter, async (req, res) => {
  if (!auth.entraEnabled()) return loginError(res, 'Microsoft-kirjautuminen ei ole käytössä.');
  try {
    const { generators } = require('openid-client');
    const client = await auth.entraClient();
    const st = { state: generators.state(), nonce: generators.nonce(), verifier: generators.codeVerifier(), exp: Date.now() + 10 * 60 * 1000 };
    res.cookie(AUTH_COOKIE, auth.signState(st, SESSION_SECRET), { httpOnly: true, sameSite: 'lax', secure: IS_PROD, maxAge: 10 * 60 * 1000, path: '/auth' });
    res.redirect(client.authorizationUrl({ scope: 'openid profile email', state: st.state, nonce: st.nonce,
      code_challenge: generators.codeChallenge(st.verifier), code_challenge_method: 'S256', prompt: 'select_account' }));
  } catch (e) {
    console.error('Entra-kirjautumisen aloitus epäonnistui:', e.message);
    loginError(res, 'Microsoft-kirjautumista ei saatu yhteyttä. Yritä hetken kuluttua uudelleen.');
  }
});

app.get('/auth/callback', loginLimiter, async (req, res) => {
  const st = auth.readState(auth.readCookie(req, AUTH_COOKIE), SESSION_SECRET);
  res.clearCookie(AUTH_COOKIE, { path: '/auth' });
  if (!auth.entraEnabled() || !st) return loginError(res, 'Kirjautuminen vanheni. Yritä uudelleen.');
  let claims;
  try {
    const client = await auth.entraClient();
    const params = client.callbackParams(req);
    if (params.error) return loginError(res, 'Microsoft-kirjautuminen peruttiin tai sitä ei sallittu.');
    const tokens = await client.callback(auth.entraConfig().redirectUri, params, { state: st.state, nonce: st.nonce, code_verifier: st.verifier });
    claims = tokens.claims();
  } catch (e) {
    console.error('Entra-kirjautuminen epäonnistui:', e.message);
    return loginError(res, 'Microsoft-kirjautuminen epäonnistui.');
  }
  const cfg = auth.entraConfig();
  if (claims.tid && cfg.tenant && claims.tid !== cfg.tenant) return loginError(res, 'Tunnus ei kuulu säätiön organisaatioon.');
  const oid = claims.oid || claims.sub;
  // Tunnus liitetään ensisijaisesti UPN:llä (preferred_username), jota vain tenantin ylläpito voi muuttaa;
  // email-väite ei ole luotettava tunniste (Microsoftin ohje).
  const email = String(claims.preferred_username || claims.email || '').trim().toLowerCase();
  const name = String(claims.name || email).trim();
  const roleClaims = Array.isArray(claims.roles) ? claims.roles.filter(r => perms.role(r) && perms.role(r).active) : [];
  // Useasta roolista valitaan ensimmäinen roolien järjestyksessä (Hallinta → Roolit)
  const order = Object.keys(perms.roles());
  const entraRole = order.find(r => roleClaims.includes(r)) || null;

  let u = db.prepare('SELECT * FROM users WHERE entra_oid = ?').get(oid);
  if (!u && email) u = db.prepare("SELECT * FROM users WHERE email = ? AND auth_method = 'entra' AND entra_oid IS NULL").get(email);
  if (!u && email && db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
    audit(null, 'login_failed', 'user', null, { email, method: 'entra', reason: 'local_account' });
    return loginError(res, 'Sähköpostiosoitteelle on sovelluksessa salasanatunnus. Pyydä pääkäyttäjää vaihtamaan kirjautumistavaksi Microsoft.');
  }
  if (!u && !entraRole) {
    audit(null, 'login_failed', 'user', null, { email, method: 'entra', reason: 'no_role' });
    return loginError(res, 'Sinulla ei ole vielä käyttöoikeutta. Ota yhteyttä pääkäyttäjään tai tiiminvetäjään.');
  }
  if (!u) {
    const id = db.prepare(`INSERT INTO users (email, name, password_hash, role, recorder_role, must_change_password, auth_method, entra_oid)
                           VALUES (?, ?, '!', ?, ?, 0, 'entra', ?)`).run(email || oid, name, entraRole, recorderRoleOf(entraRole), oid).lastInsertRowid;
    audit(null, 'user_create', 'user', id, { role: entraRole, method: 'entra' });
    u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  } else {
    if (!u.active) return loginError(res, 'Tunnus on suljettu.');
    const role = entraRole || u.role;
    db.prepare(`UPDATE users SET entra_oid = ?, name = ?, role = ?, recorder_role = ?, must_change_password = 0 WHERE id = ?`)
      .run(oid, name || u.name, role, recorderRoleOf(role), u.id);
    u = db.prepare('SELECT * FROM users WHERE id = ?').get(u.id);
  }
  completeLogin(req, res, u, 'entra', () => res.redirect('/#/kirjaa'));
});

app.post('/api/logout', (req, res) => { req.session.destroy(() => { res.clearCookie('kr.sid'); res.json({ ok: true }); }); });

// Piilotettu toiminto poistaa siihen liittyvän oikeuden kaikilta rooleilta
function effectivePermissions(role) {
  const p = perms.permissionsOf(role);
  if (!featureEnabled('paths')) p.pathScope = 'none';
  return p;
}

app.get('/api/me', requireAuth, (req, res) => {
  const projects = db.prepare(`SELECT id, code, name, active, digital, color FROM projects WHERE id IN (${req.projectIds.map(() => '?').join(',') || 'NULL'}) ORDER BY sort, name`).all(...req.projectIds);
  res.json({
    user: { id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role, roleLabel: perms.roleLabel(req.user.role),
            mustChangePassword: !!req.user.must_change_password, authMethod: req.user.auth_method, mfaEnabled: !!req.user.mfa_enabled, recorderRole: recorderRoleOf(req.user.role) },
    permissions: effectivePermissions(req.user.role),
    features: features(),
    projects,
    // Työntekijäseurannan hankesuodatin: säätiöläisten luvut ovat kaikista hankkeista
    staffProjects: scope(req.user, 'staffScope') === 'none' ? [] : db.prepare('SELECT id, name FROM projects ORDER BY sort, name').all(),
    // Tilastojen hankesuodatin
    dashProjects: scope(req.user, 'dashScope') === 'all' ? db.prepare('SELECT id, name FROM projects ORDER BY sort, name').all() : projects.map(({ id, name }) => ({ id, name })),
    recorderRoles: RECORDER_ROLES,
    defaultRecorderRoles: Object.fromEntries(Object.keys(perms.roles()).map(r => [r, recorderRoleOf(r)])),
    roles: Object.fromEntries(Object.values(perms.roles()).map(r => [r.key, r.label])),
    roleDescriptions: Object.fromEntries(Object.values(perms.roles()).map(r => [r.key, r.description])),
    today: today(),
    clientTracking: clients.ENABLED,
    recordTypes: recordTypes(true).map(({ key, label, description, kind, count_label, active }) => ({ key, label, description, kind, count_label, active: !!active })),
    performerTypes: performerTypes(true).map(t => ({ key: t.key, label: t.label, recorderRole: RECORDER_ROLES[t.recorder_index], active: !!t.active })),
  });
});

app.post('/api/me/password', requireAuth, (req, res) => {
  if (req.user.auth_method === 'entra') return bad(res, 'Microsoft-tunnuksen salasanaa hallitaan Microsoftin palveluissa.');
  const { current, next: newPw } = req.body;
  const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (!bcrypt.compareSync(String(current || ''), u.password_hash)) return bad(res, 'Nykyinen salasana on väärin.');
  if (typeof newPw !== 'string' || newPw.length < 12) return bad(res, 'Uuden salasanan on oltava vähintään 12 merkkiä.');
  if (newPw === current) return bad(res, 'Uusi salasana ei voi olla sama kuin vanha.');
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(bcrypt.hashSync(newPw, 12), req.user.id);
  // Muut kirjautumiset (esim. toinen laite) päättyvät; tämä istunto jatkuu
  db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ? AND sid <> ?").run(req.user.id, req.sessionID);
  audit(req.user.id, 'password_changed', 'user', req.user.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Lomake ja kirjaukset
// ---------------------------------------------------------------------------
app.get('/api/form', requireAuth, (req, res) => {
  const qs = db.prepare(`SELECT * FROM questions WHERE active = 1 AND (project_id IS NULL OR project_id IN (${req.projectIds.map(() => '?').join(',') || 'NULL'}))
                         ORDER BY project_id IS NOT NULL, sort, id`).all(...req.projectIds).map(parseQ);
  const services = db.prepare('SELECT id, name FROM referral_services WHERE active = 1 ORDER BY sort, name').all();
  const members = Object.fromEntries(req.projectIds.map(pid => [pid, projectMembers(pid).filter(m => m.id !== req.user.id).map(({ id, name, role }) => ({ id, name, recorderRole: recorderRoleOf(role) }))]));
  res.json({ questions: qs, referralServices: featureEnabled('paths') ? services : [], clientTracking: clients.ENABLED, members, digitalLocation: DIGITAL_LOCATION });
});

app.post('/api/encounters', requireAuth, requirePerm('record'), (req, res) => {
  // Uudelleenlähetyksen tunniste: jos yhteys katkesi vastauksen aikana ja selain lähettää saman
  // kirjauksen uudelleen, palautetaan jo tallennettu kirjaus eikä synny kaksoiskappaletta.
  const reqId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(req.body.client_request_id || '')) ? String(req.body.client_request_id).toLowerCase() : null;
  if (reqId) {
    const prev = db.prepare('SELECT id, created_by FROM encounters WHERE id = ?').get(reqId);
    if (prev && prev.created_by === req.user.id) return res.status(201).json({ id: prev.id, duplicate: true });
  }
  const v = validateEncounter(req.body, req.user, req.projectIds);
  if (v.error) return bad(res, v.error);
  // Palveluohjausten seuranta kuuluu Asiakaspolut-toimintoon: piilotettuna ohjauksia ei kirjata
  const body = featureEnabled('paths') ? req.body : { ...req.body, referrals: [], referral_updates: [] };
  const cp = clients.prepareClientPart(body, v.data.kind, sensitiveHit, v.data.project_id, v.data.person_count);
  if (cp.error) return bad(res, cp.error);
  const id = reqId && !db.prepare('SELECT 1 FROM encounters WHERE id = ?').get(reqId) ? reqId : crypto.randomUUID();
  db.transaction(() => {
    db.prepare(`INSERT INTO encounters (id, project_id, encounter_date, encounter_type, kind, encounter_count, person_count, pseudonym, recorder_role, created_by, performed_by, performer_type)
                VALUES (@id, @project_id, @encounter_date, @encounter_type, @kind, @encounter_count, @person_count, @pseudonym, @recorder_role, @created_by, @performed_by, @performer_type)`)
      .run({ id, ...v.data, created_by: req.user.id });
    const ins = db.prepare('INSERT INTO encounter_answers (encounter_id, question_id, value) VALUES (?, ?, ?)');
    for (const a of v.answers) ins.run(id, a.question_id, a.value);
    clients.applyClientPart(cp, { encounterId: id, encounterDate: v.data.encounter_date, userId: req.user.id });
    audit(req.user.id, 'encounter_create', 'encounter', id, cp.client || cp.services.length || cp.updates.length || cp.group.length
      ? { client: cp.client ? cp.client.mode : 'none', referrals: cp.services.length, referral_updates: cp.updates.length,
          ...(cp.group.length ? { group_clients: cp.group.length, group_new: cp.group.filter(g => !g.id).length } : {}) } : null);
  })();
  res.status(201).json({ id });
});

app.get('/api/encounters', requireAuth, (req, res) => {
  if (scope(req.user, 'viewScope') === 'none') return bad(res, 'Ei oikeutta.', 403);
  const w = encounterVisibleWhere(req.user, req.projectIds);
  const where = ['e.deleted_at IS NULL', w.sql]; const params = [...w.params];
  if (isDate(req.query.from)) { where.push('e.encounter_date >= ?'); params.push(req.query.from); }
  if (isDate(req.query.to)) { where.push('e.encounter_date <= ?'); params.push(req.query.to); }
  if (req.query.project_id) { where.push('e.project_id = ?'); params.push(Number(req.query.project_id)); }
  if (req.query.type && recordType(req.query.type)) { where.push('e.encounter_type = ?'); params.push(String(req.query.type)); }
  if (req.query.created_by && scope(req.user, 'viewScope') !== 'own') { where.push('(e.created_by = ? OR e.performed_by = ?)'); params.push(Number(req.query.created_by), Number(req.query.created_by)); }
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const whereSql = where.join(' AND ');
  const totals = db.prepare(`SELECT COUNT(*) rows, COALESCE(SUM(CASE WHEN kind <> 'tavoittaminen' THEN encounter_count END),0) encounters,
      COALESCE(SUM(CASE WHEN kind = 'tavoittaminen' THEN encounter_count END),0) reach FROM encounters e WHERE ${whereSql}`).get(...params);
  const rows = db.prepare(`SELECT e.id, e.encounter_date, e.encounter_type, e.kind, e.encounter_count, e.person_count, e.created_at, e.updated_at, e.is_test,
                                  e.project_id, e.created_by, e.performed_by, e.performer_type, p.name project_name, u.name created_by_name, pu.name performed_by_name
                           FROM encounters e JOIN projects p ON p.id = e.project_id JOIN users u ON u.id = e.created_by LEFT JOIN users pu ON pu.id = e.performed_by
                           WHERE ${whereSql} ORDER BY e.encounter_date DESC, e.created_at DESC, e.rowid DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  for (const r of rows) {
    r.canEdit = allowsEncounter(req.user, 'editScope', r, req.projectIds);
    r.canDelete = allowsEncounter(req.user, 'deleteScope', r, req.projectIds);
  }
  res.json({ rows, total: totals.rows, totalEncounters: totals.encounters, totalReach: totals.reach });
});

function loadEncounter(id) {
  return db.prepare('SELECT * FROM encounters WHERE id = ? AND deleted_at IS NULL').get(String(id));
}

app.get('/api/encounters/:id', requireAuth, (req, res) => {
  const e = loadEncounter(req.params.id);
  if (!e || !allowsEncounter(req.user, 'viewScope', e, req.projectIds)) return bad(res, 'Kirjausta ei löydy.', 404);
  const answers = db.prepare(`SELECT q.key, q.type, a.value FROM encounter_answers a JOIN questions q ON q.id = a.question_id WHERE a.encounter_id = ?`).all(e.id);
  const ans = {};
  for (const a of answers) ans[a.key] = a.type === 'multichoice' ? JSON.parse(a.value) : a.value;
  // Myös käytöstä poistettujen kysymysten vastaukset näytetään
  const allQs = db.prepare(`SELECT * FROM questions WHERE project_id IS NULL OR project_id = ? ORDER BY project_id IS NOT NULL, sort, id`).all(e.project_id).map(parseQ);
  const referralsMade = db.prepare(`SELECT rs.name service, r.status, r.status_on FROM referrals r JOIN referral_services rs ON rs.id = r.service_id
                                    WHERE r.encounter_id = ? ORDER BY rs.sort`).all(e.id);
  const referralUpdates = db.prepare(`SELECT rs.name service, r.status, r.referred_on FROM referrals r JOIN referral_services rs ON rs.id = r.service_id
                                      WHERE r.status_encounter_id = ? ORDER BY r.referred_on`).all(e.id);
  const { pseudonym, client_id, ...pub } = e;
  const nameOf = (id) => id == null ? null : (db.prepare('SELECT name FROM users WHERE id = ?').get(id) || {}).name || null;
  pub.created_by_name = nameOf(e.created_by); pub.performed_by_name = nameOf(e.performed_by);
  const groupClients = db.prepare('SELECT COUNT(*) n FROM encounter_clients WHERE encounter_id = ?').get(e.id).n;
  res.json({ encounter: { ...pub, client_linked: !!client_id, group_clients: groupClients, referrals: referralsMade, referral_updates: referralUpdates, answers: ans,
    canEdit: allowsEncounter(req.user, 'editScope', e, req.projectIds), canDelete: allowsEncounter(req.user, 'deleteScope', e, req.projectIds) },
    questions: allQs });
});

app.put('/api/encounters/:id', requireAuth, (req, res) => {
  const e = loadEncounter(req.params.id);
  if (!e || !allowsEncounter(req.user, 'editScope', e, req.projectIds)) return bad(res, 'Ei oikeutta korjata tätä kirjausta.', 403);
  // Korjaaja voi siirtää kirjauksen vain hankkeeseen, johon hänellä on oikeus.
  const v = validateEncounter(req.body, req.user, req.projectIds, e);
  if (v.error) return bad(res, v.error);
  db.transaction(() => {
    db.prepare(`UPDATE encounters SET project_id=@project_id, encounter_date=@encounter_date, encounter_type=@encounter_type, kind=@kind,
                encounter_count=@encounter_count, person_count=@person_count,
                performed_by=@performed_by, performer_type=@performer_type, recorder_role=@recorder_role,
                updated_by=@uid, updated_at=datetime('now') WHERE id=@id`).run({ ...v.data, uid: req.user.id, id: e.id });
    // Säilytetään käytöstä poistettujen kysymysten vastaukset, korvataan aktiivisten.
    db.prepare(`DELETE FROM encounter_answers WHERE encounter_id = ? AND question_id IN (SELECT id FROM questions WHERE active = 1)`).run(e.id);
    const ins = db.prepare('INSERT INTO encounter_answers (encounter_id, question_id, value) VALUES (?, ?, ?)');
    for (const a of v.answers) ins.run(e.id, a.question_id, a.value);
    audit(req.user.id, 'encounter_update', 'encounter', e.id);
  })();
  res.json({ ok: true });
});

app.delete('/api/encounters/:id', requireAuth, (req, res) => {
  const e = loadEncounter(req.params.id);
  if (!e || !allowsEncounter(req.user, 'deleteScope', e, req.projectIds)) return bad(res, 'Ei oikeutta poistaa tätä kirjausta.', 403);
  db.prepare("UPDATE encounters SET deleted_at = datetime('now'), deleted_by = ? WHERE id = ?").run(req.user.id, e.id);
  audit(req.user.id, 'encounter_delete', 'encounter', e.id);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Työntekijäkohtainen seuranta (admin: kaikki, tiiminvetäjä: omien hankkeiden kirjaukset,
// hanketyöntekijä: omat tiedot + hankkeiden kokonaismäärät ilman muiden työntekijöiden erittelyä)
// ---------------------------------------------------------------------------
function staffScopeSql(req, alias = 'e') {
  const s = scope(req.user, 'staffScope');
  if (s === 'all') return { sql: '1=1', params: [] };
  return { sql: `${alias}.project_id IN (${req.projectIds.map(() => '?').join(',') || 'NULL'})`, params: [...req.projectIds] };
}
// Säätiön työntekijät (roolit, joilla on säätiöläinen-merkintä) näkyvät kaikille seurannan käyttäjille
// kaikkien hankkeiden luvuin. Muut kirjaajat (tuntityöntekijät) näkyvät oikeuksien mukaan
// (all: kaikki, projects: omien hankkeiden, own: vain yhteismäärä omista hankkeista).
const isFoundation = (role) => perms.isFoundation(role);
const sqlList = (keys) => (keys.length ? keys.map(k => `'${String(k).replace(/'/g, "''")}'`).join(',') : "''");
const recordingKeys = (foundation) => Object.values(perms.roles()).filter(r => r.foundation === foundation && r.permissions.record).map(r => r.key);
const foundationCond = () => `pu.role IN (${sqlList(perms.foundationKeys())})`;
function staffFilters(req, { unscoped = false } = {}) {
  const sc = unscoped ? { sql: '1=1', params: [] } : staffScopeSql(req);
  const where = ['e.deleted_at IS NULL', sc.sql]; const params = [...sc.params];
  if (isDate(req.query.from)) { where.push('e.encounter_date >= ?'); params.push(req.query.from); }
  if (isDate(req.query.to)) { where.push('e.encounter_date <= ?'); params.push(req.query.to); }
  if (req.query.project_id) { where.push('e.project_id = ?'); params.push(Number(req.query.project_id)); }
  return { sql: where.join(' AND '), params };
}
const ratingQ = (key) => (db.prepare('SELECT id FROM questions WHERE key = ?').get(key) || {}).id || -1;

// Tuntityöntekijät, jotka kuuluvat tarkastelijan näkyvyyteen (myös ne, joilla ei ole kirjauksia)
function hourlyUserIds(req) {
  const keys = sqlList(recordingKeys(false));
  if (scope(req.user, 'staffScope') === 'all') return db.prepare(`SELECT id FROM users WHERE role IN (${keys}) AND (active = 1 OR is_test = 1)`).all().map(r => r.id);
  if (!req.projectIds.length) return [];
  return db.prepare(`SELECT DISTINCT up.user_id id FROM user_projects up JOIN users u ON u.id = up.user_id
    WHERE u.role IN (${keys}) AND up.project_id IN (${req.projectIds.map(() => '?').join(',')})`).all(...req.projectIds).map(r => r.id);
}

const STAFF_STATS_SQL = (where, roleCond) => `
    SELECT e.performed_by user_id, COUNT(*) rows, COALESCE(SUM(CASE WHEN e.kind <> 'tavoittaminen' THEN e.encounter_count END), 0) encounters,
           COALESCE(SUM(CASE WHEN e.kind = 'tavoittaminen' THEN e.encounter_count END), 0) reach,
           SUM(e.kind = 'yksilo') yksilo_rows,
           SUM(e.kind = 'ryhma') ryhma_rows,
           COALESCE(SUM(CASE WHEN e.kind = 'ryhma' THEN e.encounter_count END), 0) ryhma_encounters,
           COUNT(DISTINCT e.encounter_date) active_days, MAX(e.encounter_date) last_date, MAX(e.created_at) last_saved,
           AVG(CAST(w.value AS REAL)) worker_rating, AVG(CAST(c.value AS REAL)) client_rating, COUNT(c.value) client_rating_n
    FROM encounters e
    JOIN users pu ON pu.id = e.performed_by
    LEFT JOIN encounter_answers w ON w.encounter_id = e.id AND w.question_id = ?
    LEFT JOIN encounter_answers c ON c.encounter_id = e.id AND c.question_id = ?
    WHERE ${where} AND ${roleCond} GROUP BY e.performed_by`;

app.get('/api/staff', requireAuth, (req, res) => {
  const sc = scope(req.user, 'staffScope');
  if (sc === 'none') return bad(res, 'Ei oikeutta.', 403);
  const wr = ratingQ('tyontekijan_arvio'), cr = ratingQ('asiakkaan_arvio');
  const fAll = staffFilters(req, { unscoped: true }), fScoped = staffFilters(req);
  const foundationStats = db.prepare(STAFF_STATS_SQL(fAll.sql, foundationCond())).all(wr, cr, ...fAll.params);
  const hourlyStats = db.prepare(STAFF_STATS_SQL(fScoped.sql, `NOT ${foundationCond()}`)).all(wr, cr, ...fScoped.params);
  const blank = { rows: 0, encounters: 0, reach: 0, yksilo_rows: 0, ryhma_rows: 0, ryhma_encounters: 0, active_days: 0,
    last_date: null, last_saved: null, worker_rating: null, client_rating: null, client_rating_n: 0 };
  const load = (ids) => ids.length ? db.prepare(`SELECT id, name, role, recorder_role, active, is_test FROM users WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) : [];
  const build = (users, stats) => { const m = new Map(stats.map(x => [x.user_id, x])); return users.map(u => ({ ...u, ...blank, ...(m.get(u.id) || {}) })); };

  // Säätiöläiset: aktiiviset kirjaavat säätiöläiset (paitsi admin) sekä kaikki, joilla on kirjauksia
  const fIds = new Set([...db.prepare(`SELECT id FROM users WHERE role IN (${sqlList(recordingKeys(true).filter(k => k !== 'admin'))}) AND (active = 1 OR is_test = 1)`).all().map(r => r.id),
    ...foundationStats.map(x => x.user_id)]);
  const foundation = build(load([...fIds]), foundationStats);
  const hIds = new Set([...hourlyUserIds(req), ...hourlyStats.map(x => x.user_id)]);
  const hourly = build(load([...hIds]), hourlyStats);

  const sum = (list) => ({ rows: list.reduce((a, r) => a + r.rows, 0), encounters: list.reduce((a, r) => a + r.encounters, 0),
    reach: list.reduce((a, r) => a + r.reach, 0), staff: list.filter(r => r.rows > 0).length });
  const sort = (list) => list.sort((a, b) => b.encounters - a.encounters || a.name.localeCompare(b.name, 'fi'));
  if (sc === 'own') {
    // Tuntityöntekijöistä vain yhteismäärät
    const others = sum(hourly); const shown = sum(foundation);
    return res.json({ rows: sort(foundation), totals: { rows: shown.rows + others.rows, encounters: shown.encounters + others.encounters, staff: shown.staff + others.staff },
      others, ownOnly: true });
  }
  const rows = sort([...foundation, ...hourly]);
  const t = sum(rows);
  res.json({ rows, totals: { rows: t.rows, encounters: t.encounters } });
});

app.get('/api/staff/:id', requireAuth, (req, res) => {
  const sc = scope(req.user, 'staffScope');
  if (sc === 'none') return bad(res, 'Ei oikeutta.', 403);
  const id = Number(req.params.id);
  const u = db.prepare('SELECT id, name, email, role, recorder_role, active, is_test, last_login_at, created_at FROM users WHERE id = ?').get(id);
  if (!u) return bad(res, 'Työntekijää ei löydy.', 404);
  const foundationUser = isFoundation(u.role);
  const visible = foundationUser || sc === 'all' || (sc === 'projects' && (hourlyUserIds(req).includes(id) ||
    db.prepare(`SELECT 1 FROM encounters e WHERE e.performed_by = ? AND ${staffScopeSql(req).sql} LIMIT 1`).get(id, ...staffScopeSql(req).params)));
  if (!visible) return bad(res, 'Työntekijää ei löydy.', 404);
  // Säätiöläisen luvut kaikista hankkeista, tuntityöntekijän oikeuksien mukaan
  const f = staffFilters(req, { unscoped: foundationUser });
  if (sc !== 'all') { delete u.email; delete u.last_login_at; }
  const where = `e.performed_by = ? AND ${f.sql}`; const params = [id, ...f.params];
  const wr = ratingQ('tyontekijan_arvio'), cr = ratingQ('asiakkaan_arvio');
  const kpi = db.prepare(`SELECT COUNT(*) rows, COALESCE(SUM(CASE WHEN e.kind <> 'tavoittaminen' THEN e.encounter_count END), 0) encounters,
      COALESCE(SUM(CASE WHEN e.kind = 'tavoittaminen' THEN e.encounter_count END), 0) reach,
      COALESCE(SUM(e.kind = 'yksilo'), 0) yksilo_rows, COALESCE(SUM(e.kind = 'ryhma'), 0) ryhma_rows,
      COALESCE(SUM(CASE WHEN e.kind = 'ryhma' THEN e.encounter_count END), 0) ryhma_encounters,
      COALESCE(SUM(CASE WHEN e.kind = 'ryhma' THEN e.person_count END), 0) ryhma_persons,
      COUNT(DISTINCT e.encounter_date) active_days, MIN(e.encounter_date) first_date, MAX(e.encounter_date) last_date,
      COUNT(DISTINCT e.client_id) distinct_pseudonyms,
      AVG(CAST(w.value AS REAL)) worker_rating, AVG(CAST(c.value AS REAL)) client_rating, COUNT(c.value) client_rating_n,
      AVG(julianday(e.created_at) - julianday(e.encounter_date)) avg_delay_days
    FROM encounters e
    LEFT JOIN encounter_answers w ON w.encounter_id = e.id AND w.question_id = ?
    LEFT JOIN encounter_answers c ON c.encounter_id = e.id AND c.question_id = ?
    WHERE ${where}`).get(wr, cr, ...params);
  const monthly = db.prepare(`SELECT substr(e.encounter_date, 1, 7) month, COUNT(*) rows, COALESCE(SUM(CASE WHEN e.kind <> 'tavoittaminen' THEN e.encounter_count END), 0) encounters,
      COALESCE(SUM(CASE WHEN e.kind = 'yksilo' THEN e.encounter_count END), 0) yksilo,
      COALESCE(SUM(CASE WHEN e.kind = 'ryhma' THEN e.encounter_count END), 0) ryhma
    FROM encounters e WHERE ${where} GROUP BY month ORDER BY month`).all(...params);
  const byProject = db.prepare(`SELECT p.name, COUNT(*) rows, COALESCE(SUM(CASE WHEN e.kind <> 'tavoittaminen' THEN e.encounter_count END), 0) encounters
    FROM encounters e JOIN projects p ON p.id = e.project_id WHERE ${where} GROUP BY p.id ORDER BY encounters DESC`).all(...params);
  const workerRatings = db.prepare(`SELECT w.value rating, COUNT(*) n FROM encounters e JOIN encounter_answers w ON w.encounter_id = e.id AND w.question_id = ?
    WHERE ${where} GROUP BY w.value ORDER BY w.value`).all(wr, ...params);
  const byLocation = db.prepare(`SELECT a.value name, COUNT(*) rows, COALESCE(SUM(CASE WHEN e.kind <> 'tavoittaminen' THEN e.encounter_count END), 0) encounters FROM encounters e
    JOIN encounter_answers a ON a.encounter_id = e.id AND a.question_id = (SELECT id FROM questions WHERE key = 'sijainti')
    WHERE ${where} GROUP BY a.value ORDER BY encounters DESC`).all(...params);
  res.json({ user: { ...u, roleLabel: perms.roleLabel(u.role) }, kpi, monthly, byProject, workerRatings, byLocation });
});

// ---------------------------------------------------------------------------
// Asiakastunnisteet (kaikki kirjaajat) – rajoitettu, ettei tunnisteita voi arvailla
// ---------------------------------------------------------------------------
const clientLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: Number(process.env.CLIENT_LOOKUP_LIMIT || 60), standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => 'u' + req.session.userId, validate: false,
  message: { error: 'Liian monta tunnistehakua. Odota hetki ja yritä uudelleen.' } });

app.post('/api/clients/lookup', requireAuth, requirePerm('record'), clientLimiter, (req, res) => {
  if (!clients.ENABLED) return bad(res, 'Asiakastunnisteet eivät ole käytössä.', 503);
  const ref = String(req.body.ref || '');
  const projectId = Number(req.body.project_id);
  if (!req.projectIds.includes(projectId)) return bad(res, 'Valitse ensin hanke.');
  const err = clients.validateRef(ref, sensitiveHit); if (err) return bad(res, err);
  const c = clients.findClient(projectId, ref);
  audit(req.user.id, 'client_lookup', 'client', null, { mode: req.body.mode === 'new' ? 'new' : 'existing', found: !!c });
  if (req.body.mode === 'new') return res.json({ available: !c });
  if (!c) return res.json({ found: false });
  res.json({ found: true, summary: clients.clientSummary(c.id) });
});
app.post('/api/clients/generate', requireAuth, requirePerm('record'), clientLimiter, (req, res) => {
  if (!clients.ENABLED) return bad(res, 'Asiakastunnisteet eivät ole käytössä.', 503);
  const projectId = Number(req.body.project_id);
  if (!req.projectIds.includes(projectId)) return bad(res, 'Valitse ensin hanke.');
  res.json({ code: clients.generateUniqueCode(projectId) });
});

// ---------------------------------------------------------------------------
// Asiakaspolut (admin: kaikki, tiiminvetäjä: omien hankkeiden kirjaukset). Vain koosteita.
// ---------------------------------------------------------------------------
app.get('/api/paths', requireAuth, (req, res) => {
  if (!featureEnabled('paths')) return bad(res, 'Asiakaspolut eivät ole käytössä.', 404);
  const s = scope(req.user, 'pathScope');
  if (s === 'none') return bad(res, 'Ei oikeutta.', 403);
  const projectIds = s === 'all' ? db.prepare('SELECT id FROM projects').all().map(r => r.id) : req.projectIds;
  const projectId = req.query.project_id ? Number(req.query.project_id) : null;
  if (projectId && !projectIds.includes(projectId)) return bad(res, 'Ei oikeutta.', 403);
  res.json(clients.pathStats({ from: isDate(req.query.from) ? req.query.from : null, to: isDate(req.query.to) ? req.query.to : null, projectIds, projectId }));
});

// Toistuvat yksilöasiakkuudet: osa tilastoja (samat oikeudet kuin Tilastoilla). Vain koosteita.
app.get('/api/recurring', requireAuth, (req, res) => {
  const s = scope(req.user, 'dashScope');
  if (s === 'none') return bad(res, 'Ei oikeutta.', 403);
  const projectIds = s === 'all' ? db.prepare('SELECT id FROM projects').all().map(r => r.id) : req.projectIds;
  const projectId = req.query.project_id ? Number(req.query.project_id) : null;
  if (projectId && !projectIds.includes(projectId)) return bad(res, 'Ei oikeutta.', 403);
  const from = isDate(req.query.from) ? req.query.from : today().slice(0, 4) + '-01-01';
  const to = isDate(req.query.to) ? req.query.to : today();
  if (from > to) return bad(res, 'Tarkista aikaväli.');
  res.json({ from, to, ...clients.recurringStats({ from, to, projectIds, projectId }) });
});

// Kytkettävät toiminnot (vain admin)
// Asetusten siirto ympäristöstä toiseen (hankkeet, kirjaustyypit, toteuttajat, ohjauspalvelut, kysymykset)
const requireConfigAdmin = (req, res, next) => (can(req.user, 'manageQuestions') && can(req.user, 'manageProjects') ? next() : bad(res, 'Ei oikeutta.', 403));
app.get('/api/admin/config/export', requireAuth, requireConfigAdmin, (req, res) => {
  const data = configsync.exportConfig();
  audit(req.user.id, 'config_export', 'settings', null, { questions: data.questions.length, projects: data.projects.length });
  res.setHeader('Content-Disposition', `attachment; filename="kohtaamiset-asetukset_${today()}.json"`);
  res.type('application/json').send(JSON.stringify(data, null, 2));
});
app.post('/api/admin/config/import', requireAuth, requireConfigAdmin, configJsonBody, (req, res) => {
  const data = req.body && req.body.data;
  const result = req.body && req.body.apply === true ? configsync.apply(data) : configsync.plan(data);
  if (result.error) return bad(res, result.error);
  if (req.body.apply === true) {
    audit(req.user.id, 'config_import', 'settings', null, Object.fromEntries(result.sections.map(s => [s.key, { lisatty: s.create.length, paivitetty: s.update.length, pois_kaytosta: s.deactivate.length }])));
  }
  res.json({ applied: req.body.apply === true, ...result });
});

app.get('/api/features', requireAuth, requirePerm('manageUsers'), (req, res) => {
  res.json({ features: Object.entries(FEATURES).map(([key, f]) => ({ key, label: f.label, description: f.description, enabled: featureEnabled(key) })) });
});
app.put('/api/features/:key', requireAuth, requirePerm('manageUsers'), (req, res) => {
  if (!FEATURES[req.params.key]) return bad(res, 'Tuntematon toiminto.', 404);
  const on = req.body.enabled === true;
  setFeature(req.params.key, on);
  audit(req.user.id, on ? 'feature_enable' : 'feature_disable', 'feature', req.params.key);
  res.json({ key: req.params.key, enabled: on });
});

// Tilastot (dashboard): säätiöläiset (admin, tiiminvetäjä, hanketyöntekijä) kaikki hankkeet
app.get('/api/dashboard', requireAuth, (req, res) => {
  const s = scope(req.user, 'dashScope');
  if (s === 'none') return bad(res, 'Ei oikeutta.', 403);
  const projectIds = s === 'all' ? db.prepare('SELECT id FROM projects').all().map(r => r.id) : req.projectIds;
  const projectId = req.query.project_id ? Number(req.query.project_id) : null;
  if (projectId && !projectIds.includes(projectId)) return bad(res, 'Ei oikeutta.', 403);
  const from = isDate(req.query.from) ? req.query.from : today().slice(0, 4) + '-01-01';
  const to = isDate(req.query.to) ? req.query.to : today();
  if (from > to) return bad(res, 'Tarkista aikaväli.');
  const allTypes = recordTypes(true).map(t => t.key);
  const types = req.query.types ? String(req.query.types).split(',').filter(t => allTypes.includes(t)) : allTypes;
  if (!types.length) return bad(res, 'Valitse vähintään yksi kirjaustyyppi.');
  const role = RECORDER_ROLES.includes(req.query.role) ? req.query.role : null;
  // Hankkeen tilastot: vain omat hankkeet, rajaus hankkeen omilla kysymyksillä (enintään 3 ehtoa)
  const own = req.query.own === '1' || !!req.query.qf;
  let answerFilters = [], questions = null;
  if (own) {
    if (!projectId || !req.projectIds.includes(projectId)) return bad(res, 'Valitse oma hanke.', 403);
    questions = filterQuestions(projectId);
    let qf = []; try { qf = JSON.parse(String(req.query.qf || '[]')); } catch { return bad(res, 'Virheellinen kysymysrajaus.'); }
    if (!Array.isArray(qf) || qf.length > 3) return bad(res, 'Valitse enintään kolme kysymystä.');
    for (const f of qf) {
      const q = questions.find(x => x.key === (f && f.q));
      const values = Array.isArray(f && f.v) ? [...new Set(f.v.map(String))] : [];
      if (!q) return bad(res, 'Kysymys ei kuulu hankkeelle.');
      if (!values.length || values.some(v => !q.options.includes(v))) return bad(res, 'Tarkista kysymyksen vastausvaihtoehdot.');
      if (answerFilters.some(x => x.id === q.id)) return bad(res, 'Sama kysymys on valittu kahdesti.');
      answerFilters.push({ id: q.id, type: q.type, values });
    }
  }
  // Yhteisten kysymysten suodattimet: cf = {"kysymys": ["vaihtoehto", …]} (mikä tahansa valituista)
  const commonFilters = [];
  if (req.query.cf) {
    let cf; try { cf = JSON.parse(String(req.query.cf)); } catch { return bad(res, 'Virheellinen suodatin.'); }
    if (!cf || typeof cf !== 'object' || Array.isArray(cf)) return bad(res, 'Virheellinen suodatin.');
    const allowed = commonFilterQuestions();
    for (const [key, vals] of Object.entries(cf)) {
      const q = allowed.find(x => x.key === key);
      const values = Array.isArray(vals) ? [...new Set(vals.map(String))] : [];
      if (!q) return bad(res, 'Suodatin ei ole käytössä.');
      if (!values.length) continue;
      if (values.some(v => !q.options.includes(v))) return bad(res, 'Tarkista suodattimen vaihtoehdot.');
      commonFilters.push({ id: q.id, type: q.type, values });
    }
  }
  const result = dashboard({ from, to, projectIds, projectId, types, role, answerFilters, commonFilters,
    ika: req.query.ika ? [].concat(req.query.ika).map(String).slice(0, 20) : null, sukupuoli: req.query.sukupuoli ? String(req.query.sukupuoli) : null,
    compare: String(req.query.compare || 'none'), kaupunki: req.query.kaupunki ? String(req.query.kaupunki).slice(0, 100) : null });
  res.json(questions ? { ...result, filterQuestions: questions } : result);
});

// Ohjauspalveluiden ylläpito (admin)
app.get('/api/referral-services', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  res.json({ services: db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM referrals r WHERE r.service_id = s.id) referral_count
                                   FROM referral_services s ORDER BY sort, name`).all() });
});
app.post('/api/referral-services', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const name = String(req.body.name || '').trim();
  if (name.length < 2) return bad(res, 'Anna palvelun nimi.');
  if (db.prepare('SELECT 1 FROM referral_services WHERE name = ?').get(name)) return bad(res, 'Palvelu on jo listalla.');
  const sort = (db.prepare('SELECT MAX(sort) m FROM referral_services').get().m || 0) + 10;
  const id = db.prepare('INSERT INTO referral_services (name, sort) VALUES (?, ?)').run(name, sort).lastInsertRowid;
  audit(req.user.id, 'referral_service_create', 'referral_service', id, { name });
  res.status(201).json({ id });
});
app.put('/api/referral-services/:id', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const name = String(req.body.name || '').trim();
  if (name.length < 2) return bad(res, 'Anna palvelun nimi.');
  if (db.prepare('SELECT 1 FROM referral_services WHERE name = ? AND id <> ?').get(name, Number(req.params.id))) return bad(res, 'Palvelu on jo listalla.');
  const r = db.prepare('UPDATE referral_services SET name = ?, active = ?, sort = COALESCE(?, sort) WHERE id = ?')
    .run(name, req.body.active === false ? 0 : 1, Number.isInteger(req.body.sort) ? req.body.sort : null, Number(req.params.id));
  if (!r.changes) return bad(res, 'Palvelua ei löydy.', 404);
  audit(req.user.id, 'referral_service_update', 'referral_service', req.params.id, { name, active: req.body.active !== false });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Excel-vienti
// ---------------------------------------------------------------------------
app.get('/api/export', requireAuth, async (req, res) => {
  const s = scope(req.user, 'exportScope');
  if (s === 'none') return bad(res, 'Ei oikeutta.', 403);
  if (!isDate(req.query.from) || !isDate(req.query.to) || req.query.from > req.query.to) return bad(res, 'Anna kelvollinen aikaväli.');
  const allowed = s === 'all' ? db.prepare('SELECT id FROM projects').all().map(r => r.id) : req.projectIds;
  let ids = String(req.query.projects || '').split(',').filter(Boolean).map(Number);
  if (ids.length === 0) ids = allowed;                       // "kaikki" = kaikki sallitut
  if (!ids.every(id => allowed.includes(id))) return bad(res, 'Ei oikeutta valittuihin hankkeisiin.', 403);
  if (ids.length === 0) return bad(res, 'Ei hankkeita vietäväksi.');
  const wb = buildWorkbook({ from: req.query.from, to: req.query.to, projectIds: ids });
  audit(req.user.id, 'export', 'encounter', null, { from: req.query.from, to: req.query.to, projects: ids });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="kohtaamiset_${req.query.from}_${req.query.to}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
});

// ---------------------------------------------------------------------------
// Ylläpito: käyttäjät
// ---------------------------------------------------------------------------
const tempPassword = () => crypto.randomBytes(9).toString('base64url');

// ---------------------------------------------------------------------------
// Virheloki: selaimen ilmoitukset ja ylläpitonäkymä
// ---------------------------------------------------------------------------
const clientErrorLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 40, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Liian monta ilmoitusta.' } });
app.post('/api/client-errors', clientErrorLimiter, (req, res) => {
  const items = (Array.isArray(req.body.items) ? req.body.items : [req.body]).slice(0, 10);
  const ctx = requestContext(req);
  const codes = [];
  for (const it of items) {
    const kind = ['js_error', 'network', 'feedback'].includes(it.kind) ? it.kind : null;
    if (!kind) continue;
    if (kind === 'feedback' && !ctx.user_id) continue;   // palaute vain kirjautuneilta
    codes.push(errorlog.log({ ...ctx, source: 'client', kind, method: it.method ? String(it.method).slice(0, 8) : null,
      path: it.path ? String(it.path) : null, view: it.view ? String(it.view) : ctx.view, status: Number.isInteger(it.status) ? it.status : null,
      message: it.message, detail: it.detail, code: /^[0-9A-F]{6}$/.test(String(it.code || '')) ? String(it.code) : undefined }));
  }
  res.status(201).json({ codes });
});
app.get('/api/errors', requireAuth, requirePerm('manageUsers'), (req, res) => {
  res.json({ rows: errorlog.list({ days: req.query.days, kind: req.query.kind || null }), build: BUILD_ID, node: process.version });
});
app.delete('/api/errors', requireAuth, requirePerm('manageUsers'), (req, res) => {
  const n = errorlog.clear();
  audit(req.user.id, 'errorlog_clear', 'error_log', null, { deleted: n });
  res.json({ deleted: n });
});

// ---------------------------------------------------------------------------
// Roolit ja oikeudet (Hallinta → Roolit)
// ---------------------------------------------------------------------------
function roleView(r) {
  const n = db.prepare('SELECT COUNT(*) n FROM users WHERE role = ? AND active = 1').get(r.key).n;
  return { key: r.key, label: r.label, description: r.description, recorder_index: r.recorderIndex, recorder_role: RECORDER_ROLES[r.recorderIndex],
    foundation: r.foundation, builtin: r.builtin, active: r.active, sort: r.sort, permissions: r.permissions, locked: r.key === 'admin', users: n };
}
function validateRole(b) {
  const label = String(b.label || '').trim();
  if (label.length < 2 || label.length > 60) return 'Anna roolin nimi (2–60 merkkiä).';
  if (String(b.description || '').length > 200) return 'Kuvaus on liian pitkä.';
  if (![0, 1].includes(Number(b.recorder_index))) return 'Valitse, mikä kirjaajan rooli kirjauksiin tallentuu.';
  return null;
}
app.get('/api/roles', requireAuth, requirePerm('manageUsers'), (req, res) => {
  res.json({ roles: Object.values(perms.roles()).map(roleView), fields: perms.PERMISSION_FIELDS, recorderRoles: RECORDER_ROLES.slice(0, 2) });
});
app.post('/api/roles', requireAuth, requirePerm('manageUsers'), requireAdminRole, (req, res) => {
  const b = req.body; const err = validateRole(b); if (err) return bad(res, err);
  const label = String(b.label).trim();
  if (Object.values(perms.roles()).some(r => r.label.toLowerCase() === label.toLowerCase())) return bad(res, 'Samanniminen rooli on jo olemassa.');
  const base = label.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || 'rooli';
  let key = base, i = 2; while (perms.role(key)) key = `${base}_${i++}`;
  const sort = (db.prepare('SELECT MAX(sort) m FROM roles').get().m || 0) + 10;
  const p = perms.normalizePermissions(b.permissions || {});
  db.prepare('INSERT INTO roles (key, label, description, permissions, recorder_index, foundation, builtin, active, sort) VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?)')
    .run(key, label, String(b.description || '').trim() || null, JSON.stringify(p), Number(b.recorder_index), b.foundation === false ? 0 : 1, sort);
  perms.invalidate();
  audit(req.user.id, 'role_create', 'role', key, { label, permissions: p });
  res.status(201).json({ key });
});
app.put('/api/roles/:key', requireAuth, requirePerm('manageUsers'), requireAdminRole, (req, res) => {
  const r = perms.role(req.params.key); if (!r) return bad(res, 'Roolia ei löydy.', 404);
  if (r.key === 'admin') return bad(res, 'Admin-roolin oikeuksia ei voi muuttaa.');
  const b = req.body; const err = validateRole(b); if (err) return bad(res, err);
  const label = String(b.label).trim();
  if (Object.values(perms.roles()).some(x => x.key !== r.key && x.label.toLowerCase() === label.toLowerCase())) return bad(res, 'Samanniminen rooli on jo olemassa.');
  const active = b.active === false ? 0 : 1;
  if (!active && db.prepare('SELECT COUNT(*) n FROM users WHERE role = ? AND active = 1').get(r.key).n) return bad(res, 'Roolissa on käyttäjiä. Vaihda heille ensin toinen rooli.');
  const p = perms.normalizePermissions(b.permissions || {});
  // Oman käyttäjienhallintaoikeuden poistaminen estetään
  if (r.key === req.user.role && !p.manageUsers) return bad(res, 'Et voi poistaa omalta rooliltasi käyttäjienhallintaoikeutta.');
  const recorderChanged = Number(b.recorder_index) !== r.recorderIndex;
  db.transaction(() => {
    db.prepare('UPDATE roles SET label = ?, description = ?, permissions = ?, recorder_index = ?, foundation = ?, active = ? WHERE key = ?')
      .run(label, String(b.description || '').trim() || null, JSON.stringify(p), Number(b.recorder_index), b.foundation === false ? 0 : 1, active, r.key);
    // Kirjaajan rooli seuraa käyttöoikeusroolia; jo tallennetut kirjaukset eivät muutu
    if (recorderChanged) db.prepare('UPDATE users SET recorder_role = ? WHERE role = ?').run(RECORDER_ROLES[Number(b.recorder_index)], r.key);
  })();
  perms.invalidate();
  audit(req.user.id, 'role_update', 'role', r.key, { label, permissions: p, active });
  res.json({ ok: true });
});
app.delete('/api/roles/:key', requireAuth, requirePerm('manageUsers'), requireAdminRole, (req, res) => {
  const r = perms.role(req.params.key); if (!r) return bad(res, 'Roolia ei löydy.', 404);
  if (r.builtin) return bad(res, 'Valmista roolia ei voi poistaa. Voit poistaa sen käytöstä.');
  if (db.prepare('SELECT COUNT(*) n FROM users WHERE role = ?').get(r.key).n) return bad(res, 'Roolilla on käyttäjiä (myös suljettuja). Poista rooli käytöstä tai vaihda käyttäjien rooli.');
  db.prepare('DELETE FROM roles WHERE key = ?').run(r.key);
  perms.invalidate();
  audit(req.user.id, 'role_delete', 'role', r.key, { label: r.label });
  res.json({ ok: true });
});

// Käyttäjien ja roolien Excel-vienti (vain ylläpito). Ei salasanoja eikä todennussovelluksia.
app.get('/api/users/export.xlsx', requireAuth, requirePerm('manageUsers'), async (req, res) => {
  const users = db.prepare('SELECT id, email, name, role, auth_method, active, mfa_enabled, last_login_at, created_at FROM users WHERE COALESCE(is_test, 0) = 0 ORDER BY name').all();
  const links = db.prepare('SELECT up.user_id, p.name FROM user_projects up JOIN projects p ON p.id = up.project_id ORDER BY p.sort, p.name').all();
  for (const u of users) u.project_names = links.filter(l => l.user_id === u.id).map(l => l.name);
  const roles = Object.values(perms.roles()).map(roleView);
  const wb = buildUsersWorkbook({ users, roles, fields: perms.PERMISSION_FIELDS, exportedAt: new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC' });
  audit(req.user.id, 'users_export', 'user', null, { users: users.length });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="kayttajat-ja-roolit_${today()}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
});
app.get('/api/users', requireAuth, requirePerm('manageUsers'), (req, res) => {
  const users = db.prepare('SELECT id, email, name, role, recorder_role, active, last_login_at, created_at, auth_method, mfa_enabled, entra_oid IS NOT NULL entra_linked FROM users ORDER BY name').all();
  const links = db.prepare('SELECT user_id, project_id FROM user_projects').all();
  for (const u of users) u.project_ids = links.filter(l => l.user_id === u.id).map(l => l.project_id);
  res.json({ users });
});

function validateUserBody(b, currentRole = null) {
  if (!b.name || String(b.name).trim().length < 2) return 'Anna nimi.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(b.email || ''))) return 'Anna kelvollinen sähköpostiosoite.';
  if (!perms.role(b.role) || (!perms.role(b.role).active && b.role !== currentRole)) return 'Valitse rooli.';
  if (!Array.isArray(b.project_ids)) return 'Virheelliset hankkeet.';
  if (b.auth_method != null && !['local', 'entra'].includes(b.auth_method)) return 'Valitse kirjautumistapa.';
  return null;
}
// Kirjaajan rooli johdetaan aina käyttöoikeusroolista, sitä ei valita erikseen.
function recorderRoleFor(b) {
  return recorderRoleOf(b.role);
}
function setUserProjects(userId, ids) {
  db.prepare('DELETE FROM user_projects WHERE user_id = ?').run(userId);
  const ins = db.prepare('INSERT OR IGNORE INTO user_projects (user_id, project_id) SELECT ?, id FROM projects WHERE id = ?');
  for (const pid of ids) ins.run(userId, Number(pid));
}

app.post('/api/users', requireAuth, requirePerm('manageUsers'), (req, res) => {
  const err = validateUserBody(req.body); if (err) return bad(res, err);
  if (touchesAdmin(req)) return bad(res, 'Vain pääkäyttäjä voi antaa pääkäyttäjän roolin.', 403);
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(req.body.email)) return bad(res, 'Sähköpostiosoite on jo käytössä.');
  const method = req.body.auth_method || 'local';
  // Microsoft-tunnuksella ei ole salasanaa; kirjautuminen yhdistyy sähköpostiosoitteen perusteella
  const pw = method === 'local' ? tempPassword() : null;
  const id = db.transaction(() => {
    const id = db.prepare('INSERT INTO users (email, name, password_hash, role, recorder_role, auth_method, must_change_password) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(String(req.body.email).trim(), String(req.body.name).trim(), pw ? bcrypt.hashSync(pw, 12) : '!', req.body.role, recorderRoleFor(req.body), method, pw ? 1 : 0).lastInsertRowid;
    setUserProjects(id, req.body.project_ids);
    audit(req.user.id, 'user_create', 'user', id, { role: req.body.role, method });
    return id;
  })();
  res.status(201).json({ id, temporaryPassword: pw });
});

app.put('/api/users/:id', requireAuth, requirePerm('manageUsers'), (req, res) => {
  const id = Number(req.params.id);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return bad(res, 'Käyttäjää ei löydy.', 404);
  const err = validateUserBody(req.body, u.role); if (err) return bad(res, err);
  if (touchesAdmin(req, u)) return bad(res, 'Vain pääkäyttäjä voi antaa pääkäyttäjän roolin tai muokata pääkäyttäjää.', 403);
  const other = db.prepare('SELECT id FROM users WHERE email = ? AND id <> ?').get(req.body.email, id);
  if (other) return bad(res, 'Sähköpostiosoite on jo käytössä.');
  const active = req.body.active === false ? 0 : 1;
  if (id === req.user.id && (!perms.permissionsOf(req.body.role).manageUsers || !active)) return bad(res, 'Et voi poistaa omaa käyttäjienhallintaoikeuttasi.');
  const method = req.body.auth_method || u.auth_method;
  if (id === req.user.id && method !== u.auth_method) return bad(res, 'Et voi vaihtaa omaa kirjautumistapaasi.');
  let temporaryPassword = null;
  db.transaction(() => {
    db.prepare('UPDATE users SET email = ?, name = ?, role = ?, recorder_role = ?, active = ?, auth_method = ? WHERE id = ?')
      .run(String(req.body.email).trim(), String(req.body.name).trim(), req.body.role, recorderRoleFor(req.body), active, method, id);
    if (method !== u.auth_method) {
      // Kirjautumistavan vaihto: Microsoft → salasana saa väliaikaisen salasanan; salasana → Microsoft poistaa salasanan ja MFA:n
      if (method === 'local') { temporaryPassword = tempPassword(); db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1, entra_oid = NULL WHERE id = ?').run(bcrypt.hashSync(temporaryPassword, 12), id); }
      else db.prepare("UPDATE users SET password_hash = '!', must_change_password = 0, mfa_secret = NULL, mfa_enabled = 0, mfa_last_step = NULL WHERE id = ?").run(id);
      db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?").run(id);
    }
    setUserProjects(id, req.body.project_ids);
    if (!active) db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?").run(id);
    audit(req.user.id, 'user_update', 'user', id, { role: req.body.role, active, method });
  })();
  res.json({ ok: true, temporaryPassword });
});

// Kadonnut puhelin tai uusi todennussovellus: käyttäjä ottaa MFA:n uudelleen käyttöön seuraavalla kirjautumisella
app.post('/api/users/:id/reset-mfa', requireAuth, requirePerm('manageUsers'), (req, res) => {
  const id = Number(req.params.id);
  const target = db.prepare('SELECT role FROM users WHERE id = ?').get(id);
  if (!target) return bad(res, 'Käyttäjää ei löydy.', 404);
  if (touchesAdmin(req, target)) return bad(res, 'Vain pääkäyttäjä voi muokata pääkäyttäjää.', 403);
  db.prepare('UPDATE users SET mfa_secret = NULL, mfa_enabled = 0, mfa_last_step = NULL WHERE id = ?').run(id);
  db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?").run(id);
  audit(req.user.id, 'user_reset_mfa', 'user', id);
  res.json({ ok: true });
});

app.post('/api/users/:id/reset-password', requireAuth, requirePerm('manageUsers'), (req, res) => {
  const id = Number(req.params.id);
  const target = db.prepare('SELECT auth_method, role FROM users WHERE id = ?').get(id);
  if (!target) return bad(res, 'Käyttäjää ei löydy.', 404);
  if (touchesAdmin(req, target)) return bad(res, 'Vain pääkäyttäjä voi muokata pääkäyttäjää.', 403);
  if (target.auth_method === 'entra') return bad(res, 'Microsoft-tunnuksen salasanaa hallitaan Microsoftin palveluissa.');
  const pw = tempPassword();
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(bcrypt.hashSync(pw, 12), id);
  db.prepare("DELETE FROM sessions WHERE json_extract(sess, '$.userId') = ?").run(id);
  audit(req.user.id, 'user_reset_password', 'user', id);
  res.json({ temporaryPassword: pw });
});

// ---------------------------------------------------------------------------
// Ylläpito: hankkeet
// ---------------------------------------------------------------------------
// Teemaväri: '#rrggbb' tai '#rrggbb,#rrggbb'; tyhjä = ei väriä; false = virheellinen
function normColor(v) {
  if (v == null || v === '') return null;
  const parts = String(v).toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
  if (!parts.length || parts.length > 2 || !parts.every(x => /^#[0-9a-f]{6}$/.test(x))) return false;
  return parts.join(',');
}
// Hankelista myös käyttäjien ylläpitäjälle (hankkeiden valinta käyttäjälle)
app.get('/api/projects', requireAuth, (req, res, next) => (can(req.user, 'manageProjects') || can(req.user, 'manageUsers') ? next() : bad(res, 'Ei oikeutta.', 403)), (req, res) => {
  res.json({ projects: db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM encounters e WHERE e.project_id = p.id AND e.deleted_at IS NULL) encounter_rows
                                   FROM projects p ORDER BY sort, name`).all() });
});
app.post('/api/projects', requireAuth, requirePerm('manageProjects'), (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase();
  const name = String(req.body.name || '').trim();
  if (!/^[A-Z0-9_]{2,20}$/.test(code)) return bad(res, 'Tunnus: 2–20 merkkiä, A–Z, 0–9 tai _.');
  if (name.length < 2) return bad(res, 'Anna hankkeen nimi.');
  if (db.prepare('SELECT 1 FROM projects WHERE code = ?').get(code)) return bad(res, 'Tunnus on jo käytössä.');
  const sort = (db.prepare('SELECT MAX(sort) m FROM projects').get().m || 0) + 10;
  const color = normColor(req.body.color);
  if (color === false) return bad(res, 'Virheellinen väri.');
  const id = db.prepare('INSERT INTO projects (code, name, sort, digital, color) VALUES (?, ?, ?, 0, ?)').run(code, name, sort, color).lastInsertRowid;
  audit(req.user.id, 'project_create', 'project', id, { code, name, digital: !!req.body.digital });
  res.status(201).json({ id });
});
app.put('/api/projects/:id', requireAuth, requirePerm('manageProjects'), (req, res) => {
  const id = Number(req.params.id);
  const name = String(req.body.name || '').trim();
  if (name.length < 2) return bad(res, 'Anna hankkeen nimi.');
  const color = normColor(req.body.color);
  if (color === false) return bad(res, 'Virheellinen väri.');
  const r = db.prepare('UPDATE projects SET name = ?, active = ?, color = ?, sort = COALESCE(?, sort) WHERE id = ?')
    .run(name, req.body.active === false ? 0 : 1, color, Number.isInteger(req.body.sort) ? req.body.sort : null, id);
  if (!r.changes) return bad(res, 'Hanketta ei löydy.', 404);
  audit(req.user.id, 'project_update', 'project', id, req.body);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Ylläpito: kysymykset
// ---------------------------------------------------------------------------
const Q_TYPES = ['text', 'textarea', 'number', 'choice', 'multichoice', 'rating', 'date'];
function validateQuestion(b, isNew) {
  if (String(b.label || '').trim().length < 2) return 'Anna kysymyksen teksti.';
  if (!Q_TYPES.includes(b.type)) return 'Valitse kysymystyyppi.';
  const keys = recordTypes(true).map(t => t.key);
  if (b.applies != null && (!Array.isArray(b.applies) || !b.applies.length || !b.applies.every(k => keys.includes(k)))) return 'Valitse, mihin kirjauksiin kysymys liittyy.';
  if (b.show_if != null) {
    const c = b.show_if;
    if (!c || typeof c.key !== 'string' || !Array.isArray(c.values) || !c.values.length) return 'Valitse ehdon kysymys ja vähintään yksi arvo.';
    if (c.key !== '_toteuttaja') {
      const src = db.prepare("SELECT * FROM questions WHERE key = ? AND type IN ('choice','multichoice')").get(c.key);
      if (!src || c.key === b.key) return 'Ehdon kysymystä ei löydy.';
      if (src.project_id != null && src.project_id !== (b.project_id == null ? null : Number(b.project_id))) return 'Ehdon kysymyksen on oltava yhteinen tai saman hankkeen kysymys.';
    }
  }
  if (b.min_value != null && b.min_value !== '' && !Number.isInteger(Number(b.min_value))) return 'Pienin arvo on oltava kokonaisluku.';
  if (['choice', 'multichoice'].includes(b.type)) {
    if (!Array.isArray(b.options) || b.options.filter(o => String(o).trim()).length < 2) return 'Anna vähintään kaksi vastausvaihtoehtoa.';
  }
  if (isNew && !/^[a-z0-9_]{2,40}$/.test(String(b.key || ''))) return 'Tunniste: 2–40 merkkiä, a–z, 0–9 tai _.';
  if (b.project_id != null && !db.prepare('SELECT 1 FROM projects WHERE id = ?').get(Number(b.project_id))) return 'Hanketta ei löydy.';
  if (!['show', 'hide'].includes(b.digital_mode || 'show')) return 'Virheellinen sijaintiasetus.';
  return null;
}
const digitalCols = (b) => [b.digital_mode === 'hide' ? 'hide' : 'show', null];
// Näkyvyys: applies (kirjaustyypit) ja show_if (ehto). Vanha applies_to-muoto käännetään (yhteensopivuus).
function visibilityCols(b) {
  let applies = b.applies;
  if (applies === undefined && b.applies_to) applies = b.applies_to === 'kaikki' ? null : [b.applies_to];
  const minv = b.type === 'number' && b.min_value != null && b.min_value !== '' ? Number(b.min_value) : null;
  return [applies && applies.length ? JSON.stringify([...new Set(applies)]) : null, b.show_if ? JSON.stringify({ key: b.show_if.key, values: b.show_if.values.map(String) }) : null, minv];
}
function normalizeOptions(b) {
  if (['choice', 'multichoice'].includes(b.type)) return JSON.stringify([...new Set(b.options.map(o => String(o).trim()).filter(Boolean))]);
  if (b.type === 'rating') return JSON.stringify([1, 2, 3, 4, 5]);
  return null;
}

app.get('/api/questions', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const qs = db.prepare(`SELECT q.*, (SELECT COUNT(*) FROM encounter_answers a WHERE a.question_id = q.id) answer_count
                         FROM questions q ORDER BY q.project_id IS NOT NULL, q.project_id, q.sort, q.id`).all()
    .map(q => ({ ...parseQ(q), answer_count: q.answer_count }));
  res.json({ questions: qs });
});
app.post('/api/questions', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const b = req.body; const err = validateQuestion(b, true); if (err) return bad(res, err);
  if (db.prepare('SELECT 1 FROM questions WHERE key = ?').get(b.key)) return bad(res, 'Tunniste on jo käytössä.');
  const pid = b.project_id == null ? null : Number(b.project_id);
  const sort = (db.prepare('SELECT MAX(sort) m FROM questions WHERE project_id IS ?').get(pid).m || 0) + 10;
  const id = db.prepare(`INSERT INTO questions (key, project_id, label, help, type, options, required, applies_to, free_text_warning, sort, digital_mode, digital_value, suggest, applies, show_if, min_value)
                         VALUES (?,?,?,?,?,?,?,'kaikki',?,?,?,?,?,?,?,?)`)
    .run(b.key, pid, b.label.trim(), (b.help || '').trim() || null, b.type, normalizeOptions(b), b.required ? 1 : 0,
         ['text', 'textarea'].includes(b.type) ? 1 : 0, sort, ...digitalCols(b), b.type === 'text' && b.suggest ? 1 : 0, ...visibilityCols(b)).lastInsertRowid;
  audit(req.user.id, 'question_create', 'question', id, { key: b.key });
  res.status(201).json({ id });
});
app.put('/api/questions/:id', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const id = Number(req.params.id);
  const q = db.prepare('SELECT * FROM questions WHERE id = ?').get(id);
  if (!q) return bad(res, 'Kysymystä ei löydy.', 404);
  const pq = parseQ(q);
  const b = { digital_mode: q.digital_mode, digital_value: q.digital_value, suggest: !!q.suggest, applies: pq.applies, show_if: pq.show_if, min_value: q.min_value,
    ...req.body, project_id: q.project_id, key: q.key };     // hanke ja tunniste ovat pysyviä
  if (req.body.applies === undefined && req.body.applies_to) b.applies = req.body.applies_to === 'kaikki' ? null : [req.body.applies_to];
  const err = validateQuestion(b, false); if (err) return bad(res, err);
  const answered = db.prepare('SELECT COUNT(*) n FROM encounter_answers WHERE question_id = ?').get(id).n;
  if (answered && b.type !== q.type) return bad(res, 'Kysymystyyppiä ei voi muuttaa, kun kysymykseen on jo vastattu. Lisää uusi kysymys ja poista vanha käytöstä.');
  db.prepare(`UPDATE questions SET label=?, help=?, type=?, options=?, required=?, active=?, digital_mode=?, digital_value=?, suggest=?, applies=?, show_if=?, min_value=?, sort=COALESCE(?, sort), updated_at=datetime('now') WHERE id=?`)
    .run(b.label.trim(), (b.help || '').trim() || null, b.type, normalizeOptions(b), b.required ? 1 : 0,
         b.active === false ? 0 : 1, ...digitalCols(b), b.type === 'text' && b.suggest ? 1 : 0, ...visibilityCols(b), Number.isInteger(b.sort) ? b.sort : null, id);
  audit(req.user.id, 'question_update', 'question', id, { label: b.label, active: b.active });
  res.json({ ok: true });
});
// Tilastojen suodattimet: ylläpito valitsee yhteiset valintakysymykset, joilla tilastoja voi rajata
app.put('/api/dash-filters', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const keys = Array.isArray(req.body.keys) ? req.body.keys.map(String) : null;
  if (!keys) return bad(res, 'Virheellinen valinta.');
  const eligible = db.prepare("SELECT key FROM questions WHERE project_id IS NULL AND type IN ('choice', 'multichoice', 'rating')").all().map(r => r.key);
  if (keys.some(k => !eligible.includes(k))) return bad(res, 'Suodattimeksi voi valita vain yhteisen valintakysymyksen.');
  db.transaction(() => {
    db.prepare('UPDATE questions SET dash_filter = 0 WHERE dash_filter = 1').run();
    for (const k of keys) db.prepare('UPDATE questions SET dash_filter = 1 WHERE key = ? AND project_id IS NULL').run(k);
  })();
  audit(req.user.id, 'dash_filters_update', 'question', null, { keys });
  res.json({ ok: true, keys });
});
// Kirjaustyypit (Hallinta → Kirjaustyypit). Tyyppejä ei poisteta, ne otetaan pois käytöstä.
// Muut toteuttajat (Hallinta → Toteuttajat)
function validatePerformerType(b) {
  const label = String(b.label || '').trim();
  if (label.length < 2 || label.length > 60) return 'Anna nimi (2–60 merkkiä).';
  if (![0, 1, 2].includes(Number(b.recorder_index))) return 'Valitse kirjauksiin tallentuva rooli.';
  return null;
}
app.get('/api/performer-types', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const counts = Object.fromEntries(db.prepare("SELECT performer_type k, COUNT(*) n FROM encounters WHERE deleted_at IS NULL AND performer_type <> 'kayttaja' GROUP BY performer_type").all().map(r => [r.k, r.n]));
  res.json({ types: performerTypes(true).map(t => ({ ...t, active: !!t.active, encounter_rows: counts[t.key] || 0 })), recorderRoles: RECORDER_ROLES });
});
app.post('/api/performer-types', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const b = req.body; const err = validatePerformerType(b); if (err) return bad(res, err);
  const label = String(b.label).trim();
  if (performerTypes(true).some(t => t.label.toLowerCase() === label.toLowerCase())) return bad(res, 'Samanniminen toteuttaja on jo olemassa.');
  const base = label.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || 'toteuttaja';
  let key = /^\d+$/.test(base) || ['kayttaja', 'self'].includes(base) ? 't_' + base : base, i = 2;
  while (performerType(key)) key = `${base}_${i++}`;
  const sort = (db.prepare('SELECT MAX(sort) m FROM performer_types').get().m || 0) + 10;
  db.prepare('INSERT INTO performer_types (key, label, recorder_index, sort) VALUES (?, ?, ?, ?)').run(key, label, Number(b.recorder_index), sort);
  audit(req.user.id, 'performer_type_create', 'performer_type', key, { label });
  res.status(201).json({ key });
});
app.put('/api/performer-types/:key', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const t = performerType(req.params.key); if (!t) return bad(res, 'Toteuttajaa ei löydy.', 404);
  const b = req.body; const err = validatePerformerType(b); if (err) return bad(res, err);
  const label = String(b.label).trim();
  if (performerTypes(true).some(x => x.key !== t.key && x.label.toLowerCase() === label.toLowerCase())) return bad(res, 'Samanniminen toteuttaja on jo olemassa.');
  const active = b.active === false ? 0 : 1;
  // Kirjauksiin tallentunut rooli ei muutu jälkikäteen; uusi rooli koskee uusia kirjauksia
  db.prepare('UPDATE performer_types SET label = ?, recorder_index = ?, active = ? WHERE key = ?').run(label, Number(b.recorder_index), active, t.key);
  audit(req.user.id, 'performer_type_update', 'performer_type', t.key, { label, active });
  res.json({ ok: true });
});

app.get('/api/record-types', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const counts = Object.fromEntries(db.prepare('SELECT encounter_type k, COUNT(*) n FROM encounters WHERE deleted_at IS NULL GROUP BY encounter_type').all().map(r => [r.k, r.n]));
  res.json({ types: recordTypes(true).map(t => ({ ...t, active: !!t.active, encounter_rows: counts[t.key] || 0 })), kinds: RECORD_KINDS });
});
function validateType(b) {
  if (String(b.label || '').trim().length < 2) return 'Anna tyypin nimi.';
  if (!RECORD_KINDS[b.kind]) return 'Valitse toimintatapa.';
  return null;
}
app.post('/api/record-types', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const b = req.body; const err = validateType(b); if (err) return bad(res, err);
  const base = String(b.label).toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30) || 'tyyppi';
  let key = base, i = 2; while (recordType(key)) key = `${base}_${i++}`;
  const sort = (db.prepare('SELECT MAX(sort) m FROM record_types').get().m || 0) + 10;
  db.prepare('INSERT INTO record_types (key, label, description, kind, count_label, sort) VALUES (?, ?, ?, ?, ?, ?)')
    .run(key, String(b.label).trim(), String(b.description || '').trim() || null, b.kind, String(b.count_label || '').trim() || null, sort);
  audit(req.user.id, 'record_type_create', 'record_type', key, { label: b.label, kind: b.kind });
  res.status(201).json({ key });
});
app.put('/api/record-types/:key', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const t = recordType(req.params.key); if (!t) return bad(res, 'Tyyppiä ei löydy.', 404);
  const b = { ...req.body, kind: t.kind };   // toimintatapaa ei vaihdeta, koska se muuttaisi vanhojen kirjausten tilastointia
  const err = validateType(b); if (err) return bad(res, err);
  const active = b.active === false ? 0 : 1;
  if (!active && db.prepare('SELECT COUNT(*) n FROM record_types WHERE active = 1 AND key <> ?').get(t.key).n === 0) return bad(res, 'Vähintään yhden tyypin on oltava käytössä.');
  db.prepare('UPDATE record_types SET label = ?, description = ?, count_label = ?, active = ?, sort = COALESCE(?, sort) WHERE key = ?')
    .run(String(b.label).trim(), String(b.description || '').trim() || null, String(b.count_label || '').trim() || null, active, Number.isInteger(b.sort) ? b.sort : null, t.key);
  audit(req.user.id, 'record_type_update', 'record_type', t.key, { label: b.label, active });
  res.json({ ok: true });
});

app.post('/api/questions/reorder', requireAuth, requirePerm('manageQuestions'), (req, res) => {
  const ids = Array.isArray(req.body.ids) ? req.body.ids.map(Number) : [];
  const upd = db.prepare('UPDATE questions SET sort = ? WHERE id = ?');
  db.transaction(() => ids.forEach((id, i) => upd.run((i + 1) * 10, id)))();
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Ylläpito: testidata (vain admin)
// ---------------------------------------------------------------------------
app.get('/api/admin/demo-data', requireAuth, requirePerm('manageUsers'), (req, res) => res.json(demo.demoCount()));
app.post('/api/admin/demo-data', requireAuth, requirePerm('manageUsers'), (req, res) => {
  const count = Math.min(Math.max(parseInt(req.body.count, 10) || 40, 1), 500);
  try {
    const projectId = req.body.project_id ? Number(req.body.project_id) : null;
    if (projectId && !db.prepare('SELECT 1 FROM projects WHERE id = ? AND active = 1').get(projectId)) return bad(res, 'Valitse käytössä oleva hanke.');
    const created = demo.createDemoData({ count, userId: req.user.id, validate: validateEncounter, user: req.user, projectIds: req.projectIds, projectId });
    audit(req.user.id, 'demo_create', 'encounter', null, { created, project_id: projectId });
    res.status(201).json({ created, ...demo.demoCount() });
  } catch (e) { bad(res, e.message); }
});
app.delete('/api/admin/demo-data', requireAuth, requirePerm('manageUsers'), (req, res) => {
  const deleted = demo.deleteDemoData();
  audit(req.user.id, 'demo_delete', 'encounter', null, { deleted });
  res.json({ deleted });
});

app.get('/api/audit', requireAuth, requirePerm('manageUsers'), (req, res) => {
  res.json({ rows: db.prepare(`SELECT a.*, u.name user_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 200`).all() });
});

// ---------------------------------------------------------------------------
// Staattinen käyttöliittymä
// ---------------------------------------------------------------------------
// Välimuisti: index.html haetaan aina uudelleen ja se viittaa tiedostoihin
// versiotunnisteella (?v=…), joka vaihtuu jokaisessa julkaisussa. Näin selain ei
// koskaan näytä vanhaa käyttöliittymää uuden julkaisun jälkeen.
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const BUILD_ID = (process.env.RENDER_GIT_COMMIT || '').slice(0, 12) || Date.now().toString(36);
const INDEX_HTML = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8')
  .replace('href="/app.css"', `href="/app.css?v=${BUILD_ID}"`)
  .replace('src="/app.js"', `src="/app.js?v=${BUILD_ID}"`);
const sendIndex = (req, res) => { res.set('Cache-Control', 'no-cache, no-store, must-revalidate'); res.type('html').send(INDEX_HTML); };
app.get(['/', '/index.html'], sendIndex);
app.use(express.static(PUBLIC_DIR, { index: false, setHeaders: (res, filePath) => {
  // Versioidut tiedostot: selain tarkistaa muutokset aina (ETag), joten päivitys näkyy heti.
  res.setHeader('Cache-Control', 'no-cache');
} }));
app.get('/version', (req, res) => res.json({ build: BUILD_ID }));  // Node-versio näkyy vain ylläpidolle (Virheloki)
app.get(/^\/(?!api\/).*/, sendIndex);
app.use('/api', (req, res) => bad(res, 'Ei löydy.', 404));
app.use((err, req, res, next) => {
  console.error(err);
  // Liian suuri tai rikkinäinen pyyntö (express.json) on asiakkaan virhe
  const st = err.status && err.status < 500 ? err.status : 500;
  req._errorLogged = true;
  const code = errorlog.log({ source: 'server', kind: st >= 500 ? 'server_error' : 'rejected', status: st, message: err.message, detail: err.stack, ...requestContext(req) });
  res.status(st).json({ error: st >= 500 ? `Palvelinvirhe. Ilmoita virhekoodi ${code}, jos ongelma toistuu.` : 'Pyyntöä ei voitu käsitellä.', code });
});

if (require.main === module) {
  const created = ensureAdmin();
  if (created) {
    console.log('\n=== Ensimmäinen admin-käyttäjä luotu ===');
    console.log(`Sähköposti: ${created.email}`);
    // Tuotannossa salasanaa ei kirjoiteta lokiin (lokit päätyvät Log Analyticsiin): käytä ADMIN_PASSWORD-asetusta
    // tai salasanan palautusta. Kehityksessä satunnainen salasana näytetään, jotta pääsee kirjautumaan.
    if (process.env.ADMIN_PASSWORD) console.log('Salasana:   ADMIN_PASSWORD-asetuksen mukainen (vaihdettava ensimmäisellä kirjautumisella)\n');
    else if (IS_PROD) console.log('Salasana:   satunnainen, ei näytetä. Aseta salasana palautuslinkillä (Unohtuiko salasana?) tai ADMIN_PASSWORD-asetuksella.\n');
    else console.log(`Salasana:   ${created.password}   (vaihdettava ensimmäisellä kirjautumisella)\n`);
  }
  if (!process.env.SESSION_SECRET) console.warn('VAROITUS: SESSION_SECRET puuttuu – istunnot katkeavat uudelleenkäynnistyksessä.');
  if (!clients.ENABLED) console.warn('VAROITUS: PSEUDONYM_KEY puuttuu (väh. 16 merkkiä) – asiakastunnisteet ja palveluohjausten seuranta eivät ole käytössä.');
  else if (!process.env.PSEUDONYM_KEY) console.warn('HUOM: käytetään kehitysavainta asiakastunnisteille. Aseta PSEUDONYM_KEY tuotannossa.');
  const migrated = clients.migratePlaintextPseudonyms();
  if (migrated) console.log(`Selväkieliset nimimerkit muutettu tiivisteiksi: ${migrated} kirjausta.`);
  clients.applyRetention(); errorlog.purge();
  setInterval(() => { try { clients.applyRetention(); errorlog.purge(); } catch (e) { console.error(e); } }, 24 * 3600e3).unref();
  app.listen(PORT, () => console.log(`Kohtaamisten raportointi käynnissä: http://localhost:${PORT}`));
}

module.exports = app;
module.exports.validateEncounter = validateEncounter;
