/* Kohtaamisten raportointi – käyttöliittymä (ei build-vaihetta, ei ulkoisia kirjastoja) */
'use strict';

// ---------------------------------------------------------------------------
// Apurit
// ---------------------------------------------------------------------------
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'required') el[k] = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}
const $app = document.getElementById('app');
const fmtDate = (s) => { if (!s) return ''; const [y, m, d] = s.slice(0, 10).split('-'); return `${+d}.${+m}.${y}`; };
// CSV-vienti: kaavaksi tulkittavat alkumerkit (= + - @ tab CR) neutraloidaan heittomerkillä, jottei Excel suorita
// lokiin kirjautumatta lähetettyä tekstiä kaavana (CSV injection, OWASP).
const csvSafe = (v) => { const t = String(v ?? ''); return /^[=+\-@\t\r]/.test(t) ? "'" + t : t; };
const fmtDateTime = (s) => { if (!s) return ''; const d = new Date(s.replace(' ', 'T') + 'Z');
  return d.toLocaleString('fi-FI', { day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' }); };
const fmtNum = (n) => Number(n || 0).toLocaleString('fi-FI');
// Kirjaustyypit tulevat palvelimelta (Hallinta → Kirjaustyypit)
const recordTypes = () => (state.me && state.me.recordTypes) || [];
const recordType = (key) => recordTypes().find(t => t.key === key) || null;
const typeLabel = (t) => (recordType(t) || {}).label || t;
const typeKind = (t) => (recordType(t) || {}).kind || t;
const countLabel = (rt) => (rt && rt.count_label) || (rt && rt.kind === 'tavoittaminen' ? 'Tavoitettujen määrä' : 'Kohtaamisten määrä');
const DIGITAL_LOCATION = 'Digialustalla';
// Muut toteuttajat kuin käyttäjät (Hallinta → Toteuttajat, esim. vapaaehtoinen, vertainen)
const performerTypes = () => (state.me && state.me.performerTypes) || [];
const performerTypeOf = (key) => performerTypes().find(t => t.key === key) || null;
const performerLabel = (key) => (performerTypeOf(key) || { label: key }).label;
const isExternalPerformer = (row) => row.performer_type && row.performer_type !== 'kayttaja';
const QTYPES = { text: 'Lyhyt teksti', textarea: 'Pitkä teksti', number: 'Luku', choice: 'Valinta (yksi)', multichoice: 'Valinta (useita)', rating: 'Arvio 1–5', date: 'Päivämäärä' };

let toastTimer;
function toast(msg, isErr) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.className = 'toast show' + (isErr ? ' err' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.className = 'toast'; }, 3500);
}

function newRequestId() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
  const x = [...b].map(v => v.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch('/api' + path, {
      method: opts.method || 'GET',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'kohtaamiset', 'X-View': location.hash.split('?')[0] || '#/' },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin',
    });
  } catch (fx) {
    queueError({ kind: 'network', method: opts.method || 'GET', path: '/api' + path.split('?')[0], message: String(fx && fx.message || 'verkkovirhe') });
    // Verkkovirhe (Safari: "Load failed", Chrome: "Failed to fetch"): yhteys katkesi tai palvelin käynnistyy uudelleen
    const err = new Error('Yhteys palvelimeen katkesi. Tarkista verkkoyhteys ja yritä hetken kuluttua uudelleen. Täyttämäsi tiedot ovat tallessa lomakkeella.');
    err.network = true; throw err;
  }
  // Palvelin käynnistymässä (esim. julkaisun aikana)
  if ([502, 503, 504].includes(res.status)) { const err = new Error('Palvelu käynnistyy uudelleen. Yritä hetken kuluttua uudelleen. Täyttämäsi tiedot ovat tallessa lomakkeella.'); err.network = true; throw err; }
  let data = null;
  try { data = await res.json(); } catch { /* ei JSONia */ }
  if (res.ok && pendingErrors.length) flushErrors();
  if (res.status === 401 && !path.startsWith('/login')) {
    state.me = null; go('#/kirjaudu');
    const err = new Error((data && data.error) || 'Kirjaudu sisään.'); err.auth = true; throw err;   // istunto vanhentunut: ei virhe
  }
  if (!res.ok) { const err = new Error((data && data.error) || 'Toiminto epäonnistui.'); err.fromApi = true; err.code = data && data.code; throw err; }
  return data;
}

// ---------------------------------------------------------------------------
// Virheiden ilmoittaminen virhelokiin (Hallinta → Virheloki). Lomakkeen sisältöä ei lähetetä.
// ---------------------------------------------------------------------------
const pendingErrors = []; let reportedErrors = 0;
function queueError(e) {
  if (reportedErrors >= 25) return;           // ei tulvaa samalta sivulataukselta
  reportedErrors++;
  pendingErrors.push({ ...e, view: location.hash.split('?')[0] || '#/' });
  if (e.kind !== 'network') flushErrors();     // yhteyskatkot lähetetään, kun yhteys taas toimii
}
let flushing = false;
async function flushErrors() {
  if (flushing || !pendingErrors.length) return;
  flushing = true;
  const items = pendingErrors.splice(0, 10);
  try {
    const r = await fetch('/api/client-errors', { method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'kohtaamiset' }, body: JSON.stringify({ items }) });
    if (!r.ok && r.status !== 429) pendingErrors.unshift(...items);
  } catch { pendingErrors.unshift(...items); }
  finally { flushing = false; }
}
function reportJsError(err, where) {
  if (!err || err.fromApi || err.network || err.auth) return;  // palvelimen virheet on jo kirjattu palvelimella; vanhentunut istunto ei ole virhe
  // Selaimen lisäosien tai muiden sivustojen skriptien virheet näkyvät vain tekstinä "Script error." ilman tietoja
  if (/^Script error\.?$/.test(err.message || '') && (!err.stack || /^:0:0$|^undefined:/.test(err.stack))) return;
  queueError({ kind: 'js_error', message: `${where ? where + ': ' : ''}${err.message || String(err)}`, detail: err.stack ? String(err.stack).slice(0, 2000) : null });
}
window.addEventListener('error', (e) => reportJsError(e.error || { message: e.message, stack: `${e.filename}:${e.lineno}:${e.colno}` }));
window.addEventListener('unhandledrejection', (e) => reportJsError(e.reason));
window.addEventListener('online', () => flushErrors());

// Sama tunnistetietotarkistus kuin palvelimella (varoitus jo kirjoittaessa).
const SENSITIVE = [
  { re: /\b\d{6}[-+A-FU-Y]\d{3}[0-9A-FHJ-NPR-Y]\b/i, what: 'henkilötunnukselta' },
  { re: /[^\s@]+@[^\s@]+\.[a-z]{2,}/i, what: 'sähköpostiosoitteelta' },
  { re: /(\+358|\b0)\s?\d{1,3}[\s-]?\d{3}[\s-]?\d{3,4}\b/, what: 'puhelinnumerolta' },
];
const sensitiveHit = (t) => { for (const p of SENSITIVE) if (p.re.test(t)) return p.what; return null; };

// ---------------------------------------------------------------------------
// Tila ja reititys
// ---------------------------------------------------------------------------
const state = { me: null, form: null, meAt: 0, formAt: 0 };
// Oikeudet, hankkeet ja lomakkeen tiedot (esim. toteuttajalista) päivitetään siirryttäessä näkymästä toiseen,
// jos ne on haettu yli minuutti sitten. Näin roolien ja käyttäjien muutokset näkyvät ilman uudelleenkirjautumista.
const FRESH_MS = 60 * 1000;
const go = (hash) => { if (location.hash === hash) route(); else location.hash = hash; };

async function loadMe() {
  try { state.me = await api('/me'); state.meAt = Date.now(); } catch { state.me = null; }
  return state.me;
}

const ROUTES = [
  { re: /^#\/kirjaudu$/, view: viewLogin, public: true },
  { re: /^#\/salasana$/, view: viewPassword },
  { re: /^#\/kirjaa$/, view: viewRecord, perm: (p) => p.record },
  { re: /^#\/kirjaukset$/, view: viewList, perm: (p) => p.viewScope !== 'none' },
  { re: /^#\/kirjaukset\/([\w-]+)$/, view: viewDetail, perm: (p) => p.viewScope !== 'none' },
  { re: /^#\/kirjaukset\/([\w-]+)\/muokkaa$/, view: viewEdit, perm: (p) => p.editScope !== 'none' },
  { re: /^#\/vienti$/, view: viewExport, perm: (p) => p.exportScope !== 'none' },
  { re: /^#\/tyontekijat$/, view: viewStaff, perm: (p) => p.staffScope !== 'none' },
  { re: /^#\/asiakaspolut$/, view: viewPaths, perm: (p) => p.pathScope !== 'none' },
  { re: /^#\/toistuvat$/, view: viewRecurring, perm: (p) => p.dashScope !== 'none' },
  { re: /^#\/tilastot\/hanke$/, view: () => viewDashboard('project'), perm: (p) => p.dashScope !== 'none' && state.me.projects.length > 0 },
  { re: /^#\/tilastot$/, view: viewDashboard, perm: (p) => p.dashScope !== 'none' },
  { re: /^#\/hallinta\/ohjauspalvelut$/, view: viewServices, perm: (p) => p.manageQuestions },
  { re: /^#\/tyontekijat\/(\d+)$/, view: viewStaffDetail, perm: (p) => p.staffScope !== 'none' },
  { re: /^#\/hallinta\/kayttajat$/, view: viewUsers, perm: (p) => p.manageUsers },
  { re: /^#\/hallinta\/roolit$/, view: viewRoles, perm: (p) => p.manageUsers },
  { re: /^#\/hallinta\/hankkeet$/, view: viewProjects, perm: (p) => p.manageProjects },
  { re: /^#\/hallinta\/kysymykset$/, view: viewQuestions, perm: (p) => p.manageQuestions },
  { re: /^#\/hallinta\/suodattimet$/, view: viewDashFilters, perm: (p) => p.manageQuestions },
  { re: /^#\/hallinta\/kirjaustyypit$/, view: viewRecordTypes, perm: (p) => p.manageQuestions },
  { re: /^#\/hallinta\/toteuttajat$/, view: viewPerformerTypes, perm: (p) => p.manageQuestions },
  { re: /^#\/hallinta\/loki$/, view: viewAudit, perm: (p) => p.manageUsers },
  { re: /^#\/hallinta\/virheloki$/, view: viewErrors, perm: (p) => p.manageUsers },
  { re: /^#\/ilmoita$/, view: viewFeedback },
  { re: /^#\/sovellus$/, view: viewInstall },
  { re: /^#\/hallinta\/testidata$/, view: viewDemo, perm: (p) => p.manageUsers },
  { re: /^#\/hallinta\/toiminnot$/, view: viewFeatures, perm: (p) => p.manageUsers },
  { re: /^#\/hallinta\/siirto$/, view: viewConfigTransfer, perm: (p) => p.manageQuestions && p.manageProjects },
];

async function route() {
  // Microsoft-kirjautumisen virhe palaa muodossa #/kirjaudu?virhe=...
  if (location.hash.startsWith('#/kirjaudu?')) {
    state.loginError = new URLSearchParams(location.hash.split('?')[1]).get('virhe');
    history.replaceState(null, '', '#/kirjaudu');
  }
  const hash = location.hash || (state.me ? homeHash(state.me.permissions) : '#/kirjaa');
  if (hash !== '#/kirjaudu' && (!state.me || Date.now() - state.meAt > FRESH_MS)) await loadMe();
  if (!state.me && hash !== '#/kirjaudu') return go('#/kirjaudu');
  if (state.me && state.me.user.mustChangePassword && hash !== '#/salasana') return go('#/salasana');
  const r = ROUTES.find(x => x.re.test(hash));
  const home = state.me ? homeHash(state.me.permissions) : '#/kirjaudu';
  if (!r) return go(home);
  if (r.perm && state.me && !r.perm(state.me.permissions)) {
    if (hash !== home) return go(home);
    renderNav(hash); return $app.replaceChildren(h('div', { class: 'card empty' }, 'Roolillasi ei ole vielä oikeuksia mihinkään näkymään. Ota yhteyttä pääkäyttäjään.'));
  }
  renderNav(hash);
  $app.classList.toggle('container', hash !== '#/kirjaudu');
  $app.replaceChildren(h('div', { class: 'loading' }, 'Ladataan…'));
  try { await r.view(...hash.match(r.re).slice(1)); }
  catch (e) { reportJsError(e, 'näkymä'); if (!e.auth) $app.replaceChildren(h('div', { class: 'notice err' }, e.message)); }
  $app.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);

// Kuvakkeet (yksinkertaiset viivakuvakkeet, currentColor)
const ICONS = {
  plus: 'M12 5v14M5 12h14',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  list: 'M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01',
  users: 'M16 20v-1.5a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4V20M9 10.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM22 20v-1.5a4 4 0 0 0-3-3.87M16 3.63a3.5 3.5 0 0 1 0 6.75',
  repeat: 'M17 2l4 4-4 4M3 11V9a3 3 0 0 1 3-3h15M7 22l-4-4 4-4M21 13v2a3 3 0 0 1-3 3H3',
  route: 'M6 19a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM18 9a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM6 15V9a4 4 0 0 1 4-4h6M18 9v6a4 4 0 0 1-4 4H8',
  download: 'M12 3v12M7 10l5 5 5-5M4 21h16',
  settings: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4',
  logout: 'M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l-5-5 5-5M5 12h11',
  menu: 'M4 7h16M4 12h16M4 17h16',
  close: 'M6 6l12 12M18 6L6 18',
  flag: 'M5 21V4M5 4h11l-2 4 2 4H5',
  phone: 'M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zM11 18h2',
};
function icon(name, size = 20) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', size); svg.setAttribute('height', size);
  svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', 'icon');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]); svg.append(path); return svg;
}

function renderNav(hash) {
  const bar = document.getElementById('topbar');
  const nav = document.getElementById('nav');
  if (!state.me || hash === '#/kirjaudu') { bar.hidden = true; document.body.classList.remove('has-nav'); renderTabbar(null); return; }
  bar.hidden = false; document.body.classList.add('has-nav');
  const p = state.me.permissions;
  const isActive = (href, prefix) => hash === href || (prefix && [].concat(prefix).some(x => hash.startsWith(x)));
  const link = (href, text, ic, prefix) => h('a', { href, class: 'nav-link' + (isActive(href, prefix) ? ' active' : ''), 'aria-current': isActive(href, prefix) ? 'page' : null },
    icon(ic), h('span', null, text));
  const group = (title, items) => { const it = items.filter(Boolean); return it.length ? h('div', { class: 'nav-group' }, h('span', { class: 'nav-heading' }, title), it) : null; };
  const u = state.me.user;
  const initials = u.name.split(/\s+/).map(x => x[0]).slice(0, 2).join('').toUpperCase();
  nav.replaceChildren(...[
    p.record ? h('a', { href: '#/kirjaa', class: 'nav-cta' + (hash === '#/kirjaa' ? ' active' : '') }, icon('plus'), h('span', null, 'Uusi kirjaus')) : null,
    group('Kirjaukset', [
      p.viewScope !== 'none' ? link('#/kirjaukset', p.viewScope === 'own' ? 'Omat kirjaukset' : 'Kirjaukset', 'list', '#/kirjaukset') : null,
    ]),
    group('Seuranta', [
      p.dashScope !== 'none' ? link('#/tilastot', 'Tilastot', 'chart', ['#/tilastot', '#/toistuvat']) : null,
      p.staffScope !== 'none' ? link('#/tyontekijat', 'Työntekijät', 'users', '#/tyontekijat') : null,
      p.pathScope !== 'none' ? link('#/asiakaspolut', 'Asiakaspolut', 'route') : null,
      p.exportScope !== 'none' ? link('#/vienti', 'Excel-vienti', 'download') : null,
    ]),
    group('Ylläpito', [adminHome(p) ? (hash.startsWith('#/hallinta')
      // Hallinnassa: alilinkit ryhmittäin Hallinta-kohdan alla
      ? h('div', { class: 'nav-admin' }, h('a', { href: adminHome(p), class: 'nav-link open' }, icon('settings'), h('span', null, 'Hallinta')),
        h('div', { class: 'nav-sub' }, adminSections(p).map(sec => h('div', { class: 'nav-subgroup' }, h('span', { class: 'nav-subheading' }, sec.title),
          sec.items.map(([href, text]) => h('a', { href, class: 'nav-sublink' + (hash === href ? ' active' : ''), 'aria-current': hash === href ? 'page' : null }, text))))))
      : link(adminHome(p), 'Hallinta', 'settings', '#/hallinta')) : null]),
    h('div', { class: 'nav-user' },
      h(u.authMethod === 'entra' ? 'div' : 'a', u.authMethod === 'entra' ? { class: 'who', title: 'Kirjautunut Microsoft-tunnuksella' } : { href: '#/salasana', class: 'who' + (hash === '#/salasana' ? ' active' : ''), title: 'Vaihda salasana' },
        h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials), h('span', { class: 'who-text' }, h('strong', null, u.name), h('small', null, u.roleLabel))),
      themeSwitch(),
      !isStandalone() ? h('a', { href: '#/sovellus', class: 'nav-logout nav-install' + (hash === '#/sovellus' ? ' active' : '') }, icon('phone'), h('span', null, 'Asenna puhelimeen')) : null,
      h('a', { href: '#/ilmoita', class: 'nav-logout' + (hash === '#/ilmoita' ? ' active' : '') }, icon('flag'), h('span', null, 'Ilmoita ongelmasta')),
      h('button', { type: 'button', class: 'nav-logout', onclick: logout }, icon('logout'), h('span', null, 'Kirjaudu ulos'))),
  ].filter(Boolean));
  renderTabbar(hash);
  setNavOpen(false);
}

// Valikon avaus ja sulku (yläpalkin painike ja alavalikon "Lisää" näyttävät molemmat X:n, kun valikko on auki)
function setNavOpen(open) {
  const nav = document.getElementById('nav');
  nav.classList.toggle('open', open);
  document.body.classList.toggle('nav-open', open);
  if (open) { document.getElementById('topbar').classList.remove('topbar-hidden'); window.scrollTo({ top: 0, behavior: 'smooth' }); }
  const t = document.getElementById('menuToggle');
  t.setAttribute('aria-expanded', String(open));
  t.replaceChildren(icon(open ? 'close' : 'menu', 22), h('span', { class: 'sr-only' }, open ? 'Sulje valikko' : 'Valikko'));
  const more = document.getElementById('tabMore');
  if (more) { more.setAttribute('aria-expanded', String(open)); more.replaceChildren(icon(open ? 'close' : 'menu', 22), h('span', null, open ? 'Sulje' : 'Lisää')); }
}

// Teemavalinta (Automaattinen / Vaalea / Tumma); itse teeman asettaa theme.js
function themeSwitch() {
  if (!window.krTheme) return null;
  const opts = [['auto', 'Auto'], ['light', 'Vaalea'], ['dark', 'Tumma']];
  const wrap = h('div', { class: 'theme-switch', role: 'group', 'aria-label': 'Ulkoasu' });
  const draw = () => wrap.replaceChildren(...opts.map(([v, label]) => h('button', { type: 'button', 'aria-pressed': String(window.krTheme.get() === v),
    title: v === 'auto' ? 'Seuraa laitteen asetusta' : null, onclick: () => { window.krTheme.set(v); draw(); } }, label)));
  draw();
  return wrap;
}

// ---------------------------------------------------------------------------
// Mobiilin alavalikko: keskellä "+" (uusi kirjaus), sivuilla tärkeimmät näkymät ja "Lisää" (koko valikko).
// Lomakkeella alavalikko pysyy näkyvissä, ja Tallenna/Peruuta-palkki asettuu sen yläpuolelle.
// ---------------------------------------------------------------------------
const FORM_ROUTE = /^#\/(kirjaa|kirjaukset\/[\w-]+\/muokkaa)$/;
function renderTabbar(hash) {
  const bar = document.getElementById('tabbar');
  const on = !!(state.me && hash && hash !== '#/kirjaudu' && hash !== '#/salasana' && !state.me.user.mustChangePassword);
  const onForm = on && FORM_ROUTE.test(hash);
  document.body.classList.toggle('has-tabbar', on);
  document.body.classList.toggle('tabbar-form', onForm);
  bar.hidden = !on;
  if (!on) return;
  const p = state.me.permissions;
  const item = (href, label, ic, prefix, also = []) => {
    const active = hash === href || (prefix && hash.startsWith(prefix)) || also.includes(hash);
    return h('a', { href, class: 'tab' + (active ? ' active' : ''), 'aria-current': active ? 'page' : null }, icon(ic, 22), h('span', null, label));
  };
  const candidates = [
    p.viewScope !== 'none' ? item('#/kirjaukset', p.viewScope === 'own' ? 'Omat' : 'Kirjaukset', 'list', '#/kirjaukset') : null,
    p.dashScope !== 'none' ? item('#/tilastot', 'Tilastot', 'chart', '#/tilastot', ['#/toistuvat']) : null,
    p.staffScope !== 'none' ? item('#/tyontekijat', 'Työntekijät', 'users', '#/tyontekijat') : null,
    p.exportScope !== 'none' ? item('#/vienti', 'Excel', 'download') : null,
  ].filter(Boolean).slice(0, 3);
  const more = h('button', { type: 'button', id: 'tabMore', class: 'tab', 'aria-controls': 'nav', 'aria-expanded': 'false',
    onclick: () => setNavOpen(!document.getElementById('nav').classList.contains('open')) }, icon('menu', 22), h('span', null, 'Lisää'));
  // Lomakkeella plus-painikkeen tilalla on U-muotoinen kuoppa (muilla sivuilla plus nousee palkista ylös)
  const plus = onForm ? h('span', { class: 'tab tab-notch', 'aria-hidden': 'true' })
    : p.record ? h('a', { href: '#/kirjaa', class: 'tab tab-plus', 'aria-label': 'Uusi kirjaus' }, h('span', { class: 'tab-plus-btn' }, icon('plus', 26)), h('span', null, 'Kirjaa')) : null;
  // Viisi paikkaa: kaksi vasemmalle, plus keskelle, loput oikealle ja viimeisenä "Lisää"
  const left = candidates.slice(0, 2), right = candidates.slice(2);
  const slots = plus ? [...left, ...Array(2 - left.length).fill(null), plus, ...right, ...Array(1 - right.length).fill(null), more]
    : [...candidates, ...Array(3 - candidates.length).fill(null), more];
  bar.className = 'tabbar' + (plus ? '' : ' tabbar-4');
  bar.replaceChildren(...slots.map(x => x || h('span', { class: 'tab tab-empty', 'aria-hidden': 'true' })));
  syncTabbarHeight();
}
// Alavalikon todellinen korkeus CSS-muuttujaan, jotta lomakkeen Tallenna-palkki asettuu tarkasti sen yläpuolelle
function syncTabbarHeight() {
  const bar = document.getElementById('tabbar');
  if (bar && !bar.hidden && bar.offsetHeight) document.documentElement.style.setProperty('--tabbar-h', bar.offsetHeight + 'px');
}
window.addEventListener('resize', syncTabbarHeight);
if ('ResizeObserver' in window) new ResizeObserver(syncTabbarHeight).observe(document.getElementById('tabbar'));

// Mobiilissa yläpalkki piiloutuu alas vieritettäessä ja palaa, kun vieritetään ylös (lisää tilaa lomakkeelle)
(() => {
  const mq = window.matchMedia('(max-width: 1023px)');
  let lastY = window.scrollY, ticking = false;
  const update = () => {
    ticking = false;
    const bar = document.getElementById('topbar'); const y = Math.max(0, window.scrollY);
    const navOpen = document.getElementById('nav').classList.contains('open');
    if (!mq.matches || navOpen || y < (bar.offsetHeight || 60)) bar.classList.remove('topbar-hidden');
    else if (y > lastY + 8) bar.classList.add('topbar-hidden');
    else if (y < lastY - 8) bar.classList.remove('topbar-hidden');
    else return;            // pieni liike: ei muutosta, verrataan seuraavalla kerralla samaan lähtökohtaan
    lastY = y;
  };
  window.addEventListener('scroll', () => { if (!ticking) { ticking = true; requestAnimationFrame(update); } }, { passive: true });
  // Näkymän vaihtuessa yläpalkki aina näkyviin
  window.addEventListener('hashchange', () => { document.getElementById('topbar').classList.remove('topbar-hidden'); lastY = 0; });
  // Kun kenttä saa fokuksen, se ei saa jäädä yläpalkin alle
  document.addEventListener('focusin', () => { lastY = window.scrollY; });
})();

// Tuntopalaute alavalikon painikkeille. Android: värinä (navigator.vibrate). iPhone (iOS 18+): Safari ei tue
// värinä-rajapintaa, mutta järjestelmän kytkinkentän (<input type=checkbox switch>) vaihtaminen antaa lyhyen
// tuntopalautteen; vanhemmissa iOS-versioissa painallus vain ei värise.
const haptic = (() => {
  let label = null;
  return () => {
    try { if (navigator.vibrate && navigator.vibrate(10)) return; } catch { /* ohitetaan */ }
    if (!/iPhone|iPad/.test(navigator.userAgent)) return;
    if (!label) {
      const input = h('input', { type: 'checkbox', id: 'hapticSwitch', tabindex: '-1', 'aria-hidden': 'true' });
      input.setAttribute('switch', '');
      label = h('label', { for: 'hapticSwitch', class: 'haptic-switch', 'aria-hidden': 'true' }, input);
      document.body.append(label);
    }
    label.click();
  };
})();
(() => {
  const bar = document.getElementById('tabbar');
  const tabOf = (e) => e.target.closest('.tab:not(.tab-empty):not(.tab-notch)');
  // Painalluksen korostus heti kosketuksesta (iOS ei näytä :active-tilaa ilman kosketuskuuntelijaa)
  bar.addEventListener('touchstart', (e) => { const t = tabOf(e); if (t) t.classList.add('pressed'); }, { passive: true });
  const clear = () => bar.querySelectorAll('.tab.pressed').forEach(t => t.classList.remove('pressed'));
  bar.addEventListener('touchend', () => setTimeout(clear, 120), { passive: true });
  bar.addEventListener('touchcancel', clear, { passive: true });
  bar.addEventListener('click', (e) => { if (tabOf(e)) haptic(); });
})();

// Sovellusversio (PWA): service worker kotinäytön sovellusta ja yhteydettömän tilan ilmoitusta varten
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let installPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; });
document.getElementById('menuToggle').addEventListener('click', () => setNavOpen(!document.getElementById('nav').classList.contains('open')));
// Esc sulkee valikon
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.getElementById('nav').classList.contains('open')) setNavOpen(false); });

async function logout() {
  try { await api('/logout', { method: 'POST' }); } catch { /* ohitetaan */ }
  state.me = null; state.form = null; go('#/kirjaudu');
}

// ---------------------------------------------------------------------------
// Kirjautuminen ja salasana
// ---------------------------------------------------------------------------
async function viewLogin() {
  document.getElementById('topbar').hidden = true;
  let cfg = { entra: false };
  try { cfg = await api('/auth/config'); } catch { /* oletus: vain salasana */ }
  const panel = h('div');
  const mark = () => { const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 554 437');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use'); use.setAttribute('href', '/brand/tunnus.svg#tunnus'); svg.append(use); return svg; };
  $app.replaceChildren(h('div', { class: 'login-wrap' },
    h('div', { class: 'login-brand' },
      h('div', { class: 'login-mark', 'aria-hidden': 'true' }, mark()),
      h('div', null, h('p', { class: 'login-org' }, 'A-klinikkasäätiö'), h('p', { class: 'login-claim' }, 'Kohtaamisten raportointi'))),
    h('div', { class: 'login' }, panel)));
  $app.classList.remove('container');
  const done = async () => { await loadMe(); state.form = null; go('#/kirjaa'); };

  // 1. vaihe: kirjautumistavan valinta / sähköposti ja salasana
  function drawStart(message) {
    const err = h('div', { class: 'notice err', hidden: !message, role: 'alert' }, message || '');
    const email = h('input', { type: 'email', id: 'email', autocomplete: 'username', required: true });
    const pw = h('input', { type: 'password', id: 'password', autocomplete: 'current-password', required: true });
    const btn = h('button', { class: 'btn btn-lg ' + (cfg.entra ? 'btn-secondary' : 'btn-primary'), type: 'submit' }, 'Kirjaudu');
    const form = h('form', { onsubmit: async (e) => {
      e.preventDefault(); err.hidden = true; btn.disabled = true;
      try {
        const r = await api('/login', { method: 'POST', body: { email: email.value, password: pw.value } });
        if (r.mfa) drawMfa(r, email.value); else await done();
      } catch (ex) { err.textContent = ex.message; err.hidden = false; pw.value = ''; pw.focus(); }
      finally { btn.disabled = false; }
    } },
      h('div', { class: 'field' }, h('label', { for: 'email' }, 'Sähköposti'), email),
      h('div', { class: 'field' }, h('label', { for: 'password' }, 'Salasana'), pw),
      btn);
    panel.replaceChildren(...[
      h('h1', null, 'Kirjaudu sisään'),
      h('p', { class: 'muted' }, 'Hankkeiden yhteinen kohtaamisten kirjaus ja seuranta.'),
      err,
      cfg.entra ? [
        h('div', { class: 'login-method' },
          h('h2', null, 'A-klinikkasäätiön työntekijät'),
          h('a', { class: 'btn btn-primary btn-lg btn-ms', href: '/auth/entra' }, msLogo(), h('span', null, 'Kirjaudu Microsoft-tunnuksella'))),
        h('div', { class: 'login-divider', role: 'separator' }, h('span', null, 'tai')),
        h('div', { class: 'login-method' }, h('h2', null, 'Tuntityöntekijät ja muut'),
          h('p', { class: 'small muted' }, 'Sähköposti, salasana ja todennussovelluksen koodi.'), form),
      ] : form,
      h('p', { class: 'small muted login-help' }, 'Tunnukset saat hankkeesi tiiminvetäjältä tai pääkäyttäjältä.')].flat());
    (cfg.entra ? panel.querySelector('.btn-ms') : email).focus();
  }

  // 2. vaihe: todennussovelluksen koodi (ensimmäisellä kerralla käyttöönotto)
  function drawMfa(r, account) {
    const err = h('div', { class: 'notice err', hidden: true, role: 'alert' });
    const code = h('input', { type: 'text', id: 'mfa-code', inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9 ]*', maxlength: '7',
      class: 'input-narrow mono code-input', required: true, 'aria-describedby': 'mfa-help', enterkeyhint: 'done' });
    const btn = h('button', { class: 'btn btn-primary btn-lg', type: 'submit' }, r.mfa === 'setup' ? 'Ota käyttöön ja kirjaudu' : 'Kirjaudu');
    const mobile = window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(max-width: 640px)').matches;
    // Oletuksena päällä puhelimella (henkilökohtainen laite), tietokoneella pois
    const remember = r.trustedDays ? h('input', { type: 'checkbox', id: 'mfa-remember', checked: mobile }) : null;
    let busy = false;
    const submit = async () => {
      if (busy) return; busy = true; err.hidden = true; btn.disabled = true;
      try { await api('/login/mfa', { method: 'POST', body: { code: code.value, remember: !!(remember && remember.checked) } }); await done(); }
      catch (ex) {
        err.textContent = ex.message; err.hidden = false; code.value = ''; code.focus();
        if (/alusta|vanheni/.test(ex.message)) setTimeout(() => drawStart(ex.message), 1500);
      } finally { btn.disabled = false; busy = false; }
    };
    // Kuusi numeroa (kirjoitettu tai liitetty) lähettää koodin heti
    code.addEventListener('input', () => {
      const digits = code.value.replace(/\D/g, '').slice(0, 6);
      if (code.value !== digits) code.value = digits;
      if (digits.length === 6) submit();
    });
    const canPaste = !!(navigator.clipboard && navigator.clipboard.readText);
    const pasteBtn = canPaste ? h('button', { class: 'btn btn-secondary', type: 'button', onclick: async () => {
      try { const t = (await navigator.clipboard.readText()).replace(/\D/g, ''); if (t.length >= 6) { code.value = t.slice(0, 6); submit(); } else { err.textContent = 'Leikepöydällä ei ole 6-numeroista koodia.'; err.hidden = false; } }
      catch { code.focus(); }
    } }, 'Liitä koodi') : null;
    const form = h('form', { onsubmit: (e) => { e.preventDefault(); submit(); } },
      h('div', { class: 'field' }, h('label', { for: 'mfa-code' }, '6-numeroinen koodi'),
        h('div', { class: 'code-row' }, code, pasteBtn),
        h('p', { class: 'help help-below', id: 'mfa-help' }, 'Koodi vaihtuu 30 sekunnin välein. Microsoft Authenticatorissa koodin saa kopioitua napauttamalla sitä.')),
      remember ? h('div', { class: 'field' }, h('label', { class: 'switch' }, remember, `Muista tämä laite ${r.trustedDays} päivää`),
        h('p', { class: 'help help-below' }, 'Koodia ei kysytä tällä laitteella uudelleen. Älä valitse yhteiskäyttöisellä laitteella.')) : null,
      err, btn,
      h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => drawStart() }, 'Peruuta'));

    // Puhelimella QR-koodia ei voi lukea samalla laitteella: ensisijaisesti suora linkki sovellukseen ja avaimen kopiointi
    const rawSecret = String(r.secret || '').replace(/\s+/g, '');
    const copyBtn = h('button', { class: 'btn btn-secondary', type: 'button', onclick: async (ev) => {
      try { await navigator.clipboard.writeText(rawSecret); ev.currentTarget.textContent = 'Avain kopioitu ✓'; }
      catch { toast('Kopiointi ei onnistunut. Kirjoita avain käsin.', true); }
    } }, 'Kopioi avain');
    const keyBox = h('div', { class: 'mfa-key' }, h('code', { class: 'mfa-secret' }, r.secret), copyBtn,
      h('p', { class: 'small muted' }, `Tili: ${account} · tyyppi: aikaperusteinen (TOTP)`));
    const qrBox = h('div', { class: 'mfa-qr' }, h('img', { src: r.qr, alt: 'QR-koodi todennussovellukseen', width: '220', height: '220' }));
    // iPhonessa otpauth-linkki avaa aina iOS:n oman Salasanat-sovelluksen, ei Microsoft Authenticatoria.
    // Siksi iPhonessa ensisijainen tapa on avaimen kopiointi Authenticatoriin; Salasanat on vaihtoehto.
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const setupSteps = mobile && ios ? [
      h('li', null, 'Asenna ', h('strong', null, 'Microsoft Authenticator'), ' App Storesta, jos se ei ole jo puhelimessa.'),
      h('li', null, 'Kopioi avain:', keyBox),
      h('li', null, 'Avaa Microsoft Authenticator ja valitse ', h('strong', null, '+'), ' → ', h('strong', null, 'Muu tili (Google, Facebook jne.)'), ' → ',
        h('strong', null, 'Tai syötä koodi manuaalisesti'), '. Kirjoita tilin nimeksi esim. ”Kohtaamiset” ja liitä avain.'),
      h('li', null, 'Palaa tähän ikkunaan ja kirjoita tai liitä Authenticatorin näyttämä 6-numeroinen koodi.',
        h('details', { class: 'define' }, h('summary', null, 'Muita tapoja'),
          h('p', null, h('a', { href: r.otpauth }, 'Lisää iPhonen Salasanat-sovellukseen'), '. iPhone voi myös itse näyttää koodit: tällöin koodi löytyy Salasanat-sovelluksesta tältä tililtä, eikä Authenticatoria tarvita.'),
          h('p', null, 'Lisäätkö tilin toiselle laitteelle? Lue QR-koodi toisen laitteen todennussovelluksella.'), qrBox)),
    ] : mobile ? [
      h('li', null, 'Asenna puhelimeen todennussovellus, esim. ', h('strong', null, 'Microsoft Authenticator'), ' tai Google Authenticator.'),
      h('li', null, 'Lisää tili sovellukseen:',
        h('p', null, h('a', { class: 'btn btn-primary', href: r.otpauth }, 'Lisää todennussovellukseen')),
        h('p', { class: 'small muted' }, 'Jos painike ei avaa sovellusta, kopioi avain ja valitse sovelluksessa ”Lisää tili” → ”Muu tili” → ”Syötä koodi manuaalisesti”.'),
        keyBox,
        h('details', { class: 'define' }, h('summary', null, 'Lisäätkö tilin toiselle laitteelle?'), h('p', null, 'Lue QR-koodi toisen laitteen todennussovelluksella.'), qrBox)),
      h('li', null, 'Palaa tähän ikkunaan ja kirjoita tai liitä sovelluksen näyttämä koodi.'),
    ] : [
      h('li', null, 'Asenna puhelimeen todennussovellus, esim. ', h('strong', null, 'Microsoft Authenticator'), ' tai Google Authenticator.'),
      h('li', null, 'Lisää sovellukseen uusi tili ja lue alla oleva QR-koodi.', qrBox,
        h('details', { class: 'define' }, h('summary', null, 'Et voi lukea koodia?'),
          h('p', null, 'Jos käytät tätä samalla puhelimella, ', h('a', { href: r.otpauth }, 'avaa todennussovelluksessa'), '. Voit myös syöttää avaimen käsin:'),
          keyBox)),
      h('li', null, 'Kirjoita sovelluksen näyttämä koodi alle.'),
    ];
    panel.replaceChildren(...(r.mfa === 'setup' ? [
      h('h1', null, 'Ota kaksivaiheinen tunnistautuminen käyttöön'),
      h('p', { class: 'muted' }, 'Tunnuksesi suojataan salasanan lisäksi puhelimen todennussovelluksella. Tämä tehdään vain kerran.'),
      h('ol', { class: 'mfa-steps' }, setupSteps),
      form,
    ] : [
      h('h1', null, 'Vahvista kirjautuminen'),
      h('p', { class: 'muted' }, 'Avaa puhelimen todennussovellus ja kirjoita tai liitä sen näyttämä koodi.'),
      form,
      h('p', { class: 'small muted login-help' }, 'Puhelin kadonnut tai vaihtunut? Pyydä pääkäyttäjää nollaamaan kaksivaiheinen tunnistautuminen.'),
    ]));
    if (!(mobile && r.mfa === 'setup')) code.focus();
  }

  const msg = state.loginError; state.loginError = null;
  drawStart(msg);
}

function msLogo() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 21 21'); svg.setAttribute('width', '20'); svg.setAttribute('height', '20'); svg.setAttribute('aria-hidden', 'true');
  [['1', '1', '#f25022'], ['11', '1', '#7fba00'], ['1', '11', '#00a4ef'], ['11', '11', '#ffb900']].forEach(([x, y, c]) => {
    const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    r.setAttribute('x', x); r.setAttribute('y', y); r.setAttribute('width', '9'); r.setAttribute('height', '9'); r.setAttribute('fill', c); svg.append(r);
  });
  return svg;
}

async function viewPassword() {
  const forced = state.me.user.mustChangePassword;
  const msg = h('div', { class: 'notice', hidden: true });
  const cur = h('input', { type: 'password', id: 'cur', autocomplete: 'current-password', required: true });
  const n1 = h('input', { type: 'password', id: 'n1', autocomplete: 'new-password', minlength: '12', required: true });
  const n2 = h('input', { type: 'password', id: 'n2', autocomplete: 'new-password', minlength: '12', required: true });
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault(); msg.hidden = true;
    if (n1.value !== n2.value) { msg.className = 'notice err'; msg.textContent = 'Salasanat eivät täsmää.'; msg.hidden = false; return; }
    try {
      await api('/me/password', { method: 'POST', body: { current: cur.value, next: n1.value } });
      await loadMe(); toast('Salasana vaihdettu.'); go('#/kirjaa');
    } catch (ex) { msg.className = 'notice err'; msg.textContent = ex.message; msg.hidden = false; }
  } },
    h('div', { class: 'field' }, h('label', { for: 'cur' }, forced ? 'Väliaikainen salasana' : 'Nykyinen salasana'), cur),
    h('div', { class: 'field' }, h('label', { for: 'n1' }, 'Uusi salasana'), h('p', { class: 'help' }, 'Vähintään 12 merkkiä. Pitkä salalause on hyvä valinta.'), n1),
    h('div', { class: 'field' }, h('label', { for: 'n2' }, 'Uusi salasana uudelleen'), n2),
    msg, h('div', { class: 'actions' }, h('button', { class: 'btn btn-primary', type: 'submit' }, 'Vaihda salasana'),
      forced ? h('button', { class: 'btn btn-secondary', type: 'button', onclick: logout }, 'Kirjaudu ulos') : null));
  $app.replaceChildren(h('div', { class: 'narrow' },
    h('h1', null, 'Vaihda salasana'),
    forced ? h('div', { class: 'notice info' }, 'Vaihda väliaikainen salasana omaksi salasanaksesi ennen jatkamista.') : null,
    h('div', { class: 'card' }, form)));
}

// ---------------------------------------------------------------------------
// Kirjauslomake (uusi ja korjaus)
// ---------------------------------------------------------------------------
async function loadForm() {
  if (!state.form || Date.now() - state.formAt > FRESH_MS) { state.form = await api('/form'); state.formAt = Date.now(); }
  return state.form;
}

async function viewRecord() {
  $app.classList.add('container');
  const me = state.me;
  if (!me.projects.filter(p => p.active).length) {
    $app.replaceChildren(h('div', { class: 'narrow' }, h('h1', null, 'Uusi kirjaus'),
      h('div', { class: 'notice warn' }, 'Sinua ei ole vielä liitetty yhteenkään hankkeeseen. Ole yhteydessä tiiminvetäjään tai pääkäyttäjään.')));
    return;
  }
  const { questions, referralServices, clientTracking, members } = await loadForm();
  const prefill = state.lastBasics || null;
  renderEncounterForm({ questions, referralServices, clientTracking, members, allowClient: true, initial: prefill, onSubmit: async (payload) => {
    // Lyhyet katkokset (mobiiliverkko, palvelun uudelleenkäynnistys) yritetään automaattisesti uudelleen.
    // Sama tunniste estää kaksoiskirjauksen, jos ensimmäinen yritys ehti tallentua.
    let r;
    for (const wait of [0, 2000, 4000, 8000]) {
      if (wait) { toast('Yhteys katkesi – yritetään uudelleen…'); await new Promise(x => setTimeout(x, wait)); }
      try { r = await api('/encounters', { method: 'POST', body: payload }); break; }
      catch (ex) { if (!ex.network || wait === 8000) throw ex; }
    }
    state.lastBasics = { project_id: payload.project_id, encounter_date: payload.encounter_date, encounter_type: payload.encounter_type, performer: payload.performer };
    showSaved(payload, r.id);
  } });
}

function showSaved(payload, id) {
  const p = state.me.projects.find(x => x.id === payload.project_id);
  const kind = typeKind(payload.encounter_type);
  const count = kind === 'yksilo' ? 1 : Number(payload.encounter_count);
  const unit = kind === 'tavoittaminen' ? (count === 1 ? 'tavoitettu' : 'tavoitettua') : (count === 1 ? 'kohtaaminen' : 'kohtaamista');
  $app.replaceChildren(h('div', { class: 'narrow' }, h('div', { class: 'card success' },
    h('div', { class: 'check', 'aria-hidden': 'true' }, '✓'),
    h('h1', null, 'Kirjaus tallennettu'),
    h('p', { class: 'muted' }, `${p ? p.name : ''} · ${fmtDate(payload.encounter_date)} · ${typeLabel(payload.encounter_type)} · ${fmtNum(count)} ${unit}`),
    h('div', { class: 'actions' },
      h('button', { class: 'btn btn-primary btn-lg', type: 'button', onclick: () => { route(); } }, 'Kirjaa seuraava'),
      h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => { state.lastBasics = null; route(); } }, 'Tyhjä lomake'),
      state.me.permissions.viewScope !== 'none' ? h('a', { class: 'btn btn-secondary', href: `#/kirjaukset/${id}` }, 'Näytä kirjaus') : null),
    h('p', { class: 'small muted' }, '”Kirjaa seuraava” säilyttää hankkeen, päivämäärän ja kirjauksen tyypin.'),
  )));
}

/**
 * Piirtää kirjauslomakkeen.
 * opts: { questions, initial, onSubmit(payload), title, submitLabel, onCancel, projects }
 */
function renderEncounterForm(opts) {
  const me = state.me;
  const init = opts.initial || {};
  const projects = opts.projects || me.projects.filter(p => p.active);
  const s = {
    project_id: init.project_id || (projects.length === 1 ? projects[0].id : null),
    encounter_date: init.encounter_date || todayIso(),
    // Kirjauksen tunniste uudelleenlähetyksiä varten (sama koko lomakkeen ajan)
    requestId: newRequestId(),
    encounter_type: init.encounter_type || null,
    encounter_count: init.encounter_count ?? '',
    person_count: init.person_count ?? '',
    answers: { ...(init.answers || {}) },
    // Kohtaamisen toteuttaja: käyttäjän id tai muun toteuttajan avain (oletus: kirjaaja itse)
    performer: init.performer || (init.id ? (isExternalPerformer(init) ? init.performer_type : String(init.performed_by ?? init.created_by)) : String(me.user.id)),
    // Asiakastunniste ja ohjaukset (vain uusi yksilökirjaus)
    client: { mode: 'none', ref: '', generated: false, checkedRef: null, summary: null, available: null, updates: {} },
    // Ryhmäkirjauksen osallistujien nimimerkit (vain uusi ryhmäkirjaus): [{ ref, status, n }]
    groupRefs: [],
    referrals: new Set(),
  };
  const qs = opts.questions;
  // Kun sijainniksi valitaan "Digialustalla", kaupunki ja kadunnimi piilotetaan (kysymyksen asetus digital_mode = 'hide')
  const digitalHidden = (q) => q.digital_mode === 'hide' && String(s.answers.sijainti || '').trim().toLowerCase() === DIGITAL_LOCATION.toLowerCase();
  const kind = () => typeKind(s.encounter_type);
  // Toteuttajan rooli ehdollisia kysymyksiä varten (esim. vain ammattilaisille)
  const performerRole = () => {
    const pt = performerTypeOf(s.performer);
    if (pt) return init.id && init.performer_type === pt.key ? init.recorder_role : pt.recorderRole;
    if (s.performer === String(me.user.id)) return init.id && String(init.performed_by) === s.performer ? init.recorder_role : me.user.recorderRole;
    const m = ((opts.members || {})[s.project_id] || []).find(x => String(x.id) === s.performer);
    return m ? m.recorderRole : init.recorder_role;
  };
  const conditionMet = (c) => {
    if (!c || !c.key) return true;
    const v = c.key === '_toteuttaja' ? performerRole() : s.answers[c.key];
    const vals = Array.isArray(v) ? v : v == null || v === '' ? [] : [String(v)];
    return vals.some(x => c.values.includes(x));
  };
  const appliesTo = (q) => !q.applies || q.applies.includes(s.encounter_type);
  // Kysymys näkyy, jos se koskee tyyppiä ja hanketta, ehto täyttyy eikä sijainti piilota sitä
  const shown = (q) => appliesTo(q) && (q.project_id == null || q.project_id === s.project_id) && !digitalHidden(q) && conditionMet(q.show_if);
  // Ehdolliset ja sijainnista riippuvat kentät piirretään aina ja piilotetaan tarvittaessa, jotta vastaukset säilyvät
  const syncLocation = () => { for (const q of qs) if (q.digital_mode === 'hide' || q.show_if) { const el = dynamic.querySelector('#fw-' + q.key); if (el) el.hidden = !shown(q); } };

  const errBox = h('div', { class: 'notice err', hidden: true, role: 'alert' });
  const dynamic = h('div');

  // --- Perustiedot
  // Tulevia päiviä ei voi valita. Kaikki selaimet (esim. iPhonen Safari) eivät noudata max-rajaa
  // kalenterissa, joten tuleva päivä palautetaan heti tähän päivään ja siitä kerrotaan.
  const maxDate = todayIso();
  const dateNote = h('p', { class: 'help help-below warn-text', hidden: true, role: 'status' });
  const dateInput = h('input', { type: 'date', id: 'f-date', class: 'input-narrow', value: s.encounter_date, max: maxDate, min: '2020-01-01', required: true });
  const checkDate = () => {
    const v = dateInput.value;
    if (v && v > maxDate) {
      dateInput.value = maxDate; s.encounter_date = maxDate;
      dateNote.textContent = 'Kohtaamista ei voi kirjata tulevalle päivälle. Päiväksi vaihdettiin tämä päivä.'; dateNote.hidden = false;
    } else if (v && v < '2020-01-01') {
      dateInput.value = s.encounter_date || maxDate;
      dateNote.textContent = 'Tarkista päivämäärä.'; dateNote.hidden = false;
    } else { if (v !== s.encounter_date) dateNote.hidden = true; s.encounter_date = v; }
  };
  dateInput.addEventListener('input', checkDate);
  dateInput.addEventListener('change', checkDate);
  dateInput.addEventListener('blur', checkDate);

  const projectField = projects.length === 1
    ? h('div', { class: 'field' }, h('div', { class: 'label' }, 'Hanke'), h('p', null, h('strong', null, projects[0].name)))
    : projects.length <= 8
      ? h('div', { class: 'field', id: 'fw-project' }, h('div', { class: 'label', id: 'l-project' }, 'Hanke', h('span', { class: 'req' }, '*')),
          h('div', { class: 'options project-cards', role: 'radiogroup', 'aria-labelledby': 'l-project' },
            projects.map(p => paintProject(h('label', { class: 'opt' },
              h('input', { type: 'radio', name: 'project', value: p.id, checked: p.id === s.project_id, onchange: () => { s.project_id = p.id; resetClientCheck(s); drawPerformer(); renderDynamic(); } }),
              h('span', null, h('span', { class: 'opt-title' }, p.name))), p))))
      : h('div', { class: 'field', id: 'fw-project' }, h('label', { for: 'f-project' }, 'Hanke', h('span', { class: 'req' }, '*')),
        h('select', { id: 'f-project', required: true, onchange: (e) => { s.project_id = Number(e.target.value) || null; resetClientCheck(s); drawPerformer(); renderDynamic(); } },
          h('option', { value: '' }, '– Valitse hanke –'),
          projects.map(p => h('option', { value: p.id, selected: p.id === s.project_id }, p.name))));

  // Kohtaamisen toteuttaja: oma nimi, toinen hankkeen käyttäjä tai muu toteuttaja (esim. vapaaehtoinen, vertainen). Raportoinnin rooli määräytyy toteuttajasta.
  const performerSelect = h('select', { id: 'f-performer', 'aria-describedby': 'h-performer', onchange: (e) => { s.performer = e.target.value; drawPerformerNote(); syncLocation(); } });
  const performerNote = h('p', { class: 'help help-below', id: 'h-performer' });
  const drawPerformerNote = () => performerNote.replaceChildren(s.performer === String(me.user.id)
    ? 'Valitse toinen henkilö, jos kirjaat kohtaamisen jonkun toisen puolesta.'
    : h('span', null, 'Kirjaat toisen puolesta. Kirjaajaksi tallentuu ', h('strong', null, init.id ? (init.created_by_name || 'alkuperäinen kirjaaja') : me.user.name), '.'));
  function drawPerformer() {
    const list = ((opts.members || {})[s.project_id] || []).slice();
    // Korjauksessa alkuperäinen toteuttaja näkyy, vaikka hän ei olisi enää hankkeessa
    if (init.id && !isExternalPerformer(init) && init.performed_by && init.performed_by !== me.user.id && !list.some(m => m.id === init.performed_by)) list.push({ id: init.performed_by, name: init.performed_by_name || 'Alkuperäinen toteuttaja' });
    // Muut toteuttajat: käytössä olevat sekä korjattavan kirjauksen oma (vaikka poistettu käytöstä)
    const others = performerTypes().filter(t => t.active || (init.id && init.performer_type === t.key));
    const values = [String(me.user.id), ...list.map(m => String(m.id)), ...others.map(t => t.key)];
    if (!values.includes(s.performer)) s.performer = String(me.user.id);
    setTimeout(() => syncLocation(), 0);
    performerSelect.replaceChildren(
      h('option', { value: String(me.user.id) }, `Minä (${me.user.name})`),
      list.length ? h('optgroup', { label: 'Hankkeen työntekijät' }, list.map(m => h('option', { value: String(m.id) }, m.name)))
        : h('option', { disabled: true, value: '' }, s.project_id ? 'Hankkeeseen ei ole liitetty muita kirjaajia' : 'Valitse ensin hanke, niin sen työntekijät näkyvät tässä'),
      others.length ? h('optgroup', { label: 'Muut toteuttajat' }, others.map(t => h('option', { value: t.key }, t.label))) : null);
    performerSelect.value = s.performer;
    drawPerformerNote();
  }
  const roleField = h('div', { class: 'field', id: 'fw-performer' }, h('label', { for: 'f-performer' }, 'Kohtaamisen toteutti'), performerSelect, performerNote);
  drawPerformer();

  // Valitun tyypin laskentaohje näytetään suoraan valinnan alla
  const typeHelp = h('div', { class: 'type-help' });
  const drawTypeHelp = () => typeHelp.replaceChildren(kind() === 'yksilo'
    ? h('details', { class: 'define' }, h('summary', null, 'Mikä lasketaan yhdeksi kohtaamiseksi?'),
        h('p', null, 'Yksi yhtenäinen keskustelu yhden kohderyhmään kuuluvan henkilön kanssa = yksi kohtaaminen. Jatkokysymys samassa keskustelussa kuuluu samaan kohtaamiseen.'),
        h('p', null, 'Jos dialogi on luonteeltaan jatkuvaa (esim. tukihenkilötyöskentely), kohtaamiseksi lasketaan ne päivät, jolloin vuorovaikutusta on tapahtunut. Digialustalla yksi kysymys–vastaus-kokonaisuus jatkokysymyksineen = yksi kohtaaminen.'))
    : '');
  const typeField = h('div', { class: 'field', id: 'fw-type' }, h('div', { class: 'label', id: 'l-type' }, 'Valitse, mitä raportoit', h('span', { class: 'req' }, '*')),
    h('div', { class: 'segmented type-cards', role: 'radiogroup', 'aria-labelledby': 'l-type' },
      // Käytössä olevat tyypit; korjattaessa myös kirjauksen oma (mahdollisesti käytöstä poistettu) tyyppi
      recordTypes().filter(t => t.active || t.key === init.encounter_type).map(t => h('label', { class: 'opt' },
        h('input', { type: 'radio', name: 'encounter_type', value: t.key, checked: s.encounter_type === t.key, onchange: () => { s.encounter_type = t.key; renderDynamic(); } }),
        h('span', null, h('span', { class: 'opt-title' }, t.label), t.description ? h('span', { class: 'opt-desc' }, t.description) : null)))),
    typeHelp);

  const basics = h('section', { class: 'card section' },
    h('div', { class: 'section-title' }, h('h2', null, 'Perustiedot')),
    h('div', { class: 'field', id: 'fw-date' },
      h('label', { for: 'f-date' }, 'Kohtaamisen ajankohta (tai alkamisajankohta)', h('span', { class: 'req' }, '*')),
      h('details', { class: 'define' }, h('summary', null, 'Mikä on kohtaaminen?'),
        h('p', null, 'Kohtaaminen on vuorovaikutustilanne, jossa kohderyhmään kuuluva henkilö tai kohderyhmään kuuluvien ryhmä on vuorovaikutuksessa ammattilaisen, koulutetun ohjaajan tai muun tukea tarjoavan kanssa. Kohtaamisessa tarjotaan hankkeen tavoitteiden mukaista tukea, ohjausta, neuvontaa, vertaistukea tai muuta kohderyhmälle suunnattua vuorovaikutteista palvelua.'),
        h('p', null, 'Jos raportoit pitkäkestoisesta ryhmästä tai dialogista, merkitse aloituspäivä.')),
      h('div', { class: 'date-row' }, dateInput, h('div', { class: 'date-chips' },
        [['Tänään', 0], ['Eilen', 1], ['Toissapäivänä', 2]].map(([t, n]) => h('button', { type: 'button', class: 'chip', onclick: () => {
          const d = new Date(maxDate + 'T12:00:00'); d.setDate(d.getDate() - n); s.encounter_date = d.toISOString().slice(0, 10); dateInput.value = s.encounter_date;
          dateNote.hidden = true; clearFieldError(dateInput); } }, t)))), dateNote),
    projectField, roleField, typeField);

  // --- Dynaaminen osa: yksilö/ryhmä, yhteiset ja hankekohtaiset kysymykset
  function renderDynamic() {
    const parts = [];
    drawTypeHelp();
    // Lomake jatkuu vasta, kun sekä hanke että kirjauksen tyyppi on valittu
    // (nimimerkit ja hankekohtaiset kysymykset riippuvat hankkeesta).
    if (!s.project_id || !s.encounter_type) {
      const missing = [!s.project_id ? 'hanke' : null, !s.encounter_type ? 'kohtaamisen tyyppi' : null].filter(Boolean).join(' ja ');
      dynamic.replaceChildren(h('div', { class: 'notice info next-step' }, `Valitse ensin ${missing}, niin lomake jatkuu.`));
      submitBtn.disabled = true;
      return;
    }
    submitBtn.disabled = false;
    const rt = recordType(s.encounter_type);
    if (kind() === 'tavoittaminen') {
      parts.push(h('section', { class: 'card section' },
        h('div', { class: 'section-title' }, h('h2', null, `${rt.label}: tiedot`)),
        h('div', { class: 'field', id: 'fw-count' }, h('label', { for: 'f-count' }, countLabel(rt), h('span', { class: 'req' }, '*')),
          h('input', { type: 'number', id: 'f-count', class: 'input-narrow', inputmode: 'numeric', min: '1', max: '9999', step: '1', required: true, value: s.encounter_count,
            'aria-describedby': 'h-count', oninput: (e) => { s.encounter_count = e.target.value; } }),
          h('p', { class: 'help help-below', id: 'h-count' }, 'Tilaisuuteen osallistuneet tai tavoitetut henkilöt. Tavoitetut tilastoidaan erikseen kohtaamisista.'))));
    } else if (kind() === 'ryhma') {
      parts.push(h('section', { class: 'card section' },
        h('div', { class: 'section-title' }, h('h2', null, 'Ryhmän tiedot')),
        h('details', { class: 'define' }, h('summary', null, 'Miten kohtaamiset lasketaan?'),
          h('p', null, 'Vuorovaikutustilanteeseen tai keskusteluketjuun osallistuneiden määrä = kohtaamisten määrä. Täysin passiivisia ei huomioida.'),
          h('p', null, 'Jos dialogi on luonteeltaan jatkuvaa, esim. verkkokeskustelualustalla, kohtaamisten määrä = viestien määrä (ohjaajat) tai aktiiviset päivät × osallistujien määrä, riippuen siitä kumpi kuvaa parhaiten erillisten vuorovaikutustilanteiden määrää.')),
        h('div', { class: 'row' },
          // Ohjeet kentän alla, jotta kentät asettuvat samalle tasolle
          h('div', { class: 'field', id: 'fw-count' }, h('label', { for: 'f-count' }, countLabel(rt), h('span', { class: 'req' }, '*')),
            h('input', { type: 'number', id: 'f-count', inputmode: 'numeric', enterkeyhint: 'next', min: '1', max: '9999', step: '1', required: true, value: s.encounter_count,
              'aria-describedby': 'h-count', oninput: (e) => { s.encounter_count = e.target.value; } }),
            h('p', { class: 'help help-below', id: 'h-count' }, 'Kaikki ryhmän tai sarjan kohtaamiset yhteensä.')),
          h('div', { class: 'field', id: 'fw-persons' }, h('label', { for: 'f-persons' }, 'Eri osallistujien määrä'),
            h('input', { type: 'number', id: 'f-persons', inputmode: 'numeric', enterkeyhint: 'next', min: '1', max: '9999', step: '1', value: s.person_count,
              'aria-describedby': 'h-persons', oninput: (e) => { s.person_count = e.target.value; } }),
            h('p', { class: 'help help-below', id: 'h-persons' }, 'Jätä tyhjäksi, jos ei tiedossa. Älä laske työntekijöitä tai ohjaajia.'))),
        opts.allowClient && opts.clientTracking ? renderGroupRefs(s) : null,
        !opts.allowClient && init.group_clients ? h('div', { class: 'notice info small' }, 'Osallistujien nimimerkkejä ei muuteta korjauksessa.') : null));
    } else {
      // Yksilökohtaamisella ei ole omia täytettäviä kenttiä: määritelmä on tyyppivalinnan alla
      if (opts.allowClient) parts.push(renderClientSection(s, opts));
      else if (init.client_linked || (init.referrals && init.referrals.length)) {
        parts.push(h('div', { class: 'notice info small' }, 'Asiakastunnistetta ja palveluohjauksia ei muuteta korjauksessa.'));
      }
    }

    // Sijainnista riippuvat kentät piirretään aina ja piilotetaan tarvittaessa (syncLocation), jotta vastaukset säilyvät
    const visible = appliesTo;
    const common = qs.filter(q => q.project_id == null && visible(q));
    if (common.length) parts.push(h('section', { class: 'card section' },
      h('div', { class: 'section-title' }, h('h2', null, 'Yhteiset kysymykset')),
      common.map(q => renderQuestion(q, s.answers))));

    if (s.project_id) {
      const own = qs.filter(q => q.project_id === s.project_id && visible(q));
      const p = projects.find(x => x.id === s.project_id) || me.projects.find(x => x.id === s.project_id);
      if (own.length) parts.push(h('section', { class: 'card section' },
        h('div', { class: 'section-title' }, h('h2', null, p ? p.name : 'Hanke'), h('span', { class: 'tag' }, 'Hankekohtaiset kysymykset')),
        own.map(q => renderQuestion(q, s.answers))));
    }
    dynamic.replaceChildren(...parts);
    syncLocation();
  }

  const submitBtn = h('button', { class: 'btn btn-primary btn-lg', type: 'submit' }, opts.submitLabel || 'Tallenna kirjaus');
  const form = h('form', { novalidate: true, class: 'encounter-form', onsubmit: async (e) => {
    e.preventDefault(); errBox.hidden = true;
    clearFieldErrors(form);
    const problem = clientValidate();
    if (problem) { showFieldError(problem[1], problem[0], errBox); return; }
    const answers = {};
    for (const q of qs) if (shown(q) && s.answers[q.key] != null && s.answers[q.key] !== '') answers[q.key] = s.answers[q.key];
    const payload = { project_id: s.project_id, encounter_date: s.encounter_date, encounter_type: s.encounter_type,
      encounter_count: kind() === 'yksilo' ? 1 : s.encounter_count, person_count: kind() === 'ryhma' ? s.person_count : null,
      answers, performer: s.performer, client_request_id: s.requestId };
    if (opts.allowClient && kind() === 'ryhma' && s.groupRefs.length) payload.group_refs = s.groupRefs.map(g => g.ref);
    if (opts.allowClient && kind() === 'yksilo') {
      // Palaava asiakas: haetaan automaattisesti, jos hakua ei ole tehty
      if (s.client.mode === 'existing' && s.client.checkedRef !== s.client.ref) {
        try { await lookupClient(s); } catch (ex) { showFieldError('fw-client', ex.message, errBox); return; }
      }
      if (s.client.mode === 'existing' && !s.client.summary) { showFieldError('fw-client', 'Nimimerkkiä ei löydy tästä hankkeesta. Tarkista hanke ja kirjoitusasu, tai valitse ”Uusi asiakas”.', errBox); return; }
      if (s.client.mode === 'new' && s.client.available === false && s.client.checkedRef === s.client.ref) { showFieldError('fw-client', 'Tunniste on jo toisen asiakkaan käytössä. Valitse toinen tunniste.', errBox); return; }
      Object.assign(payload, {
        client_mode: s.client.mode, client_ref: s.client.mode === 'none' ? '' : s.client.ref, client_generated: s.client.generated,
        referrals: [...s.referrals],
        referral_updates: Object.entries(s.client.updates).filter(([, st]) => st).map(([id, status]) => ({ id: Number(id), status })),
      });
    }
    submitBtn.disabled = true;
    try { await opts.onSubmit(payload); }
    catch (ex) { errBox.textContent = ex.message; errBox.hidden = false; errBox.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    finally { submitBtn.disabled = false; }
  }, oninput: (e) => clearFieldError(e.target), onchange: (e) => { clearFieldError(e.target); syncLocation(); }, onclick: () => setTimeout(syncLocation, 0) },
    h('div', { class: 'notice info small' }, 'Älä kirjaa lomakkeelle asiakkaan nimeä, yhteystietoja, terveystietoja tai muita tunnistetietoja.'),
    basics, dynamic, errBox,
    h('div', { class: 'sticky-actions actions' }, submitBtn,
      opts.onCancel ? h('button', { class: 'btn btn-secondary', type: 'button', onclick: opts.onCancel }, 'Peruuta') : null));

  // Palauttaa [virheilmoitus, kentän kääreen id] tai null.
  function clientValidate() {
    if (opts.allowClient && kind() === 'yksilo' && s.client.mode !== 'none') {
      const n = normalizeRef(s.client.ref);
      if (n.length < 3) return ['Anna asiakkaan tunniste (vähintään 3 kirjainta tai numeroa) tai valitse ”Ei tunnistetta”.', 'fw-client'];
      if (sensitiveHit(s.client.ref)) return ['Tunniste näyttää sisältävän tunnistetietoja. Älä käytä oikeaa nimeä tai yhteystietoja.', 'fw-client'];
    }
    if (!s.encounter_date) return ['Anna kohtaamisen ajankohta.', 'fw-date'];
    if (s.encounter_date > todayIso()) return ['Kohtaamisen ajankohta ei voi olla tulevaisuudessa.', 'fw-date'];
    if (!s.project_id) return ['Valitse hanke.', 'fw-project'];
    if (!s.encounter_type) return ['Valitse, mitä raportoit.', 'fw-type'];
    if (kind() !== 'yksilo') {
      const n = Number(s.encounter_count);
      if (!Number.isInteger(n) || n < 1 || n > 9999) return [`${countLabel(recordType(s.encounter_type))} on oltava 1–9999.`, 'fw-count'];
      if (s.person_count !== '' && s.person_count != null) { const p = Number(s.person_count); if (!Number.isInteger(p) || p < 1 || p > 9999) return ['Osallistujien määrä on oltava 1–9999 tai tyhjä.', 'fw-persons']; }
    }
    for (const q of qs) {
      if (!shown(q)) continue;
      const v = s.answers[q.key];
      const empty = v == null || v === '' || (Array.isArray(v) && !v.length);
      if (q.required && empty) return [`Vastaa kysymykseen: ${q.label}`, 'fw-' + q.key];
      if (!empty && q.type === 'number') { const n = Number(v), min = q.min_value ?? 0; if (!Number.isInteger(n) || n < min) return [`Anna kokonaisluku (vähintään ${min}): ${q.label}`, 'fw-' + q.key]; }
      if (!empty && typeof v === 'string' && ['text', 'textarea'].includes(q.type)) { const hit = sensitiveHit(v); if (hit) return [`Kenttä "${q.label}" näyttää sisältävän ${hit} näyttävää tietoa. Poista tunnistetiedot.`, 'fw-' + q.key]; }
    }
    return null;
  }

  $app.classList.add('container');
  $app.replaceChildren(h('div', { class: 'narrow' },
    h('div', { class: 'page-head form-head' }, h('div', null, h('h1', null, opts.title || 'Uusi kirjaus'),
      h('p', { class: 'muted small' }, 'Tähdellä (*) merkityt kohdat ovat pakollisia.'))),
    form));
  renderDynamic();
}

// ---------------------------------------------------------------------------
// Asiakastunniste ja palveluohjaus (lomakkeen osio)
// ---------------------------------------------------------------------------
const normalizeRef = (v) => String(v || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
// Tunniste on hankekohtainen: hankkeen vaihtuessa aiempi tarkistus ei enää päde
function resetClientCheck(s) {
  Object.assign(s.client, { checkedRef: null, summary: null, available: null, updates: {} });
  for (const g of s.groupRefs || []) { g.status = 'recheck'; g.n = 0; }
}

// Ryhmäkirjauksen osallistujien nimimerkit: yksi kerrallaan tekstikentällä ja Lisää-napilla.
// Jokainen nimimerkki tarkistetaan heti (palaava vai uusi); palvelin yhdistää tunnetut ja luo uudet tallennuksessa.
function renderGroupRefs(s) {
  const list = h('ul', { class: 'ref-chips', 'aria-live': 'polite' });
  const msg = h('div');
  const input = h('input', { type: 'text', id: 'f-group-ref', maxlength: '40', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
    enterkeyhint: 'done', class: 'client-input', placeholder: 'nimimerkki',
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }, oninput: () => msg.replaceChildren() });
  const err = (t) => { msg.replaceChildren(h('p', { class: 'field-error' }, t)); };
  async function check(g) {
    g.status = 'checking'; draw();
    try {
      const r = await api('/clients/lookup', { method: 'POST', body: { ref: g.ref, project_id: s.project_id, mode: 'existing' } });
      g.status = r.found ? 'existing' : 'new'; g.n = r.found ? r.summary.encounters : 0;
    } catch (ex) { g.status = 'error'; g.error = ex.message; }
    draw();
  }
  function add() {
    const ref = input.value.trim(); msg.replaceChildren();
    if (!ref) return;
    if (!s.project_id) return err('Valitse ensin hanke. Nimimerkit ovat hankekohtaisia.');
    if (normalizeRef(ref).length < 3) return err('Vähintään 3 kirjainta tai numeroa.');
    if (sensitiveHit(ref)) return err('Älä käytä oikeaa nimeä, henkilötunnusta tai yhteystietoja.');
    if (s.groupRefs.some(g => normalizeRef(g.ref) === normalizeRef(ref))) return err('Nimimerkki on jo listalla.');
    if (s.groupRefs.length >= 50) return err('Enintään 50 nimimerkkiä.');
    const g = { ref, status: 'checking', n: 0 }; s.groupRefs.push(g);
    input.value = ''; input.focus(); check(g);
  }
  const meta = (g) => g.status === 'checking' ? 'tarkistetaan…' : g.status === 'existing' ? `palaava · ${fmtNum(g.n)} ${g.n === 1 ? 'aiempi kohtaaminen' : 'aiempaa'}`
    : g.status === 'new' ? 'uusi' : g.status === 'error' ? g.error : '';
  function draw() {
    list.replaceChildren(...s.groupRefs.map((g, i) => h('li', { class: 'ref-chip ref-chip-' + g.status },
      h('span', { class: 'ref-chip-name' }, g.ref), h('span', { class: 'ref-chip-meta' }, meta(g)),
      h('button', { type: 'button', class: 'ref-chip-x', 'aria-label': `Poista ${g.ref}`, onclick: () => { s.groupRefs.splice(i, 1); draw(); } }, '×'))));
  }
  draw();
  // Hankkeen vaihtuessa nimimerkit tarkistetaan uuden hankkeen asiakkaista
  if (s.project_id) for (const g of s.groupRefs) if (g.status === 'recheck') check(g);
  return h('div', { class: 'field', id: 'fw-group-refs' },
    h('label', { for: 'f-group-ref' }, 'Osallistujien nimimerkit ', h('span', { class: 'muted' }, '(valinnainen)')),
    h('p', { class: 'help' }, 'Lisää nimimerkit yksi kerrallaan. Tuttu nimimerkki yhdistyy osallistujan aiempiin kohtaamisiin, uusi tallentuu kirjauksen mukana. Kaikkia osallistujia ei tarvitse lisätä. Älä käytä oikeita nimiä.'),
    h('div', { class: 'actions client-row' }, input, h('button', { type: 'button', class: 'btn btn-secondary', onclick: add }, 'Lisää')),
    msg, list);
}
async function lookupClient(s) {
  const ref = s.client.ref;
  if (!s.project_id) throw new Error('Valitse ensin hanke. Asiakastunnisteet ovat hankekohtaisia.');
  const r = await api('/clients/lookup', { method: 'POST', body: { ref, project_id: s.project_id, mode: s.client.mode === 'new' ? 'new' : 'existing' } });
  s.client.checkedRef = ref;
  if (s.client.mode === 'new') { s.client.available = r.available; s.client.summary = null; }
  else { s.client.summary = r.found ? r.summary : null; s.client.available = null; s.client.updates = {}; }
  return r;
}

function renderClientSection(s, opts) {
  const c = s.client;
  const body = h('div');
  const services = opts.referralServices || [];

  function modeChange(mode) { c.mode = mode; c.ref = ''; c.generated = false; c.checkedRef = null; c.summary = null; c.available = null; c.updates = {}; draw(); }

  function draw(focusInput) {
    const parts = [];
    if (opts.clientTracking && !s.project_id) {
      parts.push(h('div', { class: 'field', id: 'fw-client' }, h('div', { class: 'label' }, 'Asiakkaan tunniste'),
        h('p', { class: 'help' }, 'Valitse ensin hanke. Asiakastunnisteet ovat hankekohtaisia.')));
    } else if (opts.clientTracking) {
      const status = h('div', { class: 'client-status' + (c.mode === 'new' ? ' reserve' : ''), 'aria-live': 'polite' });
      const input = h('input', { type: 'text', id: 'f-client', maxlength: '40', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false',
        enterkeyhint: 'search', class: 'client-input', value: c.ref, placeholder: c.mode === 'new' ? 'esim. Sininen Kettu' : 'nimimerkki',
        oninput: (e) => { c.ref = e.target.value; c.generated = false; if (c.checkedRef !== c.ref) { c.summary = null; c.available = null; drawStatus(); } },
        onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); check(); } },
        // Vain uusi asiakas tarkistetaan automaattisesti; tulos kirjoitetaan varattuun riviin, joten sisältö ei hyppää
        onblur: () => { if (c.mode === 'new' && c.ref && c.checkedRef !== c.ref && normalizeRef(c.ref).length >= 3) check(true); } });
      async function check(quiet) {
        clearFieldError(input);
        if (normalizeRef(c.ref).length < 3) { status.replaceChildren(h('p', { class: 'field-error' }, 'Vähintään 3 kirjainta tai numeroa.')); return; }
        if (sensitiveHit(c.ref)) { status.replaceChildren(h('p', { class: 'field-error' }, 'Älä käytä oikeaa nimeä, henkilötunnusta tai yhteystietoja.')); return; }
        if (!quiet) status.replaceChildren(h('p', { class: 'muted small' }, 'Tarkistetaan…'));
        try { await lookupClient(s); drawStatus(); } catch (ex) { status.replaceChildren(h('p', { class: 'field-error' }, ex.message)); }
      }
      function drawStatus() {
        const out = [];
        if (c.mode === 'existing' && c.checkedRef === c.ref && c.ref) {
          if (!c.summary) {
            const pr = (state.me.projects.find(x => x.id === s.project_id) || {}).name || 'tästä hankkeesta';
            out.push(h('div', { class: 'field-error' }, h('p', null, `Nimimerkkiä ei löydy hankkeesta ${pr}.`),
              h('p', { class: 'small' }, 'Nimimerkit ovat hankekohtaisia: tarkista, että hanke on sama kuin ensimmäisellä kerralla. Tarkista myös kirjoitusasu, tai valitse ”Uusi asiakas”.')));
          }
          else {
            const sm = c.summary;
            out.push(h('div', { class: 'notice ok client-found' }, h('strong', null, '✓ Tunnistettu asiakas'),
              h('span', null, ` · ${fmtNum(sm.encounters)} ${sm.encounters === 1 ? 'aiempi kohtaaminen' : 'aiempaa kohtaamista'} tässä hankkeessa`),
              sm.first_month ? h('span', null, ` · ensimmäinen ${fmtMonth(sm.first_month)}`) : null));
            if (services.length && sm.open_referrals.length) {
              out.push(h('div', { class: 'followups' }, h('div', { class: 'label' }, 'Aiemmat ohjaukset – toteutuiko?'),
                h('p', { class: 'help' }, 'Kysy asiakkaalta, jos tilanne sopii. Jätä ”Ei vielä tietoa”, jos et tiedä.'),
                sm.open_referrals.map(ref => {
                  const name = 'fu-' + ref.id;
                  const opt = (val, label) => h('label', { class: 'opt' }, h('input', { type: 'radio', name, value: val, checked: (c.updates[ref.id] || '') === val,
                    onchange: () => { c.updates[ref.id] = val; } }), h('span', null, label));
                  return h('div', { class: 'followup' }, h('p', null, h('strong', null, ref.service), h('span', { class: 'muted' }, ` · ohjattu ${fmtDate(ref.referred_on)}`)),
                    h('div', { class: 'seg3 segmented' }, opt('toteutui', 'Toteutui'), opt('ei_toteutunut', 'Ei toteutunut'), opt('', 'Ei vielä tietoa')));
                })));
            }
          }
        }
        if (c.mode === 'new' && c.checkedRef === c.ref && c.ref) {
          out.push(c.available ? h('p', { class: 'ok-text' }, '✓ Nimimerkki on vapaa. Se tallentuu, kun tallennat kirjauksen.')
            : h('p', { class: 'field-error' }, 'Nimimerkki on jo toisen asiakkaan käytössä. Valitse toinen tai generoi nimimerkki.'));
        }
        if (c.mode === 'new' && c.generated && c.ref) {
          out.push(h('div', { class: 'notice info' }, h('p', null, 'Kerro nimimerkki asiakkaalle: ', h('strong', { class: 'code-big' }, c.ref)),
            h('p', { class: 'small' }, 'Nimimerkki on käytössä vain tässä hankkeessa. Sitä ei voi hakea järjestelmästä myöhemmin, joten asiakkaan kannattaa painaa se mieleen. Kirjainkoolla, välilyönneillä tai ääkkösillä ei ole väliä.')));
        }
        status.replaceChildren(...out);
      }
      parts.push(h('div', { class: 'field', id: 'fw-client' },
        h('div', { class: 'label', id: 'l-client' }, 'Asiakkaan tunniste'),
        h('div', { class: 'segmented seg3', role: 'radiogroup', 'aria-labelledby': 'l-client' },
          [['none', 'Ei tunnistetta'], ['existing', 'Palaava asiakas'], ['new', 'Uusi asiakas']].map(([v, t]) => h('label', { class: 'opt' },
            h('input', { type: 'radio', name: 'client_mode', value: v, checked: c.mode === v, onchange: () => modeChange(v) }), h('span', null, t)))),
        c.mode === 'none' ? h('p', { class: 'help' }, services.length ? 'Ilman tunnistetta asiakkaan palveluihin ohjautumista ei voi seurata.'
          : 'Ilman tunnistetta kohtaaminen lasketaan täysin anonyymiksi, eikä se sisälly eri henkilöiden määrään.') : [
          h('p', { class: 'help' }, c.mode === 'existing' ? 'Kirjoita asiakkaan nimimerkki tai tunnus. Kirjainkoolla, välilyönneillä, väliviivoilla tai ääkkösillä ei ole väliä.'
            : 'Keksi asiakkaan kanssa nimimerkki ja kirjoita se kenttään, tai generoi helposti muistettava nimimerkki. Älä käytä oikeaa nimeä. Nimimerkki tallentuu kirjauksen mukana, kun tallennat lomakkeen.'),
          // Kentän vieressä haku/tarkistus; nimimerkin generointi omana kohtanaan kentän alla
          h('div', { class: 'actions client-row' }, input,
            h('button', { type: 'button', class: 'btn btn-secondary', onclick: () => check() }, c.mode === 'existing' ? 'Hae' : 'Tarkista')),
          c.mode === 'new' ? h('div', { class: 'client-generate' }, h('span', { class: 'muted' }, 'Ei ideaa? '),
            h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: async () => {
              if (!s.project_id) { toast('Valitse ensin hanke.', true); return; }
              try { const r = await api('/clients/generate', { method: 'POST', body: { project_id: s.project_id } }); c.ref = r.code; c.generated = true; c.checkedRef = r.code; c.available = true; draw(); }
              catch (ex) { toast(ex.message, true); } } }, 'Generoi nimimerkki')) : null,
          status]));
      setTimeout(() => { drawStatus(); if (focusInput) input.focus(); }, 0);
    } else {
      parts.push(h('p', { class: 'help' }, 'Asiakastunnisteet eivät ole käytössä tässä ympäristössä.'));
    }
    if (services.length) {
      parts.push(h('div', { class: 'field', id: 'fw-referrals' },
        h('div', { class: 'label', id: 'l-ref' }, 'Ohjattiinko asiakas palveluun?'),
        h('p', { class: 'help' }, 'Valitse kaikki palvelut, joihin asiakas ohjattiin tai joihin häntä kehotettiin hakeutumaan. Jätä tyhjäksi, jos ohjausta ei tehty.'),
        h('div', { class: 'options checks', role: 'group', 'aria-labelledby': 'l-ref' }, services.map(sv => h('label', { class: 'opt' },
          h('input', { type: 'checkbox', checked: s.referrals.has(sv.id), onchange: (e) => { e.target.checked ? s.referrals.add(sv.id) : s.referrals.delete(sv.id); } }),
          h('span', null, sv.name))))));
    }
    body.replaceChildren(...parts);
  }
  draw();
  return h('section', { class: 'card section' },
    h('div', { class: 'section-title' }, h('h2', null, services.length ? 'Asiakkaan tunniste ja palveluohjaus' : 'Asiakkaan tunniste')),
    h('details', { class: 'define' }, h('summary', null, 'Miksi tunniste ja miten se suojataan?'),
      h('p', null, (services.length ? 'Tunnisteella voidaan seurata, ohjautuuko asiakas palveluihin.'
        : 'Tunnisteella lasketaan, montako eri asiakasta hankkeessa kohdataan, ja tunnistetaan palaavat asiakkaat.') + ' Tunniste on hankekohtainen: sama nimimerkki voi olla eri hankkeissa eri asiakkaalla, eikä hankkeiden tietoja yhdistetä.'),
      h('p', null, 'Tunnistetta ei tallenneta selväkielisenä: järjestelmään jää vain salattu tiiviste, josta tunnistetta ei voi palauttaa. Tunniste ei näy kirjauksissa, raporteissa eikä Excel-viennissä.')),
    body);
}

// Kenttäkohtainen virhe: korostus, viesti kentän alle, vieritys ja fokus.
function clearFieldErrors(root) {
  root.querySelectorAll('.field.has-error').forEach(f => f.classList.remove('has-error'));
  root.querySelectorAll('.field-error').forEach(e => e.remove());
}
function clearFieldError(target) {
  const f = target && target.closest && target.closest('.field.has-error');
  if (f) { f.classList.remove('has-error'); const e = f.querySelector('.field-error'); if (e) e.remove(); }
}
function showFieldError(fieldId, msg, fallbackBox) {
  const f = document.getElementById(fieldId);
  if (!f) { fallbackBox.textContent = msg; fallbackBox.hidden = false; fallbackBox.scrollIntoView({ behavior: 'smooth', block: 'center' }); return; }
  f.classList.add('has-error');
  const label = f.querySelector('.label, label');
  const err = h('p', { class: 'field-error', role: 'alert' }, msg);
  if (label) label.after(err); else f.prepend(err);
  f.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const input = f.querySelector('input:not([type=hidden]), select, textarea');
  if (input) setTimeout(() => input.focus({ preventScroll: true }), 350);
}

// Hankkeen teemaväri: asetetaan CSS-muuttujina (--pc1, --pc2); kahden värin hankkeessa raita on kaksivärinen
const projectColors = (p) => (p && p.color ? String(p.color).split(',') : []);
function paintProject(el, p) {
  const [c1, c2] = projectColors(p);
  if (!c1) return el;
  el.style.setProperty('--pc1', c1); el.style.setProperty('--pc2', c2 || c1);
  el.classList.add('has-pc');
  return el;
}
const projectDot = (p) => paintProject(h('span', { class: 'pdot', 'aria-hidden': 'true' }), p);
const BRAND_SWATCHES = [['#0037d3', 'Sininen'], ['#00a0f4', 'Vaaleansininen'], ['#008900', 'Vihreä'], ['#00ea00', 'Kirkkaanvihreä'],
  ['#ffe000', 'Keltainen'], ['#a437b8', 'Violetti'], ['#000000', 'Musta'], ['#919396', 'Harmaa']];

// Täydennysehdotukset tekstikenttään (ARIA-combobox). Haku alkaa 2 merkistä.
// Vain kadun nimi (sama sääntö kuin palvelimella, src/streets.js): talonumero ja tarkennukset pois
function streetOnly(value) {
  let t = String(value || '').replace(/\s+/g, ' ').trim();
  t = t.split(/[,;(/]/)[0].trim();
  const out = [];
  for (const [i, w] of t.split(' ').entries()) {
    if (i === 0 && /^\d+\.$/.test(w)) { out.push(w); continue; }
    if (/^\d/.test(w)) break;
    const m = w.match(/^(\D+?)\d/);
    if (m) { out.push(m[1]); break; }
    out.push(w);
  }
  return out.join(' ').replace(/[\s.,:;-]+$/, '').trim();
}

let suggestSeq = 0;
function attachSuggest(input, q, answers, set) {
  const listId = 'sg-' + q.key + '-' + (++suggestSeq);
  const list = h('ul', { class: 'suggest-list', id: listId, role: 'listbox', hidden: true, 'aria-label': 'Ehdotukset' });
  // Kadunnimet tulevat osin DVV:n avoimesta osoiteaineistosta: lähdemerkintä listan alle (CC BY 4.0)
  const attr = q.key === 'kadunnimi' ? h('p', { class: 'suggest-attr' }, 'Kadunnimet: Digi- ja väestötietovirasto') : null;
  const pop = h('div', { class: 'suggest-pop', hidden: true }, list, attr);
  Object.assign(input, { autocomplete: 'off' });
  input.setAttribute('role', 'combobox'); input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-expanded', 'false'); input.setAttribute('aria-controls', listId);
  input.setAttribute('autocapitalize', 'words'); input.setAttribute('spellcheck', 'false');
  let items = [], active = -1, timer = null, seq = 0;
  const cache = new Map();
  const close = () => { list.hidden = true; pop.hidden = true; input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); active = -1; };
  const choose = (v) => { input.value = v; set(v); close(); input.dispatchEvent(new Event('change', { bubbles: true })); };
  const mark = (v, typed) => {
    const i = v.toLocaleLowerCase('fi').indexOf(typed.toLocaleLowerCase('fi'));
    return i < 0 ? v : [v.slice(0, i), h('strong', null, v.slice(i, i + typed.length)), v.slice(i + typed.length)];
  };
  const draw = (typed) => {
    list.replaceChildren(...items.map((v, i) => h('li', { id: `${listId}-${i}`, role: 'option', class: i === active ? 'active' : null, 'aria-selected': i === active ? 'true' : 'false',
      onmousedown: (e) => e.preventDefault(), onclick: () => choose(v) }, mark(v, typed))));
    const open = items.length > 0;
    list.hidden = !open; pop.hidden = !open; input.setAttribute('aria-expanded', String(open));
    if (active >= 0) input.setAttribute('aria-activedescendant', `${listId}-${active}`); else input.removeAttribute('aria-activedescendant');
  };
  const load = async () => {
    const typed = input.value.trim();
    if (typed.length < 2) { items = []; close(); return; }
    const params = new URLSearchParams({ key: q.key, q: typed });
    if (q.key !== 'kaupunki' && answers.kaupunki) params.set('kaupunki', answers.kaupunki);
    const ck = params.toString(); const my = ++seq;
    let r = cache.get(ck);
    if (!r) { try { r = (await api('/suggest?' + ck)).items; cache.set(ck, r); } catch { r = []; } }
    if (my !== seq || document.activeElement !== input) return;
    // Ei ehdoteta pelkkää jo kirjoitettua arvoa
    items = r.filter(v => v.toLocaleLowerCase('fi') !== typed.toLocaleLowerCase('fi')); active = -1; draw(typed);
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(load, 150); });
  input.addEventListener('focus', () => {
    if (q.key === 'kadunnimi') input.placeholder = answers.kaupunki ? '' : 'Valitse ensin kaupunki, niin saat katuehdotukset';
    if (input.value.trim().length >= 2) load();
  });
  input.addEventListener('blur', () => setTimeout(close, 120));
  let note = null;
  if (q.key === 'kadunnimi') {
    // Talonumero ja tarkemmat tiedot poistetaan heti, kun kentästä poistutaan
    note = h('p', { class: 'help help-below', hidden: true, role: 'status' });
    input.addEventListener('change', () => {
      const cleaned = streetOnly(input.value);
      if (cleaned !== input.value.trim()) {
        input.value = cleaned; set(cleaned);
        note.textContent = 'Talonumero ja tarkemmat tiedot poistettiin. Tallennetaan vain kadun nimi.'; note.hidden = false;
      } else note.hidden = true;
    });
  }
  input.addEventListener('keydown', (e) => {
    if (list.hidden) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % items.length; draw(input.value.trim()); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % items.length; draw(input.value.trim()); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(items[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  return h('div', { class: 'suggest' }, input, pop, note);
}

function renderQuestion(q, answers) {
  const id = 'q-' + q.key;
  const label = h(['choice', 'multichoice', 'rating'].includes(q.type) ? 'div' : 'label', { for: id, class: 'label', id: id + '-l' },
    q.label, q.required ? h('span', { class: 'req' }, '*') : null);
  const help = q.help ? h('p', { class: 'help' }, q.help) : null;
  let control;
  const set = (v) => { answers[q.key] = v; };

  switch (q.type) {
    case 'text': case 'textarea': {
      const warn = h('div', { class: 'field-warn', hidden: true });
      const attrs = { id, value: answers[q.key] || '', maxlength: q.type === 'text' ? '200' : '4000',
        oninput: (e) => { set(e.target.value); if (q.free_text_warning) { const hit = sensitiveHit(e.target.value); warn.hidden = !hit; if (hit) warn.textContent = `Teksti näyttää ${hit}. Älä kirjaa asiakkaan tunnistetietoja.`; } } };
      const input = q.type === 'text' ? h('input', { type: 'text', ...attrs }) : h('textarea', attrs);
      control = [q.type === 'text' && q.suggest ? attachSuggest(input, q, answers, set) : input, q.free_text_warning ? h('p', { class: 'help small' }, 'Älä kirjaa asiakkaan henkilö-, terveys- tai muita tunnistetietoja.') : null, warn];
      break;
    }
    case 'number':
      control = h('input', { type: 'number', id, class: 'input-narrow', inputmode: 'numeric', step: '1', min: String(q.min_value ?? 0), value: answers[q.key] ?? '', oninput: (e) => set(e.target.value) });
      break;
    case 'date':
      control = h('input', { type: 'date', id, class: 'input-narrow', value: answers[q.key] || '', oninput: (e) => set(e.target.value) });
      break;
    case 'rating': {
      const inputs = [];
      const clear = h('button', { type: 'button', class: 'clear-link', hidden: answers[q.key] == null || q.required,
        onclick: () => { set(null); inputs.forEach(i => { i.checked = false; }); clear.hidden = true; } }, 'Tyhjennä');
      control = [h('div', { class: 'rating', role: 'radiogroup', 'aria-labelledby': id + '-l' },
        q.options.map(o => { const inp = h('input', { type: 'radio', name: id, value: o, checked: String(answers[q.key]) === String(o),
          onchange: () => { set(String(o)); clear.hidden = q.required; } }); inputs.push(inp);
          return h('label', { class: 'opt' }, inp, h('span', null, o)); }), clear),
        h('div', { class: 'rating-legend' }, h('span', null, '1 = ei lainkaan hyötyä'), h('span', null, '5 = erittäin hyödyllinen'))];
      break;
    }
    case 'choice': {
      const inputs = [];
      const clear = h('button', { type: 'button', class: 'clear-link', hidden: !answers[q.key] || q.required,
        onclick: () => { set(null); inputs.forEach(i => { i.checked = false; }); clear.hidden = true; } }, 'Tyhjennä valinta');
      control = [h('div', { class: 'options', role: 'radiogroup', 'aria-labelledby': id + '-l' },
        q.options.map(o => { const inp = h('input', { type: 'radio', name: id, value: o, checked: answers[q.key] === o,
          onchange: () => { set(o); clear.hidden = q.required; } }); inputs.push(inp);
          return h('label', { class: 'opt' }, inp, h('span', null, o)); })), clear];
      break;
    }
    case 'multichoice': {
      const cur = new Set(Array.isArray(answers[q.key]) ? answers[q.key] : []);
      control = h('div', { class: 'options', role: 'group', 'aria-labelledby': id + '-l' },
        q.options.map(o => h('label', { class: 'opt' },
          h('input', { type: 'checkbox', value: o, checked: cur.has(o), onchange: (e) => { e.target.checked ? cur.add(o) : cur.delete(o); set([...cur]); } }),
          h('span', null, o))));
      break;
    }
  }
  return h('div', { class: 'field', id: 'fw-' + q.key }, label, help, control);
}

// ---------------------------------------------------------------------------
// Kirjausten selaus, tarkastelu, korjaus
// ---------------------------------------------------------------------------
const listState = { from: '', to: '', project_id: '', type: '', created_by: '', offset: 0 };

async function viewList() {
  $app.classList.add('container');
  const me = state.me; const p = me.permissions;
  const PAGE = 50;
  let staffSelect = null;
  if (p.staffScope === 'all' || p.staffScope === 'projects') {
    const { rows: staff } = await api('/staff');
    staffSelect = h('select', { id: 'l-user' }, h('option', { value: '' }, 'Kaikki kirjaajat'),
      staff.filter(s => s.rows > 0 || String(s.id) === listState.created_by).map(s => h('option', { value: s.id }, s.name)));
  }
  const tableBox = h('div');
  const stats = h('div', { class: 'stats' });
  const pager = h('div', { class: 'pager' });

  const f = (key, el) => { el.value = listState[key]; el.addEventListener('change', () => { listState[key] = el.value; listState.offset = 0; load(); }); return el; };
  const filters = h('details', { class: 'card filter-card', open: window.matchMedia('(min-width: 641px)').matches ? true : null },
    h('summary', null, 'Rajaa kirjauksia'), h('div', { class: 'filters' },
    h('div', { class: 'field' }, h('label', { for: 'l-from' }, 'Alkaen'), f('from', h('input', { type: 'date', id: 'l-from' }))),
    h('div', { class: 'field' }, h('label', { for: 'l-to' }, 'Päättyen'), f('to', h('input', { type: 'date', id: 'l-to' }))),
    me.projects.length > 1 ? h('div', { class: 'field' }, h('label', { for: 'l-proj' }, 'Hanke'),
      f('project_id', h('select', { id: 'l-proj' }, h('option', { value: '' }, 'Kaikki hankkeet'), me.projects.map(x => h('option', { value: x.id }, x.name))))) : null,
    h('div', { class: 'field' }, h('label', { for: 'l-type' }, 'Tyyppi'),
      f('type', h('select', { id: 'l-type' }, h('option', { value: '' }, 'Kaikki'), recordTypes().map(t => h('option', { value: t.key }, t.label))))),
    staffSelect ? h('div', { class: 'field' }, h('label', { for: 'l-user' }, 'Työntekijä'), f('created_by', staffSelect)) : null,
  ));

  async function load() {
    tableBox.replaceChildren(h('div', { class: 'loading' }, 'Ladataan…'));
    const qs = new URLSearchParams({ limit: PAGE, offset: listState.offset });
    for (const k of ['from', 'to', 'project_id', 'type', 'created_by']) if (listState[k]) qs.set(k, listState[k]);
    const r = await api('/encounters?' + qs);
    stats.replaceChildren(...[
      h('div', { class: 'stat' }, h('b', null, fmtNum(r.totalEncounters)), h('span', null, 'kohtaamista')),
      r.totalReach ? h('div', { class: 'stat' }, h('b', null, fmtNum(r.totalReach)), h('span', null, 'tavoitettua')) : null,
      h('div', { class: 'stat' }, h('b', null, fmtNum(r.total)), h('span', null, 'kirjausta (lomaketallennusta)'))].filter(Boolean));
    if (!r.rows.length) { tableBox.replaceChildren(h('div', { class: 'card empty' }, 'Ei kirjauksia valituilla rajauksilla.')); pager.replaceChildren(); return; }
    tableBox.replaceChildren(h('div', { class: 'table-wrap' }, h('table', { class: 'cards-mobile' },
      h('thead', null, h('tr', null, h('th', null, 'Ajankohta · hanke'), h('th', null, 'Tyyppi'),
        h('th', { class: 'num' }, 'Kohtaamisia'), h('th', { class: 'num' }, 'Henkilöitä'), p.viewScope !== 'own' ? h('th', null, 'Toteuttaja') : null, h('th', null, 'Tallennettu'))),
      h('tbody', null, r.rows.map(row => h('tr', { class: 'clickable', tabindex: '0', onclick: () => go('#/kirjaukset/' + row.id),
        onkeydown: (e) => { if (e.key === 'Enter') go('#/kirjaukset/' + row.id); } },
        h('td', { class: 'cell-title' }, h('strong', null, fmtDate(row.encounter_date)), ' · ', projectDot(me.projects.find(x => x.id === row.project_id)), row.project_name, row.is_test ? [' ', h('span', { class: 'badge grey' }, 'testi')] : null),
        h('td', { 'data-label': 'Tyyppi' }, h('span', { class: 'badge ' + (row.kind === 'ryhma' ? 'blue' : row.kind === 'tavoittaminen' ? 'green' : '') }, typeLabel(row.encounter_type))),
        h('td', { class: 'num', 'data-label': row.kind === 'tavoittaminen' ? 'Tavoitettuja' : 'Kohtaamisia' }, fmtNum(row.encounter_count), row.kind === 'tavoittaminen' ? h('span', { class: 'small muted block' }, 'tavoitettua') : null),
        h('td', { class: 'num', 'data-label': 'Henkilöitä' }, row.person_count == null ? '–' : fmtNum(row.person_count)),
        p.viewScope !== 'own' ? h('td', { 'data-label': 'Toteuttaja' }, isExternalPerformer(row) ? performerLabel(row.performer_type) : (row.performed_by_name || row.created_by_name),
          isExternalPerformer(row) || (row.performed_by && row.performed_by !== row.created_by) ? h('span', { class: 'small muted block' }, `kirjannut ${row.created_by_name}`) : null) : null,
        h('td', { class: 'small muted', 'data-label': 'Tallennettu' }, fmtDateTime(row.created_at), row.updated_at ? h('span', { class: 'badge grey' }, ' korjattu') : null)))))));
    const end = Math.min(listState.offset + PAGE, r.total);
    pager.replaceChildren(h('span', { class: 'small muted' }, `Näytetään ${listState.offset + 1}–${end} / ${r.total}`),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-secondary btn-sm', disabled: listState.offset === 0, onclick: () => { listState.offset -= PAGE; load(); } }, '← Edelliset'),
        h('button', { class: 'btn btn-secondary btn-sm', disabled: end >= r.total, onclick: () => { listState.offset += PAGE; load(); } }, 'Seuraavat →')));
  }

  $app.replaceChildren(
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, p.viewScope === 'own' ? 'Omat kirjaukset' : 'Kirjaukset'),
      h('p', { class: 'muted' }, p.viewScope === 'own' ? 'Näet tekemäsi kirjaukset. Korjaustarpeista ilmoita tiiminvetäjälle.' :
        p.viewScope === 'projects' ? 'Hankkeidesi kaikki kirjaukset.' : 'Kaikkien hankkeiden kirjaukset.')),
      p.exportScope !== 'none' ? h('a', { class: 'btn btn-secondary', href: '#/vienti' }, 'Lataa Excel') : null),
    filters, stats, tableBox, pager);
  await load();
}

async function viewDetail(id) {
  $app.classList.add('container');
  const { encounter: e, questions } = await api('/encounters/' + id);
  const project = state.me.projects.find(p => p.id === e.project_id);
  const showAnswer = (q) => {
    const v = e.answers[q.key];
    if (v == null) return null;
    return [h('dt', null, q.label, !q.active ? h('span', { class: 'badge grey' }, ' poistunut kysymys') : null),
      h('dd', null, Array.isArray(v) ? v.join(', ') : q.type === 'date' ? fmtDate(v) : v)];
  };
  const common = questions.filter(q => q.project_id == null).map(showAnswer).filter(Boolean);
  const own = questions.filter(q => q.project_id != null).map(showAnswer).filter(Boolean);

  const delBtn = e.canDelete ? h('button', { class: 'btn btn-danger', type: 'button', onclick: async (ev) => {
    const b = ev.currentTarget;
    if (!b.classList.contains('confirming')) { b.classList.add('confirming'); b.textContent = 'Vahvista poisto'; setTimeout(() => { b.classList.remove('confirming'); b.textContent = 'Poista kirjaus'; }, 4000); return; }
    try { await api('/encounters/' + e.id, { method: 'DELETE' }); toast('Kirjaus poistettu.'); go('#/kirjaukset'); } catch (ex) { toast(ex.message, true); }
  } }, 'Poista kirjaus') : null;

  $app.replaceChildren(h('div', { class: 'narrow' },
    h('p', null, h('a', { href: '#/kirjaukset' }, '← Takaisin kirjauksiin')),
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, `${fmtDate(e.encounter_date)} · ${project ? project.name : ''}`),
      h('p', { class: 'muted small' }, `Tunniste ${e.id}`)),
      h('div', { class: 'actions' }, e.canEdit ? h('a', { class: 'btn btn-primary', href: `#/kirjaukset/${e.id}/muokkaa` }, 'Korjaa') : null, delBtn)),
    h('div', { class: 'card' }, h('h2', null, 'Perustiedot'), h('dl', { class: 'kv' },
      h('dt', null, 'Tyyppi'), h('dd', null, typeLabel(e.encounter_type)),
      h('dt', null, countLabel(recordType(e.encounter_type) || { kind: e.kind })), h('dd', null, fmtNum(e.encounter_count)),
      e.kind === 'ryhma' ? [h('dt', null, 'Eri osallistujien määrä'), h('dd', null, e.person_count == null ? 'Ei tiedossa' : fmtNum(e.person_count))] : null,
      e.kind === 'yksilo' ? [h('dt', null, 'Asiakkaan tunniste'), h('dd', null, e.client_linked ? 'Tunnistettu asiakas (tunniste suojattu)' : 'Ei tunnistetta')] : null,
      e.kind === 'ryhma' && e.group_clients ? [h('dt', null, 'Osallistujien nimimerkit'), h('dd', null, `${fmtNum(e.group_clients)} tunnistettua osallistujaa (tunnisteet suojattu)`)] : null,
      e.referrals && e.referrals.length ? [h('dt', null, 'Ohjattu palveluun'), h('dd', null, e.referrals.map(r => h('div', null, r.service, ' ', referralBadge(r.status))))] : null,
      e.referral_updates && e.referral_updates.length ? [h('dt', null, 'Kuitatut ohjaukset'), h('dd', null, e.referral_updates.map(r => h('div', null, `${r.service} (ohjattu ${fmtDate(r.referred_on)}) `, referralBadge(r.status))))] : null,
      h('dt', null, 'Kohtaamisen toteutti'), h('dd', null, isExternalPerformer(e) ? performerLabel(e.performer_type) : (e.performed_by_name || '–')),
      h('dt', null, 'Toteuttajan rooli'), h('dd', null, e.recorder_role),
      h('dt', null, 'Kirjaaja'), h('dd', null, e.created_by_name || '–'),
      h('dt', null, 'Tallennettu'), h('dd', null, fmtDateTime(e.created_at)),
      e.updated_at ? [h('dt', null, 'Korjattu'), h('dd', null, fmtDateTime(e.updated_at))] : null)),
    common.length ? h('div', { class: 'card' }, h('h2', null, 'Yhteiset kysymykset'), h('dl', { class: 'kv' }, common)) : null,
    own.length ? h('div', { class: 'card' }, h('h2', null, 'Hankekohtaiset kysymykset'), h('dl', { class: 'kv' }, own)) : null,
  ));
}

const REF_STATUS = { avoin: ['Avoin', 'blue'], toteutui: ['Toteutui', 'green'], ei_toteutunut: ['Ei toteutunut', 'red'], ei_seurattavissa: ['Ei seurattavissa', 'grey'] };
const referralBadge = (st) => h('span', { class: 'badge ' + (REF_STATUS[st] || ['', ''])[1] }, (REF_STATUS[st] || [st])[0]);

async function viewEdit(id) {
  const [{ encounter: e }, { questions, members }] = await Promise.all([api('/encounters/' + id), loadForm()]);
  if (!e.canEdit) return go('#/kirjaukset/' + id);
  renderEncounterForm({ questions, members, initial: e, title: 'Korjaa kirjausta', submitLabel: 'Tallenna korjaukset',
    onCancel: () => go('#/kirjaukset/' + id),
    onSubmit: async (payload) => { await api('/encounters/' + id, { method: 'PUT', body: payload }); toast('Korjaukset tallennettu.'); go('#/kirjaukset/' + id); } });
}

// ---------------------------------------------------------------------------
// Työntekijäkohtainen seuranta
// ---------------------------------------------------------------------------
const staffState = { from: '', to: '', project_id: '', sort: 'encounters', dir: -1 };
const fmtAvg = (v) => (v == null ? '–' : Number(v).toLocaleString('fi-FI', { minimumFractionDigits: 1, maximumFractionDigits: 1 }));
const fmtMonth = (m) => { const [y, mm] = m.split('-'); return ['tammi', 'helmi', 'maalis', 'huhti', 'touko', 'kesä', 'heinä', 'elo', 'syys', 'loka', 'marras', 'joulu'][+mm - 1] + ' ' + y.slice(2); };
const roleBadge = (u) => [h('span', { class: 'badge blue' }, state.me.roles[u.role] || u.role),
  u.is_test ? [' ', h('span', { class: 'badge grey' }, 'testi')] : null, !u.active && !u.is_test ? [' ', h('span', { class: 'badge grey' }, 'suljettu')] : null];

function staffFilterBar(onChange, st = staffState) {
  const staffState = st;
  if (!staffState.from) { staffState.from = state.me.today.slice(0, 4) + '-01-01'; staffState.to = state.me.today; }
  const f = (key, el) => { el.value = staffState[key]; el.addEventListener('change', () => { staffState[key] = el.value; onChange(); }); return el; };
  const presets = [['Tämä vuosi', () => [state.me.today.slice(0, 4) + '-01-01', state.me.today]],
    ['30 pv', () => [isoDaysAgo(29), state.me.today]], ['Tämä kk', () => [state.me.today.slice(0, 8) + '01', state.me.today]]];
  const fromEl = f('from', h('input', { type: 'date', id: 's-from' })), toEl = f('to', h('input', { type: 'date', id: 's-to' }));
  return h('div', { class: 'card' }, h('div', { class: 'filters' },
    h('div', { class: 'field' }, h('label', { for: 's-from' }, 'Alkaen'), fromEl),
    h('div', { class: 'field' }, h('label', { for: 's-to' }, 'Päättyen'), toEl),
    (() => {
      // Työntekijät-näkymässä kaikki hankkeet (säätiöläisten luvut kaikista hankkeista), asiakaspoluissa omat
      const list = st === recState ? (state.me.dashProjects || state.me.projects)
        : st !== pathState && (state.me.staffProjects || []).length ? state.me.staffProjects : state.me.projects;
      return list.length > 1 ? h('div', { class: 'field' }, h('label', { for: 's-proj' }, 'Hanke'),
        f('project_id', h('select', { id: 's-proj' }, h('option', { value: '' }, 'Kaikki hankkeet'), list.map(x => h('option', { value: x.id }, x.name))))) : null;
    })()),
    h('div', { class: 'actions presets' }, presets.map(([label, fn]) => h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => {
      [staffState.from, staffState.to] = fn(); fromEl.value = staffState.from; toEl.value = staffState.to; onChange(); } }, label))));
}
// Tämä päivä: palvelimen päivä (Suomen aika). Jos sovellus on ollut auki yön yli, käytetään laitteen
// päivää, kun se on tasan päivän palvelimen päivää edellä (estää silti laitteen väärän kellon tulevat päivät).
function todayIso() {
  const d = new Date(); const dev = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const t = new Date(state.me.today + 'T12:00:00'); t.setDate(t.getDate() + 1);
  return dev === t.toISOString().slice(0, 10) ? dev : state.me.today;
}
function isoDaysAgo(n) { const d = new Date(state.me.today + 'T12:00:00'); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10); }
function staffQuery() {
  const q = new URLSearchParams();
  for (const k of ['from', 'to', 'project_id']) if (staffState[k]) q.set(k, staffState[k]);
  return q.toString();
}

async function viewStaff() {
  const p = state.me.permissions;
  const box = h('div');
  const COLS = [
    ['name', 'Työntekijä', false], ['encounters', 'Kohtaamisia', true], ['rows', 'Kirjauksia', true], ['yksilo_rows', 'Yksilö', true],
    ['ryhma_rows', 'Ryhmiä', true], ['active_days', 'Aktiivipäiviä', true], ['per_day', 'Kohtaamisia / aktiivipäivä', true],
    ['worker_rating', 'Työntekijän arvio ka.', true], ['client_rating', 'Asiakkaan arvio ka.', true], ['last_date', 'Viimeisin kohtaaminen', false],
  ];
  async function load() {
    box.replaceChildren(h('div', { class: 'loading' }, 'Ladataan…'));
    const { rows, totals, others, ownOnly } = await api('/staff?' + staffQuery());
    rows.forEach(r => { r.per_day = r.active_days ? r.encounters / r.active_days : null; });
    const sorted = [...rows].sort((a, b) => {
      const k = staffState.sort; const va = a[k], vb = b[k];
      if (va == null && vb == null) return 0; if (va == null) return 1; if (vb == null) return -1;
      return (typeof va === 'string' ? va.localeCompare(vb, 'fi') : va - vb) * staffState.dir;
    });
    const noRecords = rows.filter(r => r.rows === 0).length;
    const own = ownOnly ? (rows.find(r => r.id === state.me.user.id) || { encounters: 0, rows: 0 }) : null;
    box.replaceChildren(
      ownOnly ? h('div', { class: 'stats' },
        h('div', { class: 'stat' }, h('b', null, fmtNum(own.encounters)), h('span', null, 'omaa kohtaamista'), h('small', null, `${fmtNum(own.rows)} kirjausta`)),
        h('div', { class: 'stat' }, h('b', null, fmtNum(others.encounters)), h('span', null, 'tuntityöntekijöiden kohtaamista'), h('small', null, `hankkeissasi · ${fmtNum(others.rows)} kirjausta · ${fmtNum(others.staff)} kirjaajaa`)),
        h('div', { class: 'stat' }, h('b', null, fmtNum(totals.encounters)), h('span', null, 'kohtaamista yhteensä'), h('small', null, `${fmtNum(totals.rows)} kirjausta · ${fmtNum(totals.staff)} kirjaajaa`))) :
      h('div', { class: 'stats' },
        h('div', { class: 'stat' }, h('b', null, fmtNum(totals.encounters)), h('span', null, 'kohtaamista')),
        h('div', { class: 'stat' }, h('b', null, fmtNum(totals.rows)), h('span', null, 'kirjausta')),
        h('div', { class: 'stat' }, h('b', null, fmtNum(rows.length - noRecords)), h('span', null, `kirjaajaa${noRecords ? ` · ${noRecords} ilman kirjauksia` : ''}`))),
      !rows.length ? h('div', { class: 'card empty' }, 'Ei työntekijöitä valituilla rajauksilla.') :
      h('div', { class: 'table-wrap' }, h('table', { class: 'cards-mobile staff-table' },
        h('thead', null, h('tr', null, COLS.map(([k, label, num]) => h('th', { class: num ? 'num' : null, 'aria-sort': staffState.sort === k ? (staffState.dir > 0 ? 'ascending' : 'descending') : null },
          h('button', { type: 'button', class: 'sort-btn' + (staffState.sort === k ? ' active' : ''), onclick: () => {
            if (staffState.sort === k) staffState.dir *= -1; else { staffState.sort = k; staffState.dir = num ? -1 : 1; } load(); } },
            label, staffState.sort === k ? (staffState.dir > 0 ? ' ▲' : ' ▼') : ''))))),
        h('tbody', null, sorted.map(r => h('tr', { class: 'clickable' + (r.rows ? '' : ' dim'), tabindex: '0', onclick: () => go('#/tyontekijat/' + r.id),
          onkeydown: (e) => { if (e.key === 'Enter') go('#/tyontekijat/' + r.id); } },
          h('td', { class: 'cell-title' }, h('strong', null, r.name), ' ', roleBadge(r)),
          h('td', { class: 'num', 'data-label': 'Kohtaamisia' }, h('strong', null, fmtNum(r.encounters))),
          h('td', { class: 'num', 'data-label': 'Kirjauksia' }, fmtNum(r.rows)),
          h('td', { class: 'num hide-m', 'data-label': 'Yksilö' }, fmtNum(r.yksilo_rows)),
          h('td', { class: 'num hide-m', 'data-label': 'Ryhmiä' }, fmtNum(r.ryhma_rows)),
          h('td', { class: 'num', 'data-label': 'Aktiivipäiviä' }, fmtNum(r.active_days)),
          h('td', { class: 'num hide-m', 'data-label': 'Kohtaamisia / aktiivipäivä' }, fmtAvg(r.per_day)),
          h('td', { class: 'num', 'data-label': 'Työntekijän arvio ka.' }, fmtAvg(r.worker_rating)),
          h('td', { class: 'num', 'data-label': 'Asiakkaan arvio ka.' }, r.client_rating == null ? '–' : `${fmtAvg(r.client_rating)} (${r.client_rating_n})`),
          h('td', { 'data-label': 'Viimeisin kohtaaminen' }, r.last_date ? fmtDate(r.last_date) : h('span', { class: 'muted' }, 'ei kirjauksia'))))))));
  }
  $app.replaceChildren(
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Työntekijät'),
      h('p', { class: 'muted' }, p.staffScope === 'all' ? 'Kirjaukset työntekijöittäin kaikista hankkeista.'
        : p.staffScope === 'own' ? 'Säätiön työntekijöiden kirjaukset kaikista hankkeista. Tuntityöntekijöistä näytetään vain hankkeidesi yhteismäärät.'
        : 'Säätiön työntekijöiden kirjaukset kaikista hankkeista sekä hankkeidesi tuntityöntekijät.'))),
    staffFilterBar(load), box);
  await load();
}

async function viewStaffDetail(id) {
  const box = h('div');
  const head = h('div');
  async function load() {
    box.replaceChildren(h('div', { class: 'loading' }, 'Ladataan…'));
    const d = await api(`/staff/${id}?` + staffQuery());
    const k = d.kpi;
    head.replaceChildren(h('p', null, h('a', { href: '#/tyontekijat' }, state.me.permissions.staffScope === 'own' ? '← Työntekijät' : '← Kaikki työntekijät')),
      h('div', { class: 'page-head' }, h('div', null, h('h1', null, d.user.name), h('p', { class: 'muted' }, roleBadge(d.user), ' ', d.user.recorder_role)),
        (['all', 'projects'].includes(state.me.permissions.viewScope) || (state.me.permissions.viewScope === 'own' && Number(id) === state.me.user.id)) ? h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => {
          Object.assign(listState, { from: staffState.from, to: staffState.to, project_id: staffState.project_id, type: '', created_by: String(id), offset: 0 });
          go('#/kirjaukset'); } }, 'Näytä kirjaukset') : null));
    if (!k.rows) { box.replaceChildren(h('div', { class: 'card empty' }, 'Ei kirjauksia valitulla aikavälillä.')); return; }
    const tile = (v, label, sub) => h('div', { class: 'stat' }, h('b', null, v), h('span', null, label), sub ? h('small', null, sub) : null);
    box.replaceChildren(
      h('div', { class: 'stats stats-grid' },
        tile(fmtNum(k.encounters), 'kohtaamista', `${fmtNum(k.rows)} kirjausta`),
        tile(fmtNum(k.active_days), 'aktiivipäivää', `${fmtAvg(k.encounters / k.active_days)} kohtaamista / päivä`),
        tile(fmtNum(k.yksilo_rows), 'yksilökohtaamista', k.distinct_pseudonyms ? `${fmtNum(k.distinct_pseudonyms)} eri tunnistettua asiakasta` : null),
        tile(fmtNum(k.ryhma_rows), 'ryhmää', k.ryhma_rows ? `${fmtNum(k.ryhma_encounters)} kohtaamista, ${fmtNum(k.ryhma_persons)} osallistujaa` : null),
        tile(fmtAvg(k.worker_rating), 'oma arvio hyödystä ka.', 'asteikko 1–5'),
        tile(fmtAvg(k.client_rating), 'asiakkaan arvio ka.', k.client_rating_n ? `${fmtNum(k.client_rating_n)} arviota` : 'ei arvioita'),
        tile(k.avg_delay_days == null ? '–' : fmtAvg(Math.max(0, k.avg_delay_days)), 'pv kirjausviive ka.', 'kohtaamisesta tallennukseen'),
        tile(fmtDate(k.last_date), 'viimeisin kohtaaminen', `ensimmäinen ${fmtDate(k.first_date)}`)),
      h('div', { class: 'card' }, h('h2', null, 'Kohtaamiset kuukausittain'), monthChart(fillMonths(d.monthly, staffState.from || k.first_date, staffState.to || k.last_date))),
      h('div', { class: 'grid-2' },
        h('div', { class: 'card' }, h('h2', null, 'Hankkeittain'), hBars(d.byProject.map(x => ({ label: x.name, value: x.encounters, sub: `${fmtNum(x.rows)} kirjausta` })))),
        h('div', { class: 'card' }, h('h2', null, 'Kohtaamisen sijainti'), d.byLocation.length ? hBars(d.byLocation.map(x => ({ label: x.name, value: x.encounters, sub: `${fmtNum(x.rows)} kirjausta` }))) : h('p', { class: 'muted' }, 'Ei tietoa.')),
        h('div', { class: 'card' }, h('h2', null, 'Oma arvio kohtaamisen hyödystä'),
          hBars([1, 2, 3, 4, 5].map(v => ({ label: String(v), value: (d.workerRatings.find(r => Number(r.rating) === v) || { n: 0 }).n, sub: 'kirjausta' })), { keepOrder: true, unit: 'kirjausta', compact: true }))));
  }
  $app.replaceChildren(head, staffFilterBar(load), box);
  await load();
}

// Täydentää puuttuvat kuukaudet nollilla (enintään 36 kk)
function fillMonths(rows, from, to) {
  const map = new Map(rows.map(r => [r.month, r]));
  const out = []; let [y, m] = from.slice(0, 7).split('-').map(Number); const end = to.slice(0, 7);
  for (let i = 0; i < 36; i++) {
    const key = `${y}-${String(m).padStart(2, '0')}`;
    out.push(map.get(key) || { month: key, rows: 0, encounters: 0, yksilo: 0, ryhma: 0 });
    if (key >= end) break; m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

// Pylväskaavio (yksi sarja), SVG + hover-tooltip + taulukkonäkymä
function monthChart(data) {
  const NS = 'http://www.w3.org/2000/svg';
  const s = (tag, attrs) => { const el = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v); return el; };
  const narrow = window.matchMedia('(max-width: 640px)').matches;
  const W = narrow ? 340 : 720, H = narrow ? 200 : 240, L = narrow ? 30 : 40, R = 6, T = 12, B = 26;
  const max = Math.max(1, ...data.map(d => d.encounters));
  const step = niceStep(max); const top = Math.ceil(max / step) * step;
  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart', role: 'img', 'aria-label': 'Kohtaamiset kuukausittain' });
  const y = (v) => T + (H - T - B) * (1 - v / top);
  for (let v = 0; v <= top; v += step) {
    svg.append(s('line', { x1: L, x2: W - R, y1: y(v), y2: y(v), class: v === 0 ? 'axis' : 'grid' }));
    const t = s('text', { x: L - 6, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' }); t.textContent = fmtNum(v); svg.append(t);
  }
  const bw = (W - L - R) / data.length; const barW = Math.min(36, bw * 0.62);
  const tip = h('div', { class: 'chart-tip', hidden: true });
  const labelEvery = Math.max(1, Math.ceil(data.length / (narrow ? 4 : 8)));
  data.forEach((d, i) => {
    const cx = L + bw * i + bw / 2; const yy = y(d.encounters); const hgt = H - B - yy;
    if (d.encounters > 0) {
      const r = Math.min(4, barW / 2, hgt);
      svg.append(s('path', { class: 'bar', d: `M${cx - barW / 2},${H - B} V${yy + r} Q${cx - barW / 2},${yy} ${cx - barW / 2 + r},${yy} H${cx + barW / 2 - r} Q${cx + barW / 2},${yy} ${cx + barW / 2},${yy + r} V${H - B} Z` }));
    }
    if (i % labelEvery === 0) { const t = s('text', { x: cx, y: H - 8, class: 'tick', 'text-anchor': 'middle' }); t.textContent = fmtMonth(d.month); svg.append(t); }
    const hit = s('rect', { x: L + bw * i, y: T, width: bw, height: H - T - B, class: 'hit', tabindex: '0' });
    const show = () => {
      tip.replaceChildren(h('strong', null, fmtMonth(d.month)), h('div', null, `${fmtNum(d.encounters)} kohtaamista`),
        h('div', { class: 'muted' }, `${fmtNum(d.rows)} kirjausta · yksilö ${fmtNum(d.yksilo)} · ryhmä ${fmtNum(d.ryhma)}`));
      tip.hidden = false; tip.style.left = `${(cx / W) * 100}%`; tip.style.top = `${(yy / H) * 100}%`;
      hit.classList.add('on');
    };
    const hide = () => { tip.hidden = true; hit.classList.remove('on'); };
    hit.addEventListener('mouseenter', show); hit.addEventListener('focus', show);
    hit.addEventListener('mouseleave', hide); hit.addEventListener('blur', hide);
    hit.addEventListener('touchstart', show, { passive: true });
    svg.append(hit);
  });
  const table = h('details', { class: 'chart-table' }, h('summary', null, 'Näytä taulukkona'),
    h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, h('tr', null, h('th', null, 'Kuukausi'), h('th', { class: 'num' }, 'Kohtaamisia'),
      h('th', { class: 'num' }, 'Kirjauksia'), h('th', { class: 'num' }, 'Yksilö'), h('th', { class: 'num' }, 'Ryhmä'))),
      h('tbody', null, data.map(d => h('tr', null, h('td', null, fmtMonth(d.month)), h('td', { class: 'num' }, fmtNum(d.encounters)),
        h('td', { class: 'num' }, fmtNum(d.rows)), h('td', { class: 'num' }, fmtNum(d.yksilo)), h('td', { class: 'num' }, fmtNum(d.ryhma))))))));
  return h('div', null, h('div', { class: 'chart-wrap' }, svg, tip), table);
}
function niceStep(max) { const raw = max / 4; const p = 10 ** Math.floor(Math.log10(raw)); const n = raw / p; return Math.max(1, (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p); }

// Vaakapylväät HTML:nä (yksi sarja, arvo tekstinä)
// Monivalintapudotusvalikko: painike näyttää valinnat, paneelissa valintaruudut. Valinta päivittää heti;
// paneeli pysyy auki, vaikka näkymä piirretään uudelleen (msOpen muistaa avoimen valikon).
let msOpen = null;
function multiSelect({ id, label, options, selected, onChange }) {
  const sel = new Set(selected.filter(v => options.includes(v)));
  const summary = () => (!sel.size ? 'Kaikki' : sel.size <= 2 ? options.filter(o => sel.has(o)).join(', ') : `${sel.size} valittu`);
  const btnText = h('span', { class: 'ms-text' }, summary());
  const btn = h('button', { type: 'button', class: 'ms-btn', id, 'aria-haspopup': 'true', 'aria-expanded': 'false', 'aria-controls': id + '-panel' }, btnText);
  const panel = h('div', { class: 'ms-panel', id: id + '-panel', role: 'group', 'aria-label': label, hidden: true },
    options.map((o, i) => {
      const el = h('input', { type: 'checkbox', checked: sel.has(o), 'data-i': i });
      el.addEventListener('change', () => { el.checked ? sel.add(o) : sel.delete(o); btnText.textContent = summary(); msOpen = { id, focus: i }; onChange(options.filter(x => sel.has(x))); });
      return h('label', { class: 'ms-opt' }, el, h('span', null, o));
    }),
    h('button', { type: 'button', class: 'btn btn-link btn-sm ms-clear', hidden: !sel.size, onclick: () => { sel.clear(); msOpen = { id, focus: 0 }; onChange([]); } }, 'Tyhjennä'));
  const wrap = h('div', { class: 'field ms' + (sel.size ? ' ms-active' : '') }, h('label', { for: id }, label), h('div', { class: 'ms-box' }, btn, panel));
  const open = (on) => { panel.hidden = !on; btn.setAttribute('aria-expanded', String(on)); msOpen = on ? { id } : (msOpen && msOpen.id === id ? null : msOpen); };
  btn.addEventListener('click', () => open(panel.hidden));
  wrap.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) { open(false); btn.focus(); } });
  // Uudelleenpiirron jälkeen avoin valikko pysyy auki ja kohdistus palaa samaan valintaan
  if (msOpen && msOpen.id === id) {
    panel.hidden = false; btn.setAttribute('aria-expanded', 'true');
    if (msOpen.focus != null) setTimeout(() => { const el = panel.querySelector(`input[data-i="${msOpen && msOpen.focus}"]`) || panel.querySelector('input'); if (el) el.focus(); }, 0);
  }
  return wrap;
}
// Valikko sulkeutuu, kun napautetaan muualle
document.addEventListener('pointerdown', (e) => {
  if (!msOpen) return;
  const box = document.getElementById(msOpen.id); if (!box) { msOpen = null; return; }
  if (!box.closest('.ms-box').contains(e.target)) { const panel = document.getElementById(msOpen.id + '-panel'); if (panel) panel.hidden = true; box.setAttribute('aria-expanded', 'false'); msOpen = null; }
});

function hBars(items, opts = {}) {
  const max = Math.max(1, ...items.map(i => i.value));
  // opts.onPick: rivit ovat painikkeita (esim. paikkakunnan valinta rajaukseksi)
  return h('div', { class: 'hbars' + (opts.compact ? ' compact' : '') + (opts.onPick ? ' pickable' : '') + (opts.tone ? ' tone-' + opts.tone : '') }, items.map(i => h(opts.onPick ? 'button' : 'div', {
    class: 'hbar' + (i.active ? ' active' : ''), type: opts.onPick ? 'button' : null, 'aria-pressed': opts.onPick ? String(!!i.active) : null,
    onclick: opts.onPick ? () => opts.onPick(i) : null, title: `${i.label}: ${fmtNum(i.value)}${opts.unit ? ' ' + opts.unit : ''}` },
    h('div', { class: 'hbar-label' }, i.label),
    h('div', { class: 'hbar-track' }, i.value > 0 ? (() => { const el = h('div', { class: 'hbar-fill' }); el.style.width = `${(i.value / max) * 100}%`; return el; })() : null),
    h('div', { class: 'hbar-value' }, opts.format ? opts.format(i) : fmtNum(i.value)))));
}

// ---------------------------------------------------------------------------
// Tilastot (dashboard) – määrittelydokumentin mallin mukaan
// ---------------------------------------------------------------------------
const dashState = { from: '', to: '', project_id: '', types: null, role: '', cf: {}, kaupunki: '', compare: 'none' };
const projDashState = { from: '', to: '', project_id: '', types: null, role: '', cf: {}, kaupunki: '', compare: 'none', qf: [] };
const COMPARE = { none: 'Ei vertailua', prev: 'Edellinen jakso', year: 'Vuotta aiemmin' };
const SERIES = [
  { key: 'encounters', label: 'Kohtaamiset yhteensä', cls: 's1' },
  { key: 'yksilo', label: 'Yksilökohtaaminen', cls: 's2' },
  { key: 'ryhma', label: 'Ryhmä', cls: 's3' },
];
const svgEl = (tag, attrs) => { const el = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v); return el; };
const infoTip = (text) => h('details', { class: 'info' }, h('summary', { 'aria-label': 'Lisätietoa' }, 'i'), h('div', { class: 'info-body' }, text));
// Muutos vertailujaksoon; näytetään vain, kun vertailu on valittu (prev === undefined → ei mitään)
function changeBadge(cur, prev, label) {
  if (prev === undefined) return null;
  if (!prev) return h('p', { class: 'kpi-change muted' }, `vertailujaksolla (${label}) ei kirjauksia`);
  const pct = Math.round(((cur - prev) / prev) * 100);
  const dir = pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat';
  return h('p', { class: 'kpi-change ' + dir }, h('strong', null, `${pct > 0 ? '↑ +' : pct < 0 ? '↓ ' : '→ '}${pct} %`),
    h('span', null, ` (${fmtNum(prev)}) vertailujaksoon ${label}`));
}

// mode = 'project': hankkeen tilastot (vain omat hankkeet, rajaus hankkeen omilla kysymyksillä)
async function viewDashboard(mode) {
  const project = mode === 'project';
  const st = project ? projDashState : dashState;
  const me = state.me; const p = me.permissions;
  if (!st.from) { st.from = me.today.slice(0, 4) + '-01-01'; st.to = me.today; }
  if (project && !me.projects.some(x => String(x.id) === String(st.project_id))) { st.project_id = me.projects.length ? String(me.projects[0].id) : ''; st.qf = []; }
  let questions = [];
  const body = h('div', { class: 'dash-body' });
  const updated = h('p', { class: 'dash-updated' });
  let opts = null;
  const filterBox = h('div', { class: 'card dash-filters' });
  let filtersOpen = window.matchMedia('(min-width: 641px)').matches;

  function query() {
    const q = new URLSearchParams({ from: st.from, to: st.to });
    if (st.types) q.set('types', st.types.join(','));
    for (const k of ['project_id', 'role', 'kaupunki']) if (st[k]) q.set(k, st[k]);
    // Yhteisten kysymysten suodattimet (esim. ikä, sukupuoli): useita vaihtoehtoja voi valita
    const cf = Object.fromEntries(Object.entries(st.cf || {}).filter(([, v]) => v.length));
    if (Object.keys(cf).length) q.set('cf', JSON.stringify(cf));
    if (st.compare !== 'none') q.set('compare', st.compare);
    if (project) { q.set('own', '1'); const qf = (st.qf || []).filter(x => x.q && x.v.length); if (qf.length) q.set('qf', JSON.stringify(qf)); }
    return q;
  }
  function drawFilters() {
    const sel = (key, id, label, items, allLabel) => h('div', { class: 'field' }, h('label', { for: id }, label),
      (() => { const el = h('select', { id }, h('option', { value: '' }, allLabel), items.map(([v, t]) => h('option', { value: v, selected: String(st[key]) === String(v) }, t)));
        el.addEventListener('change', () => { st[key] = el.value; load(); }); return el; })());
    const date = (key, id, label) => h('div', { class: 'field' }, h('label', { for: id }, label),
      (() => { const el = h('input', { type: 'date', id, value: st[key] }); el.addEventListener('change', () => { if (el.value) { st[key] = el.value; load(); } }); return el; })());
    const y = me.today.slice(0, 4);
    const presets = [['Tämä vuosi', `${y}-01-01`, me.today], ['Edellinen vuosi', `${+y - 1}-01-01`, `${+y - 1}-12-31`],
      ['30 pv', isoDaysAgo(29), me.today], ['Tämä kk', me.today.slice(0, 8) + '01', me.today]];
    // Kirjaustyypit (null = kaikki)
    const allTypes = recordTypes().map(t => t.key);
    const selTypes = () => st.types || allTypes;
    const typeBox = (v, t) => { const el = h('input', { type: 'checkbox', checked: selTypes().includes(v) });
      el.addEventListener('change', () => { const set = new Set(selTypes()); el.checked ? set.add(v) : set.delete(v);
        if (!set.size) { el.checked = true; return; } const next = allTypes.filter(x => set.has(x)); st.types = next.length === allTypes.length ? null : next; load(); });
      return h('label', { class: 'opt' }, el, h('span', null, t)); };
    const active = ['role', 'kaupunki'].concat(project ? [] : ['project_id']).filter(k => st[k]).length + (st.types ? 1 : 0)
      + Object.values(st.cf || {}).filter(v => v.length).length
      + (project ? (st.qf || []).filter(x => x.q && x.v.length).length : 0);
    const det = h('details', { class: 'dash-filter-details', open: filtersOpen || null },
      h('summary', null, `Rajaukset · ${fmtDate(st.from)}–${fmtDate(st.to)}${active ? ` · ${active} lisärajausta` : ''}${st.compare !== 'none' ? ' · vertailu' : ''}`));
    det.addEventListener('toggle', () => { filtersOpen = det.open; });
    filterBox.replaceChildren(det);
    det.append(
      h('div', { class: 'filters dash-filter-grid' },
        date('from', 'd-from', 'Alkaen'), date('to', 'd-to', 'Päättyen'),
        project ? (me.projects.length > 1 ? h('div', { class: 'field' }, h('label', { for: 'd-proj' }, 'Hanke'),
          (() => { const el = h('select', { id: 'd-proj' }, me.projects.map(x => h('option', { value: x.id, selected: String(st.project_id) === String(x.id) }, x.name)));
            el.addEventListener('change', () => { st.project_id = el.value; st.qf = []; load(); }); return el; })()) : null)
        : (me.dashProjects || me.projects).length > 1 ? sel('project_id', 'd-proj', 'Hanke', (me.dashProjects || me.projects).map(x => [x.id, x.name]), 'Kaikki hankkeet') : null,
        sel('role', 'd-role', 'Kirjaajan rooli', opts.roles.map(r => [r, r]), 'Kaikki'),
        // Ylläpidon valitsemat yhteiset kysymykset monivalintoina (Hallinta → Kysymykset → Tilastojen suodattimet)
        ...(opts.filters || []).map(f => multiSelect({ id: 'd-cf-' + f.key, label: f.label, options: f.options, selected: (st.cf || {})[f.key] || [],
          onChange: (vals) => { st.cf = { ...(st.cf || {}), [f.key]: vals }; load(); } })),
        opts.cities.length || st.kaupunki ? sel('kaupunki', 'd-city', 'Paikkakunta',
          [...opts.cities.map(c => [c.label, c.label]), ...(st.kaupunki && !opts.cities.some(c => c.label.toLowerCase() === st.kaupunki.toLowerCase()) ? [[st.kaupunki, st.kaupunki]] : [])], 'Kaikki') : null),
      ...(project ? [questionFilter()] : []),
      h('div', { class: 'dash-filter-row' },
        h('div', { class: 'actions presets' }, presets.map(([t, f, to]) => h('button', { type: 'button',
          class: 'btn btn-sm ' + (st.from === f && st.to === to ? 'btn-primary' : 'btn-secondary'),
          onclick: () => { st.from = f; st.to = to; load(); } }, t))),
        h('div', { class: 'type-checks', role: 'group', 'aria-label': 'Kohtaamisen tyyppi' }, h('span', { class: 'label' }, 'Kohtaamisen tyyppi'),
          recordTypes().filter(t => t.active || (st.types || []).includes(t.key)).map(t => typeBox(t.key, t.label)))),
      // Vertailu pikavalintojen alle, Excel-vienti oikealle
      h('div', { class: 'dash-filter-row dash-filter-bottom' },
        h('div', { class: 'field cmp-field' }, h('label', { for: 'd-cmp' }, 'Vertailu'),
          (() => { const el = h('select', { id: 'd-cmp' }, Object.entries(COMPARE).map(([v, t]) => h('option', { value: v, selected: st.compare === v }, t)));
            el.addEventListener('change', () => { st.compare = el.value; load(); }); return el; })()),
        // Vientioikeus voi olla suppeampi kuin tilastojen (tiiminvetäjä: omat hankkeet)
        p.exportScope !== 'none' && (p.exportScope === 'all' || !st.project_id || me.projects.some(x => String(x.id) === String(st.project_id)))
          ? h('a', { class: 'btn btn-secondary', href: '/api/export?' + new URLSearchParams({ from: st.from, to: st.to, projects: st.project_id || '' }),
          title: p.exportScope === 'all' ? 'Raakadata valitulta aikaväliltä ja hankkeelta (muut rajaukset eivät koske vientiä)'
            : 'Raakadata valitulta aikaväliltä omista hankkeistasi (muut rajaukset eivät koske vientiä)' }, '⤓ Lataa raakadata (Excel)') : null));
  }

  // Hankkeen omien kysymysten rajaus: kysymys ja yksi tai useampi vaihtoehto; enintään 3 kysymystä (kaikkien ehtojen pitää täyttyä)
  function questionFilter() {
    st.qf = st.qf || [];
    const box = h('div', { class: 'qfilter' });
    const usable = questions.filter(q => q.active || st.qf.some(x => x.q === q.key));
    if (!usable.length) return h('div', { class: 'qfilter' }, h('p', { class: 'muted small' }, 'Hankkeella ei ole omia valintakysymyksiä, joilla tilastoja voisi rajata.'));
    const rows = st.qf.map((f, i) => {
      const q = questions.find(x => x.key === f.q);
      const qsel = h('select', { 'aria-label': `Kysymys ${i + 1}` }, h('option', { value: '' }, 'Valitse kysymys'),
        usable.filter(x => x.key === f.q || !st.qf.some(y => y.q === x.key)).map(x => h('option', { value: x.key, selected: x.key === f.q }, x.label)));
      qsel.addEventListener('change', () => { f.q = qsel.value; f.v = []; drawFilters(); if (!f.q) load(); });
      const opts2 = q ? h('div', { class: 'qfilter-opts', role: 'group', 'aria-label': 'Vastausvaihtoehdot' }, q.options.map(o => {
        const el = h('input', { type: 'checkbox', checked: f.v.includes(o) });
        el.addEventListener('change', () => { f.v = el.checked ? [...f.v, o] : f.v.filter(x => x !== o); load(); });
        return h('label', { class: 'opt' }, el, h('span', null, o)); })) : null;
      return h('div', { class: 'qfilter-row' }, h('div', { class: 'qfilter-head' }, qsel,
        h('button', { type: 'button', class: 'btn btn-secondary btn-sm', 'aria-label': 'Poista ehto', onclick: () => { st.qf.splice(i, 1); load(); } }, 'Poista')), opts2);
    });
    box.append(h('div', { class: 'label' }, 'Rajaa hankkeen kysymyksillä'),
      h('p', { class: 'help small' }, 'Valitse kysymys ja yksi tai useampi vastausvaihtoehto. Usean kysymyksen ehdoista kaikkien pitää täyttyä. Luvut näytetään vain, kun kirjauksia on vähintään 6.'),
      ...rows,
      st.qf.length < 3 ? h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => { st.qf.push({ q: '', v: [] }); drawFilters(); } }, '+ Lisää kysymysehto') : null);
    return box;
  }

  async function load() {
    body.classList.add('refreshing');
    let d;
    try { d = await api('/dashboard?' + query()); } catch (ex) { body.classList.remove('refreshing'); toast(ex.message, true); return; }
    if (d.filterQuestions) questions = d.filterQuestions;
    opts = { ...d.options, cities: d.places.cities }; drawFilters();
    if (d.suppressed) {
      updated.textContent = '';
      body.replaceChildren(h('div', { class: 'notice info' }, `Valituilla rajauksilla on alle ${d.minRows} kirjausta, joten lukuja ei näytetä tietosuojan vuoksi. Laajenna aikaväliä tai valitse useampi vastausvaihtoehto.`));
      body.classList.remove('refreshing'); return;
    }
    updated.textContent = d.updated ? `Uusin kirjaus tallennettu ${fmtDateTime(d.updated)}` : 'Ei kirjauksia valituilla rajauksilla';
    const T = d.totals, P = d.previous || {};
    const cmpOn = !!d.previous;
    const prevLabel = cmpOn ? `${fmtDate(d.period.prevFrom)}–${fmtDate(d.period.prevTo)}` : '';
    const pv = (k) => (cmpOn ? P[k] : undefined);
    const cmpText = (k) => (cmpOn ? ` Vertailujakso ${prevLabel}: ${fmtNum(P[k])}.` : '');
    const kpi1 = h('div', { class: 'card kpi' }, h('div', { class: 'kpi-head' }, h('h2', null, 'Kohtaamiset yhteensä'),
        infoTip(`Kaikkien kirjausten kohtaamisten summa (ryhmäkirjaukset mukaan lukien). ${fmtNum(T.rows)} lomaketallennusta.${cmpText('encounters')}`)),
      h('p', { class: 'kpi-value' }, fmtNum(T.encounters)), changeBadge(T.encounters, pv('encounters'), prevLabel),
      // Tavoittaminen tilastoidaan erikseen kohtaamisista
      T.reach ? h('div', { class: 'kpi-anon' }, h('p', { class: 'kpi-note' }, 'Lisäksi tavoitettu ', h('strong', null, fmtNum(T.reach)),
        ` henkilöä (${fmtNum(T.reach_rows)} ${T.reach_rows === 1 ? 'tilaisuus' : 'tilaisuutta'})`, cmpOn ? h('span', { class: 'muted' }, ` · vertailujaksolla ${fmtNum(P.reach)}`) : null)) : null);
    const kpi2 = h('div', { class: 'card kpi kpi-alt' }, h('div', { class: 'kpi-head' }, h('h2', null, 'Eri henkilöiden määrä (arvio)'),
        infoTip(`Arvio = tunnistetut asiakkaat (${fmtNum(T.identified)}) + ryhmien ilmoitetut osallistujat (${fmtNum(T.group_persons)}). `
          + `Täysin anonyymit kohtaamiset (${fmtNum(T.anonymous)}) eivät sisälly arvioon: yksilökohtaamiset ilman nimimerkkiä (${fmtNum(T.anon_individual)}) `
          + `ja kohtaamiset ryhmissä, joista osallistujamäärä puuttuu (${fmtNum(T.anon_group)}, ${fmtNum(T.groups_without_count)} ryhmäkirjausta). `
          + `Sama henkilö voi sisältyä useamman ryhmän lukuun.${cmpText('persons')}`)),
      h('p', { class: 'kpi-value' }, fmtNum(T.persons)), changeBadge(T.persons, pv('persons'), prevLabel),
      T.encounters ? h('div', { class: 'kpi-anon' },
        h('div', { class: 'anon-bar', role: 'img', 'aria-label': `${fmtPct(T.anonymous_share)} kohtaamisista täysin anonyymejä` },
          (() => { const el = h('span'); el.style.width = `${Math.round((T.anonymous_share || 0) * 100)}%`; return el; })()),
        h('p', { class: 'kpi-note' }, h('strong', null, `${fmtNum(T.anonymous)} / ${fmtNum(T.encounters)}`), ` kohtaamisesta (${fmtPct(T.anonymous_share)}) täysin anonyymejä – eivät sisälly arvioon`),
        h('p', { class: 'kpi-note sub' }, `yksilö ilman nimimerkkiä ${fmtNum(T.anon_individual)} · ryhmät ilman osallistujamäärää ${fmtNum(T.anon_group)}`)) : null);
    // Kohtaamiset kirjaustyypeittäin (tavoittaminen ei ole kohtaamisia)
    const typeParts = d.byType.filter(t => t.kind !== 'tavoittaminen').map((t, i) => ({ label: t.label || t.key, value: t.count, cls: 's' + ((i % 3) + 1) }));
    const donutCard = h('div', { class: 'card' }, h('div', { class: 'kpi-head' }, h('h2', null, 'Kohtaamisen tyyppi'),
      infoTip('Kohtaamisten määrä kirjaustyypeittäin. Tavoittaminen näytetään erikseen kohtaamisten kortissa.')),
      donut(typeParts.length ? typeParts : [{ label: 'Yksi kohtaaminen', value: 0, cls: 's1' }]));

    const R = d.ratings;
    const ratingBlock = (title, r) => h('div', { class: 'rating-sum' }, h('p', { class: 'kpi-value small-kpi' }, fmtAvg(r.avg)),
      h('p', { class: 'muted small' }, `${title} · ${fmtNum(r.n)} arviota`), r.n ? hBars(r.dist.map(x => ({ label: String(x.value), value: x.n })), { compact: true, unit: 'arviota' }) : null);
    // Kohtaamisen sijainti nostetaan arvioiden viereen (ja jätetään pois alempaa jakaumista)
    const loc = d.distributions.find(q => q.key === 'sijainti');
    const dists = d.distributions.filter(q => q.key !== 'sijainti');
    const locationCard = h('div', { class: 'card' }, h('div', { class: 'kpi-head' }, h('h2', null, 'Kohtaamisen sijainti'),
        infoTip('Kirjauksiin merkitty sijainti. Luku on kirjausten (lomaketallennusten) määrä; ryhmäkirjaus on yksi kirjaus.')),
      loc ? [h('p', { class: 'muted small' }, `${fmtNum(loc.answered)} kirjausta vastannut`), hBars(loc.items, { keepOrder: true, unit: 'kirjausta' })]
        : h('p', { class: 'muted' }, 'Ei sijaintitietoja valituilla rajauksilla.'));
    // Palveluohjaukset näytetään vain, kun Asiakaspolut-toiminto on käytössä
    const referralCard = state.me.features && state.me.features.paths ? h('div', { class: 'card' }, h('div', { class: 'kpi-head' }, h('h2', null, 'Palveluohjaukset'),
        infoTip('Yksilökohtaamisissa tehdyt palveluohjaukset. Toteutumisaste = toteutuneet / (toteutuneet + ei toteutuneet).')),
      h('p', { class: 'kpi-value small-kpi' }, fmtNum(d.referrals.total)), h('p', { class: 'muted small' }, 'ohjausta'),
      h('p', null, h('strong', null, fmtPct(d.referrals.rate)), ' toteutumisaste', h('span', { class: 'muted' }, ` · ${fmtNum(d.referrals.toteutui)} toteutui, ${fmtNum(d.referrals.ei_toteutunut)} ei, ${fmtNum(d.referrals.avoin)} avoinna`)),
      p.pathScope !== 'none' ? h('a', { href: '#/asiakaspolut' }, 'Asiakaspolut ja ohjaukset palveluittain →') : null) : null;
    const distCard = (q) => h('div', { class: 'card' },
      h('h3', null, q.label, q.project && !project ? h('span', { class: 'tag' }, ' hankekohtainen') : null),
      h('p', { class: 'muted small' }, `${fmtNum(q.answered)} kirjausta vastannut${q.multiple ? ' · voi valita useita' : ''}`),
      hBars(q.items, { keepOrder: true, unit: 'kirjausta' }),
      q.hiddenSmall ? h('p', { class: 'help small' }, `${q.hiddenSmall} vaihtoehtoa, joilla on alle 6 vastausta, ei näytetä.`) : null);
    if (project) {
      // Hankkeen tilastot: ensin tunnusluvut ja hankkeen omat kysymykset; yhteiset tilastot avattavissa alempana
      const ownD = dists.filter(q => q.project), commonD = dists.filter(q => !q.project);
      const tile = (v, label, sub) => h('div', { class: 'stat' }, h('b', null, v), h('span', null, label), sub ? h('small', null, sub) : null);
      const more = h('details', { class: 'more-stats' }, h('summary', null, 'Yhteiset kysymykset ja muut tilastot'),
        h('div', { class: 'dash-row r1' }, kpi1, kpi2, donutCard),
        h('div', { class: 'card' }, h('div', { class: 'kpi-head' }, h('h2', null, 'Kohtaamisten määrä kuukausittain')),
          lineChart(fillMonths(d.monthly, d.period.from, d.period.to), [...new Set((st.types || recordTypes().map(t => t.key)).map(typeKind))],
            cmpOn ? { data: fillMonths(d.monthlyPrev, d.period.prevFrom, d.period.prevTo), label: `Vertailujakso ${prevLabel}` } : null)),
        h('div', { class: 'dash-row r3' },
          h('div', { class: 'card' }, h('div', { class: 'kpi-head' }, h('h2', null, 'Arviot kohtaamisen hyödystä')),
            h('div', { class: 'grid-2 tight' }, ratingBlock('Työntekijän arvio, keskiarvo', R.worker), ratingBlock('Asiakkaan arvio, keskiarvo', R.client))),
          locationCard),
        placesRow(d.places),
        commonD.length ? h('h2', { class: 'sub-head' }, 'Yhteiset kysymykset') : null,
        commonD.length ? h('div', { class: 'dist-grid' }, commonD.map(distCard)) : null);
      body.replaceChildren(...[
        !T.rows ? h('div', { class: 'notice info' }, 'Valituilla rajauksilla ei ole kirjauksia.') : null,
        h('div', { class: 'stats stats-grid' },
          tile(fmtNum(T.encounters), 'kohtaamista', `${fmtNum(T.rows)} lomaketallennusta`),
          tile(fmtNum(T.persons), 'eri henkilöä (arvio)', 'tunnistetut asiakkaat ja ryhmien osallistujat'),
          tile(fmtNum(T.yksilo), 'yksilökohtaamista', `ryhmissä ${fmtNum(T.ryhma)} kohtaamista`),
          T.reach ? tile(fmtNum(T.reach), 'tavoitettua', `${fmtNum(T.reach_rows)} tilaisuutta`) : null),
        h('h2', { class: 'sub-head' }, 'Hankkeen kysymykset'),
        ownD.length ? h('div', { class: 'dist-grid' }, ownD.map(distCard))
          : h('div', { class: 'card' }, h('p', { class: 'muted' }, 'Hankkeen omiin kysymyksiin ei ole vastauksia valituilla rajauksilla.')),
        more,
      ].filter(Boolean));
      body.classList.remove('refreshing');
      return;
    }
    body.replaceChildren(...[
      !T.rows ? h('div', { class: 'notice info' }, 'Valituilla rajauksilla ei ole kirjauksia.') : null,
      h('div', { class: 'dash-row r1' }, kpi1, kpi2, donutCard),
      h('div', { class: 'dash-row r2' },
        h('div', { class: 'card' }, h('div', { class: 'kpi-head' }, h('h2', null, 'Kohtaamisten määrä kuukausittain'),
          infoTip('Kohtaamiset kohtaamisen ajankohdan mukaan. Vie osoitin kaavion päälle nähdäksesi kuukauden luvut.')),
          lineChart(fillMonths(d.monthly, d.period.from, d.period.to), [...new Set((st.types || recordTypes().map(t => t.key)).map(typeKind))],
            cmpOn ? { data: fillMonths(d.monthlyPrev, d.period.prevFrom, d.period.prevTo), label: `Vertailujakso ${prevLabel}` } : null)),
        h('div', { class: 'card' }, h('div', { class: 'kpi-head' }, h('h2', null, 'Kohtaamiset hankkeittain'),
          infoTip('Kohtaamisten määrä hankkeittain valituilla rajauksilla.')),
          d.byProject.length ? hBars(d.byProject.map(x => ({ label: x.name, value: x.encounters })), { unit: 'kohtaamista' }) : h('p', { class: 'muted' }, 'Ei kirjauksia.'))),
      h('div', { class: 'dash-row r3' },
        h('div', { class: 'card' }, h('div', { class: 'kpi-head' }, h('h2', null, 'Arviot kohtaamisen hyödystä'),
          infoTip('Asteikko 1–5 (1 = ei lainkaan hyötyä, 5 = erittäin hyödyllinen). Asiakkaan arvio vain, jos se on kysytty.')),
          h('div', { class: 'grid-2 tight' }, ratingBlock('Työntekijän arvio, keskiarvo', R.worker), ratingBlock('Asiakkaan arvio, keskiarvo', R.client))),
        locationCard),
      referralCard ? h('div', { class: 'dash-row r3' }, referralCard) : null,
      placesRow(d.places),
      dists.length ? h('h2', { class: 'sub-head' }, st.project_id ? 'Vastausjakaumat (yhteiset ja hankekohtaiset kysymykset)' : 'Vastausjakaumat (yhteiset kysymykset – valitse hanke nähdäksesi hankekohtaiset)') : null,
      dists.length ? h('div', { class: 'dist-grid' }, dists.map(distCard)) : null,
    ].filter(Boolean));
    body.classList.remove('refreshing');
  }

  // Paikkakunnat ja kadut. Paikkakunnan napautus rajaa koko näkymän siihen.
  function placesRow(pl) {
    const city = st.kaupunki;
    const top = pl.cities.slice(0, 12);
    const rest = pl.cities.slice(12).reduce((t, c) => t + c.encounters, 0);
    const cityCard = h('div', { class: 'card' }, h('div', { class: 'kpi-head' }, h('h2', null, 'Kohtaamiset paikkakunnittain'),
        infoTip('Kirjauksiin merkitty kaupunki. Kirjoitusasut yhdistetään kirjainkoosta riippumatta. Napauta paikkakuntaa rajataksesi tilastot siihen; napauta uudelleen poistaaksesi rajauksen.')),
      top.length ? hBars([...top.map(c => ({ label: c.label, value: c.encounters, active: city && c.label.toLowerCase() === city.toLowerCase() })),
        ...(rest ? [{ label: `Muut (${pl.cities.length - 12})`, value: rest, more: true }] : [])], {
        unit: 'kohtaamista', onPick: (i) => { if (i.more) return; st.kaupunki = i.active ? '' : i.label; load(); } }) : h('p', { class: 'muted' }, 'Ei paikkakuntatietoja valituilla rajauksilla.'),
      pl.withoutCity ? h('p', { class: 'muted small' }, `Ilman paikkakuntaa ${fmtNum(pl.withoutCity)} kohtaamista (esim. digialustalla).`) : null);
    const streetCard = h('div', { class: 'card' }, h('div', { class: 'kpi-head' }, h('h2', null, city ? `Kadut – ${city}` : 'Kohtaamiset kaduittain'),
        infoTip('Kirjauksiin merkitty kadunnimi. Kadunnimi on kirjattu vain osaan kohtaamisista, joten luvut eivät summaudu kaikkiin kohtaamisiin.')),
      pl.streets.length ? hBars(pl.streets.map(st => ({ label: city || !st.city ? st.label : `${st.label}, ${st.city}`, value: st.encounters })), { unit: 'kohtaamista' })
        : h('p', { class: 'muted' }, 'Ei kadunnimiä valituilla rajauksilla.'),
      pl.streetCount > pl.streets.length ? h('p', { class: 'muted small' }, `Näytetään ${pl.streets.length} yleisintä ${fmtNum(pl.streetCount)} kadusta. Kaikki kadut ovat Excel-viennissä.`) : null,
      city ? h('button', { type: 'button', class: 'btn btn-secondary btn-sm mt', onclick: () => { st.kaupunki = ''; load(); } }, 'Näytä kaikki paikkakunnat') : null);
    return h('div', { class: 'dash-row r3' }, cityCard, streetCard);
  }

  $app.replaceChildren(...[
    statsTabs(project ? '#/tilastot/hanke' : '#/tilastot'),
    h('div', { class: 'page-head dash-head' }, h('div', null, h('h1', null, project ? 'Hankkeen tilastot' : 'Kohtaamisten raportointi'),
      h('p', { class: 'muted' }, project ? 'Oman hankkeen kirjaukset. Tilastoja voi rajata hankkeen omilla kysymyksillä.' : 'A-klinikkasäätiö')), updated),
    filterBox, body].filter(Boolean));
  body.replaceChildren(h('div', { class: 'loading' }, 'Ladataan…'));
  await load();
}

// Rengaskaavio (2 osaa): 2 px rako osien välissä, selite arvoineen
function donut(parts) {
  const total = parts.reduce((s, x) => s + x.value, 0);
  const R = 70, r = 46, C = 90;
  const svg = svgEl('svg', { viewBox: '0 0 180 180', class: 'donut', role: 'img', 'aria-label': parts.map(x => `${x.label} ${x.value}`).join(', ') });
  let a0 = -Math.PI / 2;
  const pt = (rad, a) => [C + rad * Math.cos(a), C + rad * Math.sin(a)];
  if (total) parts.forEach(x => {
    if (!x.value) return;
    const a1 = a0 + (x.value / total) * Math.PI * 2;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const full = x.value === total;
    const path = full
      ? `M${C},${C - R} A${R},${R} 0 1 1 ${C - 0.01},${C - R} L${C - 0.01},${C - r} A${r},${r} 0 1 0 ${C},${C - r} Z`
      : (() => { const [x0, y0] = pt(R, a0), [x1, y1] = pt(R, a1), [x2, y2] = pt(r, a1), [x3, y3] = pt(r, a0);
          return `M${x0},${y0} A${R},${R} 0 ${large} 1 ${x1},${y1} L${x2},${y2} A${r},${r} 0 ${large} 0 ${x3},${y3} Z`; })();
    const el = svgEl('path', { d: path, class: 'slice ' + x.cls, tabindex: '0' });
    const t = svgEl('title'); t.textContent = `${x.label}: ${fmtNum(x.value)} (${Math.round(x.value / total * 100)} %)`; el.append(t);
    svg.append(el); a0 = a1;
  });
  else svg.append(svgEl('circle', { cx: C, cy: C, r: (R + r) / 2, class: 'donut-empty' }));
  const c1 = svgEl('text', { x: C, y: C + 2, class: 'donut-total', 'text-anchor': 'middle' }); c1.textContent = fmtNum(total);
  const c2 = svgEl('text', { x: C, y: C + 20, class: 'donut-sub', 'text-anchor': 'middle' }); c2.textContent = 'kohtaamista';
  svg.append(c1, c2);
  return h('div', { class: 'donut-wrap' }, svg, h('ul', { class: 'legend' }, parts.map(x => h('li', null, h('span', { class: 'key-dot ' + x.cls }),
    h('span', null, h('span', { class: 'legend-label' }, x.label), h('strong', null, total ? `${Math.round(x.value / total * 100)} %` : '–'), h('span', { class: 'muted' }, ` (${fmtNum(x.value)})`))))));
}

// Viivakaavio (1–3 sarjaa): tarkastelulinja + yksi tooltip kaikille sarjoille, suorat nimiöt, taulukkonäkymä
function lineChart(data, types, cmp) {
  const series = SERIES.filter(s => s.key === 'encounters' || (types.includes(s.key) && types.length > 1));
  // Vertailujakson kokonaismäärä kohdistetaan kuukausi kuukaudelta samaan järjestykseen (1. kk ↔ 1. kk)
  const cmpVals = cmp ? data.map((_, i) => (cmp.data[i] ? cmp.data[i].encounters : null)) : null;
  const narrow = window.matchMedia('(max-width: 640px)').matches;
  const W = narrow ? 340 : 720, H = narrow ? 220 : 260, L = narrow ? 32 : 42, Rm = narrow ? 8 : 112, T = 14, B = 28;
  const max = Math.max(1, ...data.flatMap(d => series.map(s => d[s.key])), ...(cmpVals || []).filter(v => v != null));
  const step = niceStep(max), top = Math.ceil(max / step) * step;
  const x = (i) => L + (data.length === 1 ? (W - L - Rm) / 2 : (i * (W - L - Rm)) / (data.length - 1));
  const y = (v) => T + (H - T - B) * (1 - v / top);
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart line-chart', role: 'img', 'aria-label': 'Kohtaamisten määrä kuukausittain' });
  for (let v = 0; v <= top; v += step) {
    svg.append(svgEl('line', { x1: L, x2: W - Rm, y1: y(v), y2: y(v), class: v === 0 ? 'axis' : 'grid' }));
    const t = svgEl('text', { x: L - 6, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' }); t.textContent = fmtNum(v); svg.append(t);
  }
  const every = Math.max(1, Math.ceil(data.length / (narrow ? 4 : 8)));
  let lastTick = -Infinity;
  data.forEach((d, i) => { if ((i % every === 0 || (i === data.length - 1 && data.length <= 12)) && i - lastTick >= every * 0.75) { lastTick = i;
    const t = svgEl('text', { x: x(i), y: H - 8, class: 'tick', 'text-anchor': 'middle' }); t.textContent = fmtMonth(d.month).split(' ')[0]; svg.append(t); } });
  if (cmpVals) svg.append(svgEl('polyline', { points: cmpVals.map((v, i) => (v == null ? null : `${x(i)},${y(v)}`)).filter(Boolean).join(' '), class: 'series cmp' }));
  for (const s of series) {
    svg.append(svgEl('polyline', { points: data.map((d, i) => `${x(i)},${y(d[s.key])}`).join(' '), class: 'series ' + s.cls }));
    if (data.length <= 24) data.forEach((d, i) => svg.append(svgEl('circle', { cx: x(i), cy: y(d[s.key]), r: 3.5, class: 'pt ' + s.cls })));
  }
  // Suorat nimiöt viimeisen pisteen kohdalle (työpöytä), päällekkäisyys estetään siirtämällä
  if (!narrow) {
    const last = data.length - 1;
    // Alhaalta ylös: pidetään nimiöt piirtoalueella ja vähintään 14 px erillään
    const labels = series.map(s => ({ s, y: y(data[last][s.key]) })).sort((a, b) => b.y - a.y);
    labels.forEach((l, i) => { l.y = Math.min(l.y, H - B - 6); if (i && labels[i - 1].y - l.y < 14) l.y = labels[i - 1].y - 14; });
    for (const l of labels) { const t = svgEl('text', { x: x(last) + 8, y: l.y + 4, class: 'direct-label' }); t.textContent = l.s.label.replace('Kohtaamiset yhteensä', 'Yhteensä'); svg.append(t); }
  }
  const cross = svgEl('line', { y1: T, y2: H - B, class: 'crosshair', visibility: 'hidden' }); svg.append(cross);
  const tip = h('div', { class: 'chart-tip', hidden: true });
  const hit = svgEl('rect', { x: L, y: T, width: W - L - Rm, height: H - T - B, class: 'hit', tabindex: '0' });
  let idx = -1;
  const show = (i) => {
    idx = Math.max(0, Math.min(data.length - 1, i)); const d = data[idx];
    cross.setAttribute('x1', x(idx)); cross.setAttribute('x2', x(idx)); cross.setAttribute('visibility', 'visible');
    tip.replaceChildren(h('div', { class: 'tip-title' }, fmtMonth(d.month)), ...series.map(s => h('div', { class: 'tip-row' },
      h('span', { class: 'key-line ' + s.cls }), h('strong', null, fmtNum(d[s.key])), h('span', { class: 'muted' }, ' ' + s.label))),
      cmpVals && cmpVals[idx] != null ? h('div', { class: 'tip-row' }, h('span', { class: 'key-line cmp' }), h('strong', null, fmtNum(cmpVals[idx])),
        h('span', { class: 'muted' }, ` yhteensä ${fmtMonth(cmp.data[idx].month)}`)) : '');
    tip.hidden = false; tip.style.left = `${(x(idx) / W) * 100}%`; tip.style.top = `${(Math.min(...series.map(s => y(d[s.key]))) / H) * 100}%`;
  };
  const hide = () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); };
  const fromEvent = (ev) => { const r = svg.getBoundingClientRect(); const px = ((ev.clientX - r.left) / r.width) * W;
    return data.length === 1 ? 0 : Math.round(((px - L) / (W - L - Rm)) * (data.length - 1)); };
  hit.addEventListener('pointermove', (ev) => show(fromEvent(ev)));
  hit.addEventListener('pointerdown', (ev) => show(fromEvent(ev)));
  hit.addEventListener('pointerleave', hide);
  hit.addEventListener('focus', () => show(idx < 0 ? data.length - 1 : idx));
  hit.addEventListener('blur', hide);
  hit.addEventListener('keydown', (ev) => { if (ev.key === 'ArrowLeft') { show(idx - 1); ev.preventDefault(); } if (ev.key === 'ArrowRight') { show(idx + 1); ev.preventDefault(); } });
  svg.append(hit);
  const legendItems = [...series.map(s => [s.cls, s.label]), ...(cmpVals ? [['cmp', cmp.label + ' (yhteensä)']] : [])];
  const legend = legendItems.length > 1 ? h('ul', { class: 'legend legend-row' }, legendItems.map(([c, l]) => h('li', null, h('span', { class: 'key-line ' + c }), l))) : null;
  const table = h('details', { class: 'chart-table' }, h('summary', null, 'Näytä taulukkona'),
    h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, h('tr', null, h('th', null, 'Kuukausi'), series.map(s => h('th', { class: 'num' }, s.label)),
      cmpVals ? h('th', { class: 'num' }, 'Vertailujakso yhteensä') : null)),
      h('tbody', null, data.map((d, i) => h('tr', null, h('td', null, fmtMonth(d.month)), series.map(s => h('td', { class: 'num' }, fmtNum(d[s.key]))),
        cmpVals ? h('td', { class: 'num' }, cmpVals[i] == null ? '–' : `${fmtNum(cmpVals[i])} (${fmtMonth(cmp.data[i].month)})`) : null))))));
  return h('div', null, legend, h('div', { class: 'chart-wrap' }, svg, tip), table);
}

// ---------------------------------------------------------------------------
// Asiakaspolut ja palveluohjaukset (vain koosteita)
// ---------------------------------------------------------------------------
const pathState = { from: '', to: '', project_id: '' };
const fmtPct = (v) => (v == null ? '–' : Math.round(v * 100) + '\u00a0%');
const fmtSup = (n) => (n == null ? 'alle 3' : fmtNum(n));

async function viewPaths() {
  const box = h('div');
  async function load() {
    box.replaceChildren(h('div', { class: 'loading' }, 'Ladataan…'));
    const q = new URLSearchParams(); for (const k of ['from', 'to', 'project_id']) if (pathState[k]) q.set(k, pathState[k]);
    const d = await api('/paths?' + q);
    const tile = (v, label, sub) => h('div', { class: 'stat' }, h('b', null, v), h('span', null, label), sub ? h('small', null, sub) : null);
    const R = d.referrals;
    box.replaceChildren(...[
      !d.enabled ? h('div', { class: 'notice warn' }, 'Asiakastunnisteet eivät ole käytössä, koska palvelimelta puuttuu PSEUDONYM_KEY. Ohjaukset näkyvät, mutta niiden toteutumista ei voi seurata.') : null,
      h('h2', { class: 'sub-head' }, 'Asiakkaat'),
      h('div', { class: 'stats stats-grid' },
        tile(fmtNum(d.clients.total), 'tunnistettua asiakasta', 'kohdattu valitulla aikavälillä'),
        tile(fmtNum(d.clients.new), 'uutta asiakasta', 'ensimmäinen kohtaaminen aikavälillä'),
        tile(fmtNum(d.clients.returning), 'palaavaa asiakasta', 'vähintään 2 kohtaamista'),
        tile(fmtPct(d.coverage.share), 'tunnisteen käyttöaste', `${fmtNum(d.coverage.with_client)} / ${fmtNum(d.coverage.yksilo_rows)} yksilökohtaamisesta`)),
      h('h2', { class: 'sub-head' }, 'Palveluohjaukset'),
      h('div', { class: 'stats stats-grid' },
        tile(fmtNum(R.total), 'ohjausta', `${fmtNum(R.avoin)} avoinna`),
        tile(fmtPct(R.rate), 'toteutumisaste', `${fmtNum(R.toteutui)} toteutui · ${fmtNum(R.ei_toteutunut)} ei toteutunut`),
        tile(R.median_days == null ? '–' : fmtNum(Math.round(R.median_days)), 'päivää toteutumiseen', 'mediaani ohjauksesta kuittaukseen'),
        tile(fmtNum(R.ei_seurattavissa), 'ei seurattavissa', 'ohjaus ilman asiakastunnistetta')),
      h('div', { class: 'grid-2' },
        h('div', { class: 'card' }, h('h2', null, 'Ohjausten tila'),
          hBars([['Toteutui', R.toteutui], ['Ei toteutunut', R.ei_toteutunut], ['Avoin', R.avoin], ['Ei seurattavissa', R.ei_seurattavissa]]
            .map(([label, value]) => ({ label, value })), { unit: 'ohjausta' })),
        h('div', { class: 'card' }, h('h2', null, 'Kohtaamisia asiakasta kohden'), hBars(d.visitBuckets, { unit: 'asiakasta' }),
          h('p', { class: 'help small' }, 'Asiakkaan kohtaamiset hankkeessa loppupäivään asti.'))),
      h('div', { class: 'card' }, h('h2', null, 'Ohjaukset palveluittain'),
        d.services.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'cards-mobile' },
          h('thead', null, h('tr', null, h('th', null, 'Palvelu'), h('th', { class: 'num' }, 'Ohjauksia'), h('th', { class: 'num' }, 'Toteutui'),
            h('th', { class: 'num' }, 'Ei toteutunut'), h('th', { class: 'num' }, 'Avoin'), h('th', { class: 'num' }, 'Ei seurattavissa'), h('th', { class: 'num' }, 'Toteutumisaste'))),
          h('tbody', null, d.services.map(sv => h('tr', null, h('td', { class: 'cell-title' }, h('strong', null, sv.service)),
            h('td', { class: 'num', 'data-label': 'Ohjauksia' }, fmtNum(sv.total)), h('td', { class: 'num', 'data-label': 'Toteutui' }, fmtNum(sv.toteutui)),
            h('td', { class: 'num', 'data-label': 'Ei toteutunut' }, fmtNum(sv.ei_toteutunut)), h('td', { class: 'num', 'data-label': 'Avoin' }, fmtNum(sv.avoin)),
            h('td', { class: 'num', 'data-label': 'Ei seurattavissa' }, fmtNum(sv.ei_seurattavissa)),
            h('td', { class: 'num', 'data-label': 'Toteutumisaste' }, h('strong', null, fmtPct(sv.rate))))))))
          : h('p', { class: 'muted' }, 'Ei ohjauksia valitulla aikavälillä.'),
        h('p', { class: 'help small' }, 'Toteutumisaste = toteutuneet / (toteutuneet + ei toteutuneet). Avoimet ja seurannan ulkopuoliset eivät vaikuta osuuteen.'))].filter(Boolean));
  }
  $app.replaceChildren(
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Asiakaspolut'),
      h('p', { class: 'muted' }, 'Hankekohtaisesti tunnistettujen asiakkaiden palaaminen ja palveluohjausten toteutuminen. Kaikki luvut ovat koosteita, eikä yksittäisiä asiakkaita näytetä.'))),
    staffFilterBar(load, pathState), box);
  await load();
}

// ---------------------------------------------------------------------------
// Toistuvat yksilöasiakkuudet: asiakkaat, joilla on vähintään 2 kohtaamista valitulla aikavälillä.
// Näyttää, kuinka paljon työtä asiakkaan kiinnittyminen tukeen ja palveluihin vaatii. Vain koosteita.
// ---------------------------------------------------------------------------
const recState = { from: '', to: '', project_id: '' };
// Välilehdet Tilastot / Toistuvat asiakkaat. Toistuvat asiakkaat on osa tilastoja (samat oikeudet).
function statsTabs(active) {
  const p = state.me.permissions;
  if (p.dashScope === 'none') return null;
  const t = (href, text) => h('a', { href, class: active === href ? 'active' : null, 'aria-current': active === href ? 'page' : null }, text);
  return h('nav', { class: 'tabs stats-tabs', 'aria-label': 'Tilastot' }, t('#/tilastot', 'Tilastot'),
    state.me.projects.length ? t('#/tilastot/hanke', state.me.projects.length > 1 ? 'Hankkeiden tilastot' : 'Hankkeen tilastot') : null,
    t('#/toistuvat', 'Toistuvat asiakkaat'));
}
// Lyhyet nimet kaavioon (koko vaihtoehto näkyy vietäessä hiiren alle)
const SHORT_LABELS = {
  'Asiakas sai tietoa tai ymmärrystä tilanteestaan': 'Sai tietoa tai ymmärrystä tilanteestaan',
  'Asiakas koki tulleensa kuulluksi tai saaneensa tukea': 'Koki tulleensa kuulluksi / sai tukea',
  'Asiakkaan motivaatio tai valmius muutokseen vahvistui': 'Motivaatio muutokseen vahvistui',
  'Asiakas löysi keinoja tilanteensa käsittelyyn': 'Löysi keinoja tilanteensa käsittelyyn',
  'Asiakkaan hakeutuminen palveluihin tai tuen piiriin edistyi': 'Hakeutuminen palveluihin edistyi',
  'Asiakkaan elämäntilanteeseen liittyvä konkreettinen asia eteni tai ratkesi': 'Konkreettinen asia eteni tai ratkesi',
  'Asiakkaan turvallisuus tai haittojen ehkäisy vahvistui': 'Turvallisuus tai haittojen ehkäisy vahvistui',
  'Konkreettinen apu (esim. ruoka, vaatteet, hygienia)': 'Konkreettinen apu',
};
// Pystypylväät (asiakkaat kohtaamiskertojen mukaan)
function vBars(items, opts = {}) {
  const max = Math.max(1, ...items.map(i => i.value));
  return h('div', { class: 'vbars-wrap' },
    h('div', { class: 'vbars', role: 'img', 'aria-label': items.map(i => `${i.label}: ${fmtNum(i.value)}`).join(', ') },
      items.map(i => h('div', { class: 'vbar' },
        h('div', { class: 'vbar-col' }, h('span', { class: 'vbar-value' }, fmtNum(i.value)),
          (() => { const el = h('div', { class: 'vbar-fill' }); el.style.height = `${Math.max(i.value ? 2 : 0, (i.value / max) * 85)}%`; return el; })()),
        h('span', { class: 'vbar-label' }, i.label)))),
    opts.xTitle ? h('p', { class: 'vbars-x muted small' }, opts.xTitle) : null);
}
function shareCard(title, sub, data, tone, emptyText) {
  const body = [];
  if (!data || !data.answered) body.push(h('p', { class: 'muted' }, emptyText));
  else {
    const items = data.items.map(i => ({ label: SHORT_LABELS[i.label] || i.label, full: i.label, value: Math.round(i.share * 1000) / 10, share: i.share }));
    const bars = (list) => hBars(list, { tone, format: (i) => fmtPct(i.share) });
    body.push(bars(items.slice(0, 5)));
    if (items.length > 5) body.push(h('details', { class: 'more-bars' }, h('summary', null, `Näytä loput (${items.length - 5})`), bars(items.slice(5))));
    body.push(h('p', { class: 'help small' }, `Osuus niistä ${fmtNum(data.answered)} toistuvasta asiakkaasta, joiden kohtaamisiin kysymykseen vastattiin. Asiakas lasketaan kerran, vaikka sama asia kirjattaisiin useammin.`));
  }
  return h('div', { class: 'card' }, h('h2', null, title), h('p', { class: 'muted small card-sub' }, sub), ...body);
}
async function viewRecurring() {
  const box = h('div');
  async function load() {
    box.replaceChildren(h('div', { class: 'loading' }, 'Ladataan…'));
    const q = new URLSearchParams(); for (const k of ['from', 'to', 'project_id']) if (recState[k]) q.set(k, recState[k]);
    let d; try { d = await api('/recurring?' + q); } catch (ex) { box.replaceChildren(h('div', { class: 'notice err' }, ex.message)); return; }
    const tile = (v, label, sub) => h('div', { class: 'stat' }, h('b', null, v), h('span', null, label), sub ? h('small', null, sub) : null);
    const pct = (n) => (d.clients ? ` (${Math.round((n / d.clients) * 100)}\u00a0%)` : '');
    box.replaceChildren(...[
      !d.enabled ? h('div', { class: 'notice warn' }, 'Asiakastunnisteet eivät ole käytössä, joten toistuvia asiakkaita ei voi tunnistaa.') : null,
      h('div', { class: 'stats stats-grid' },
        tile(fmtNum(d.clients), 'toistuvaa asiakasta', `≥ 2 kohtaamista · ${fmtNum(d.identified)} tunnistettua asiakasta yhteensä`),
        tile(fmtNum(d.encounters), 'kohtaamista', 'toistuvien asiakkaiden kanssa'),
        tile(d.avg == null ? '–' : d.avg.toLocaleString('fi-FI', { maximumFractionDigits: 1 }), 'kohtaamista / asiakas', 'keskiarvo'),
        tile(d.median_days == null ? '–' : `${fmtNum(Math.round(d.median_days))}\u00a0pv`, 'kohtaamisjakson mediaanikesto', 'ensimmäisestä viimeiseen')),
      d.clients ? h('div', { class: 'grid-2' },
        h('div', { class: 'card' }, h('h2', null, 'Asiakkaat kohtaamiskertojen mukaan'), vBars(d.countBuckets, { xTitle: 'Kohtaamisia asiakasta kohden' })),
        h('div', { class: 'card' }, h('h2', null, 'Kohtaamisjakson kesto'),
          hBars(d.durationBuckets, { tone: 'purple', format: (i) => `${fmtNum(i.value)}${pct(i.value)}` }),
          h('p', { class: 'help small' }, 'Ensimmäisestä viimeiseen kohtaamiseen valitulla aikavälillä.'))) : h('div', { class: 'card' }, h('p', { class: 'muted' }, 'Valitulla aikavälillä ei ole asiakkaita, joilla olisi vähintään kaksi kohtaamista.')),
      d.clients ? h('div', { class: 'grid-2' },
        shareCard('Annettu tuki tai apu', 'Osuus toistuvista asiakkaista, joille tuki kirjattiin', d.support, 'blue',
          'Kysymykseen ”Mitä tukea tai apua kohtaamisessa annettiin?” ei ole vielä vastauksia toistuvien asiakkaiden kohtaamisissa.'),
        shareCard('Arvioidut hyödyt', 'Osuus toistuvista asiakkaista, joille hyöty kirjattiin', d.benefits, 'green',
          'Myönteisiä seurauksia ei ole kirjattu toistuvien asiakkaiden kohtaamisissa.')) : null,
    ].filter(Boolean));
  }
  $app.replaceChildren(...[
    statsTabs('#/toistuvat'),
    h('div', { class: 'page-head' }, h('div', null, h('h1', null, 'Toistuvat asiakkuudet'),
      h('p', { class: 'muted' }, 'Asiakkaat (yksilökirjausten tunnisteet ja ryhmäkirjausten nimimerkit), joilla on vähintään kaksi kohtaamista valitulla aikavälillä samassa hankkeessa. Näkymä kertoo, kuinka paljon työtä asiakkaan tukeminen ja kiinnittyminen palveluihin vaatii. Kaikki luvut ovat koosteita.'))),
    staffFilterBar(load, recState), box].filter(Boolean));
  await load();
}

// --- Ohjauspalveluiden ylläpito
async function viewServices() {
  const { services } = await api('/referral-services');
  const name = h('input', { type: 'text', id: 'sv-new', placeholder: 'Uuden palvelun nimi', maxlength: '80' });
  const msg = h('div', { class: 'notice err', hidden: true });
  const save = async (sv, body) => { try { await api('/referral-services/' + sv.id, { method: 'PUT', body }); state.form = null; toast('Tallennettu.'); viewServices(); } catch (ex) { toast(ex.message, true); } };
  $app.replaceChildren(adminTabs('#/hallinta/ohjauspalvelut'),
    h('p', { class: 'muted' }, 'Palvelut, joihin asiakkaita ohjataan. Lista näkyy lomakkeella yksilökohtaamisissa. Käytössä olleita palveluita ei poisteta, vaan ne otetaan pois käytöstä.'),
    h('div', { class: 'card' }, h('div', { class: 'actions' }, name, h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
      try { await api('/referral-services', { method: 'POST', body: { name: name.value } }); state.form = null; toast('Lisätty.'); viewServices(); }
      catch (ex) { msg.textContent = ex.message; msg.hidden = false; } } }, '+ Lisää palvelu')), msg),
    h('div', { class: 'q-group card' }, services.map((sv, i) => h('div', { class: 'q-item' + (sv.active ? '' : ' inactive') },
      h('div', { class: 'q-main' }, h('strong', null, sv.name),
        h('div', { class: 'q-meta' }, !sv.active ? h('span', { class: 'badge grey' }, 'Ei käytössä') : null, h('span', { class: 'badge grey' }, `${fmtNum(sv.referral_count)} ohjausta`))),
      h('div', { class: 'q-ctrl' },
        h('button', { class: 'btn btn-secondary btn-sm', type: 'button', disabled: i === 0, 'aria-label': 'Siirrä ylös', onclick: () => save(sv, { name: sv.name, active: !!sv.active, sort: services[i - 1].sort - 1 }) }, '↑'),
        h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => {
          const input = h('input', { type: 'text', value: sv.name, class: 'grow' });
          const row = h('div', { class: 'actions grow' }, input, h('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => save(sv, { name: input.value, active: !!sv.active }) }, 'Tallenna'));
          const item = document.querySelectorAll('.q-item')[i]; item.querySelector('.q-main').replaceChildren(row); input.focus(); } }, 'Nimeä'),
        h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => save(sv, { name: sv.name, active: !sv.active }) }, sv.active ? 'Poista käytöstä' : 'Ota käyttöön'))))));
}

// ---------------------------------------------------------------------------
// Excel-vienti
// ---------------------------------------------------------------------------
async function viewExport() {
  $app.classList.add('container');
  const me = state.me;
  const year = me.today.slice(0, 4);
  const from = h('input', { type: 'date', id: 'x-from', value: `${year}-01-01` });
  const to = h('input', { type: 'date', id: 'x-to', value: me.today });
  const all = h('input', { type: 'checkbox', checked: true });
  const boxes = me.projects.map(p => ({ p, el: h('input', { type: 'checkbox', checked: true, value: p.id }) }));
  all.addEventListener('change', () => boxes.forEach(b => { b.el.checked = all.checked; }));
  boxes.forEach(b => b.el.addEventListener('change', () => { all.checked = boxes.every(x => x.el.checked); }));
  const err = h('div', { class: 'notice err', hidden: true });

  $app.replaceChildren(h('div', { class: 'narrow' },
    h('h1', null, 'Raakadatan vienti Exceliin'),
    h('p', { class: 'muted' }, 'Jokainen lomaketallennus on omalla rivillään ja jokainen kysymys omassa sarakkeessaan. Ryhmäkirjaus säilyy yhtenä rivinä. Yksilökohtaamisten nimimerkit eivät sisälly vientiin.'),
    h('div', { class: 'card' },
      h('div', { class: 'row' }, h('div', { class: 'field' }, h('label', { for: 'x-from' }, 'Alkupäivä'), from),
        h('div', { class: 'field' }, h('label', { for: 'x-to' }, 'Loppupäivä'), to)),
      h('div', { class: 'field' }, h('div', { class: 'label' }, 'Hankkeet'),
        h('div', { class: 'options' }, h('label', { class: 'opt' }, all, h('span', null, h('strong', null, 'Kaikki hankkeet'))),
          h('div', { class: 'checks' }, boxes.map(b => h('label', { class: 'opt' }, b.el, h('span', null, b.p.name)))))),
      err,
      h('button', { class: 'btn btn-primary btn-lg', type: 'button', onclick: () => {
        err.hidden = true;
        const ids = boxes.filter(b => b.el.checked).map(b => b.p.id);
        if (!from.value || !to.value || from.value > to.value) { err.textContent = 'Tarkista aikaväli.'; err.hidden = false; return; }
        if (!ids.length) { err.textContent = 'Valitse vähintään yksi hanke.'; err.hidden = false; return; }
        const qs = new URLSearchParams({ from: from.value, to: to.value, projects: all.checked ? '' : ids.join(',') });
        window.location.href = '/api/export?' + qs;
      } }, 'Lataa Excel-tiedosto'))));
}

// ---------------------------------------------------------------------------
// Hallinta
// ---------------------------------------------------------------------------
// Ensimmäinen näkymä, johon roolilla on oikeus
function homeHash(p) {
  if (p.record) return '#/kirjaa';
  if (p.dashScope !== 'none') return '#/tilastot';
  if (p.staffScope !== 'none') return '#/tyontekijat';
  if (p.viewScope !== 'none') return '#/kirjaukset';
  if (p.exportScope !== 'none') return '#/vienti';
  return adminHome(p) || '#/kirjaa';
}
function adminHome(p) {
  if (p.manageQuestions) return '#/hallinta/kysymykset';
  if (p.manageProjects) return '#/hallinta/hankkeet';
  if (p.manageUsers) return '#/hallinta/kayttajat';
  return null;
}

// Oikeuksien tiivistelmä selkokielellä (käyttäjä- ja roolieditori)
const SCOPE_TEXT = { all: 'kaikki', projects: 'omat hankkeet', own: 'omat', none: null };
function permissionSummary(p, isAdmin) {
  if (isAdmin) return 'Kaikki oikeudet. Hankevalinnat eivät rajoita adminia.';
  const parts = [];
  if (p.record) parts.push('kirjaa omiin hankkeisiin');
  const sc = (k, label) => { if (p[k] && p[k] !== 'none') parts.push(`${label}: ${SCOPE_TEXT[p[k]]}`); };
  sc('viewScope', 'selaa kirjauksia'); sc('editScope', 'korjaa'); sc('deleteScope', 'poistaa');
  sc('dashScope', 'tilastot');
  if (p.staffScope && p.staffScope !== 'none') parts.push('työntekijäseuranta' + (p.staffScope === 'own' ? ' (muista kuin säätiöläisistä vain yhteismäärät)' : p.staffScope === 'projects' ? ' (omien hankkeiden tuntityöntekijät)' : ''));
  sc('exportScope', 'Excel-vienti'); sc('pathScope', 'asiakaspolut');
  const adm = [p.manageQuestions && 'kysymykset', p.manageProjects && 'hankkeet', p.manageUsers && 'käyttäjät ja roolit'].filter(Boolean);
  if (adm.length) parts.push('ylläpito: ' + adm.join(', '));
  if (!parts.length) return 'Ei oikeuksia.';
  const t = parts.join('; ');
  return t[0].toUpperCase() + t.slice(1) + '.';
}

// --- Roolit ja oikeudet
async function viewRoles() {
  $app.classList.add('container');
  const { roles, fields, recorderRoles } = await api('/roles');
  const editorBox = h('div');
  const SCOPE_LABELS = { none: 'Ei', own: 'Omat', projects: 'Omat hankkeet', all: 'Kaikki' };
  const STAFF_LABELS = { none: 'Ei', own: 'Säätiöläiset + muista yhteismäärät', projects: 'Säätiöläiset + omien hankkeiden muut', all: 'Kaikki' };

  function openEditor(r) {
    const isNew = !r;
    r = r || { label: '', description: '', recorder_index: 0, foundation: true, active: true, permissions: {}, builtin: false, users: 0 };
    const locked = !!r.locked;
    const label = h('input', { type: 'text', id: 'r-label', value: r.label, maxlength: 60, disabled: locked });
    const desc = h('input', { type: 'text', id: 'r-desc', value: r.description || '', maxlength: 200, disabled: locked });
    const recorder = h('select', { id: 'r-rec', disabled: locked }, recorderRoles.map((t, i) => h('option', { value: i, selected: i === r.recorder_index }, t)));
    const foundation = h('input', { type: 'checkbox', checked: !!r.foundation, disabled: locked });
    const active = h('input', { type: 'checkbox', checked: !!r.active, disabled: locked });
    const inputs = {};
    const summary = h('p', { class: 'help' });
    const read = () => Object.fromEntries(fields.map(f => [f.key, f.type === 'bool' ? inputs[f.key].checked : inputs[f.key].value]));
    const sync = () => summary.replaceChildren(permissionSummary(read(), locked));
    const groups = [...new Set(fields.map(f => f.group))];
    const permBox = h('div', { class: 'perm-grid' }, groups.map(g => h('fieldset', { class: 'perm-group' }, h('legend', null, g),
      fields.filter(f => f.group === g).map(f => {
        const id = 'r-' + f.key;
        if (f.type === 'bool') {
          inputs[f.key] = h('input', { type: 'checkbox', id, checked: !!r.permissions[f.key], disabled: locked, onchange: sync });
          return h('label', { class: 'switch perm-row' }, inputs[f.key], f.label);
        }
        const labels = f.key === 'staffScope' ? STAFF_LABELS : SCOPE_LABELS;
        inputs[f.key] = h('select', { id, disabled: locked, onchange: sync }, f.values.map(v => h('option', { value: v, selected: (r.permissions[f.key] || 'none') === v }, labels[v])));
        return h('div', { class: 'field perm-row' }, h('label', { for: id }, f.label), inputs[f.key]);
      }))));
    sync();
    const msg = h('div', { class: 'notice', hidden: true });
    editorBox.replaceChildren(h('div', { class: 'card editor' },
      h('h2', null, isNew ? 'Uusi rooli' : `Muokkaa roolia: ${r.label}`),
      locked ? h('div', { class: 'notice' }, 'Admin-roolilla on aina kaikki oikeudet, eikä sitä voi muuttaa.') : null,
      h('div', { class: 'row' }, h('div', { class: 'field' }, h('label', { for: 'r-label' }, 'Roolin nimi'), label),
        h('div', { class: 'field' }, h('label', { for: 'r-desc' }, 'Kuvaus'), desc)),
      h('div', { class: 'field' }, h('label', { class: 'switch' }, foundation, 'A-klinikkasäätiön työntekijä'),
        h('p', { class: 'help help-below' }, 'Säätiöläiset näkyvät työntekijäseurannassa kaikille nimeltä ja kaikkien hankkeiden luvuin. Muut kirjaajat (esim. tuntityöntekijät) näkyvät katsojan oikeuksien mukaan.')),
      h('div', { class: 'field' }, h('label', { for: 'r-rec' }, 'Kirjauksiin tallentuva kirjaajan rooli'), recorder),
      !isNew ? h('p', { class: 'help' }, 'Roolin tunniste (Entra ID -sovellusroolin arvo): ', h('code', null, r.key)) : null,
      h('h3', null, 'Oikeudet'), summary, permBox,
      h('p', { class: 'help' }, '”Omat hankkeet” tarkoittaa käyttäjälle valittuja hankkeita (Käyttäjät-välilehti). Korjaus- ja poisto-oikeus voi olla enintään yhtä laaja kuin selausoikeus.'),
      !isNew ? h('div', { class: 'field' }, h('label', { class: 'switch' }, active, 'Rooli käytössä'),
        r.users ? h('p', { class: 'help help-below' }, `Roolissa on ${r.users} aktiivista käyttäjää. Roolin voi poistaa käytöstä vasta, kun heille on vaihdettu toinen rooli.`) : null) : null,
      msg,
      locked ? h('div', { class: 'actions' }, h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => editorBox.replaceChildren() }, 'Sulje')) :
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
          const body = { label: label.value, description: desc.value, recorder_index: Number(recorder.value), foundation: foundation.checked, active: active.checked, permissions: read() };
          try {
            if (isNew) await api('/roles', { method: 'POST', body }); else await api('/roles/' + r.key, { method: 'PUT', body });
            await loadMe(); toast(isNew ? 'Rooli luotu.' : 'Tallennettu.'); viewRoles();
          } catch (ex) { msg.className = 'notice err'; msg.textContent = ex.message; msg.hidden = false; }
        } }, isNew ? 'Luo rooli' : 'Tallenna'),
        !isNew && !r.builtin && !r.users ? h('button', { class: 'btn btn-secondary', type: 'button', onclick: async (ev) => {
          const b = ev.currentTarget;
          if (!b.classList.contains('confirming')) { b.classList.add('confirming'); b.textContent = 'Vahvista poisto'; return; }
          try { await api('/roles/' + r.key, { method: 'DELETE' }); await loadMe(); toast('Rooli poistettu.'); viewRoles(); }
          catch (ex) { toast(ex.message, true); }
        } }, 'Poista rooli') : null,
        h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => editorBox.replaceChildren() }, 'Peruuta'))));
    editorBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  $app.replaceChildren(adminTabs('#/hallinta/roolit'),
    h('div', { class: 'page-head' }, h('p', { class: 'muted' }, 'Roolit määräävät, mitä käyttäjä näkee ja voi tehdä. Käyttäjälle valitaan rooli Käyttäjät-sivulla.'),
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openEditor(null) }, '+ Uusi rooli')),
    editorBox,
    h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, 'Rooli'), h('th', null, 'Oikeudet'), h('th', { class: 'num' }, 'Käyttäjiä'), h('th', null, 'Tila'))),
      h('tbody', null, roles.map(r => h('tr', { class: 'clickable' + (r.active ? '' : ' dim'), tabindex: '0', onclick: () => openEditor(r), onkeydown: (e) => { if (e.key === 'Enter') openEditor(r); } },
        h('td', null, h('strong', null, r.label), r.description ? h('div', { class: 'small muted' }, r.description) : null,
          r.foundation ? h('span', { class: 'badge blue' }, 'Säätiöläinen') : null),
        h('td', { class: 'small' }, permissionSummary(r.permissions, r.locked)),
        h('td', { class: 'num' }, fmtNum(r.users)),
        h('td', null, r.active ? h('span', { class: 'badge green' }, 'Käytössä') : h('span', { class: 'badge grey' }, 'Pois käytöstä'))))))));
}

// Asetusten siirto ympäristöstä toiseen (esim. testiympäristö → tuotanto)
async function viewConfigTransfer() {
  const result = h('div');
  const err = h('div', { class: 'notice err', hidden: true });
  const fileInput = h('input', { type: 'file', accept: '.json,application/json', id: 'cfg-file' });
  let data = null;
  const showErr = (m) => { err.textContent = m; err.hidden = false; };
  const list = (items, fmt) => h('ul', { class: 'cfg-list' }, items.slice(0, 50).map(i => h('li', null, fmt(i))),
    items.length > 50 ? h('li', { class: 'muted' }, `… ja ${items.length - 50} muuta`) : null);
  const FIELD = { name: 'nimi', label: 'otsikko', help: 'ohje', options: 'vaihtoehdot', required: 'pakollisuus', applies: 'kirjaustyypit', show_if: 'näyttöehto',
    sort: 'järjestys', active: 'käytössä', project_code: 'hanke', type: 'tyyppi', color: 'väri', digital: 'digihanke', description: 'kuvaus', count_label: 'määräkentän nimi',
    kind: 'laji', recorder_index: 'rooli', min_value: 'pienin arvo', digital_mode: 'digialustalla', digital_value: 'digiarvo', suggest: 'ehdotukset', free_text_warning: 'tunnistetietovaroitus' };
  function render(plan, applied) {
    const nothing = plan.total === 0;
    result.replaceChildren(
      h('div', { class: 'notice ' + (applied ? 'ok' : nothing ? 'info' : 'warn') }, applied
        ? `Asetukset tuotu: ${fmtNum(plan.total)} muutosta tehty.`
        : nothing ? 'Tämän ympäristön asetukset ovat jo samat kuin tiedostossa.'
          : `Tuonti tekee ${fmtNum(plan.total)} muutosta. Tarkista alta ja hyväksy.`,
        plan.exported_at ? h('div', { class: 'small muted' }, `Tiedosto viety ${new Date(plan.exported_at).toLocaleString('fi-FI')}`) : null),
      ...plan.sections.map(sec => h('div', { class: 'card' },
        h('h2', null, sec.label, ' ', h('span', { class: 'badge grey' }, `${fmtNum(sec.unchanged)} ennallaan`)),
        !sec.create.length && !sec.update.length && !sec.deactivate.length ? h('p', { class: 'muted' }, 'Ei muutoksia.') : null,
        sec.create.length ? [h('h3', null, `Lisätään (${sec.create.length})`), list(sec.create, i => i.name)] : null,
        sec.update.length ? [h('h3', null, `Päivitetään (${sec.update.length})`), list(sec.update, i => [i.name, h('span', { class: 'muted' }, ' – ' + i.fields.map(f => FIELD[f] || f).join(', '))])] : null,
        sec.deactivate.length ? [h('h3', null, `Poistetaan käytöstä (${sec.deactivate.length})`), list(sec.deactivate, i => i.name),
          h('p', { class: 'help small' }, 'Näitä ei ole tiedostossa. Ne otetaan pois käytöstä mutta säilyvät, joten vanhat kirjaukset eivät muutu.')] : null)),
      !applied && !nothing ? h('div', { class: 'actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async (e) => {
          e.target.disabled = true;
          try { const r = await api('/admin/config/import', { method: 'POST', body: { data, apply: true } }); state.form = null; render(r, true); toast('Asetukset tuotu.'); }
          catch (ex) { showErr(ex.message); e.target.disabled = false; } } }, 'Hyväksy ja tuo asetukset'),
        h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => { data = null; fileInput.value = ''; result.replaceChildren(); } }, 'Peruuta')) : null);
  }
  fileInput.addEventListener('change', async () => {
    err.hidden = true; result.replaceChildren();
    const f = fileInput.files[0]; if (!f) return;
    try { data = JSON.parse(await f.text()); } catch { showErr('Tiedostoa ei voitu lukea. Valitse tästä sovelluksesta ladattu asetustiedosto (.json).'); return; }
    result.replaceChildren(h('div', { class: 'loading' }, 'Verrataan…'));
    try { render(await api('/admin/config/import', { method: 'POST', body: { data, apply: false } }), false); }
    catch (ex) { result.replaceChildren(); showErr(ex.message); }
  });
  $app.replaceChildren(adminTabs('#/hallinta/siirto'),
    h('p', { class: 'muted' }, 'Siirrä lomakkeen asetukset ympäristöstä toiseen, esimerkiksi testiympäristöstä tuotantoon. Mukana ovat hankkeet, kirjaustyypit, toteuttajat, ohjauspalvelut ja kysymykset vaihtoehtoineen. Käyttäjiä, rooleja, toimintoja ja kirjauksia ei siirretä.'),
    h('div', { class: 'card' }, h('h2', null, '1. Vie asetukset'),
      h('p', null, 'Lataa tämän ympäristön asetukset tiedostoksi.'),
      h('a', { class: 'btn btn-secondary', href: '/api/admin/config/export' }, icon('download'), ' Lataa asetustiedosto')),
    h('div', { class: 'card' }, h('h2', null, '2. Tuo asetukset'),
      h('p', null, 'Valitse toisesta ympäristöstä ladattu tiedosto. Näet muutokset ennen kuin mitään tallennetaan. Tiedosto on lähde: tämän ympäristön asetukset muutetaan sen mukaisiksi.'),
      h('div', { class: 'field' }, h('label', { for: 'cfg-file' }, 'Asetustiedosto (.json)'), fileInput), err),
    result);
}

// Hallinnan sivut ryhmiteltyinä; näkyvät sivupalkissa Hallinta-kohdan alla (oikeuksien mukaan)
const ADMIN_SECTIONS = [
  { title: 'Lomake', items: [
    ['#/hallinta/kysymykset', 'Kysymykset', (p) => p.manageQuestions],
    ['#/hallinta/kirjaustyypit', 'Kirjaustyypit', (p) => p.manageQuestions],
    ['#/hallinta/toteuttajat', 'Toteuttajat', (p) => p.manageQuestions],
    ['#/hallinta/ohjauspalvelut', 'Ohjauspalvelut', (p) => p.manageQuestions],
    ['#/hallinta/suodattimet', 'Tilastojen suodattimet', (p) => p.manageQuestions],
    ['#/hallinta/hankkeet', 'Hankkeet', (p) => p.manageProjects]] },
  { title: 'Käyttäjät', items: [
    ['#/hallinta/kayttajat', 'Käyttäjät', (p) => p.manageUsers],
    ['#/hallinta/roolit', 'Roolit', (p) => p.manageUsers]] },
  { title: 'Järjestelmä', items: [
    ['#/hallinta/toiminnot', 'Toiminnot', (p) => p.manageUsers],
    ['#/hallinta/siirto', 'Asetusten siirto', (p) => p.manageQuestions && p.manageProjects],
    ['#/hallinta/testidata', 'Testidata', (p) => p.manageUsers],
    ['#/hallinta/loki', 'Tapahtumaloki', (p) => p.manageUsers],
    ['#/hallinta/virheloki', 'Virheloki', (p) => p.manageUsers]] },
];
const adminSections = (p) => ADMIN_SECTIONS.map(sec => ({ ...sec, items: sec.items.filter(([, , ok]) => ok(p)) })).filter(sec => sec.items.length);
// Hallinnan sivun otsikko (sivut valitaan sivupalkista)
function adminTabs(active) {
  const item = ADMIN_SECTIONS.flatMap(sec => sec.items.map(it => [...it, sec.title])).find(([href]) => href === active);
  return h('div', { class: 'admin-head' }, h('p', { class: 'admin-crumb' }, 'Hallinta', item ? ` · ${item[3]}` : ''), h('h1', null, item ? item[1] : 'Hallinta'));
}

// --- Käyttäjät
const userFilter = { q: '', role: '', project: '', status: '' };
async function viewUsers() {
  $app.classList.add('container');
  const [{ users }, { projects }, cfg, roleData] = await Promise.all([api('/users'), api('/projects'), api('/auth/config'), api('/roles')]);
  const roles = state.me.roles;
  const roleMeta = Object.fromEntries(roleData.roles.map(r => [r.key, r]));
  const METHODS = { entra: 'Säätiön Microsoft-tunnus (Entra ID)', local: 'Sähköposti + salasana + todennussovellus' };
  // Säätiöläisille oletuksena Microsoft-tunnus, muille sähköposti + salasana + MFA
  const defaultMethod = (r) => (!(roleMeta[r] || {}).foundation || !cfg.entra ? 'local' : 'entra');
  const defaultRole = roleMeta.hanketyontekija && roleMeta.hanketyontekija.active ? 'hanketyontekija' : roleData.roles.find(r => r.active).key;
  const editorBox = h('div');
  const pname = (id) => (projects.find(p => p.id === id) || {}).name || '?';

  function openEditor(u) {
    const isNew = !u;
    u = u || { name: '', email: '', role: defaultRole, active: 1, project_ids: [], auth_method: defaultMethod(defaultRole) };
    const method = h('select', { id: 'u-method' }, Object.entries(METHODS).map(([k, v]) => h('option', { value: k, selected: k === u.auth_method }, v)));
    let methodTouched = !isNew;
    const methodHelp = h('p', { class: 'help help-below' });
    const syncMethod = () => methodHelp.replaceChildren(method.value === 'entra'
      ? (cfg.entra ? 'Kirjautuu säätiön Microsoft-tunnuksella. Sähköpostin on oltava sama kuin Microsoft-tunnuksessa. Kaksivaiheinen tunnistautuminen hoidetaan Microsoftin puolella.'
        : h('span', { class: 'warn-text' }, 'Microsoft-kirjautumista ei ole vielä otettu käyttöön palvelimella. Tunnus toimii, kun Entra ID -asetukset on tehty.'))
      : 'Saa väliaikaisen salasanan. Ensimmäisellä kirjautumisella otetaan käyttöön todennussovellus (esim. Microsoft Authenticator).');
    method.addEventListener('change', () => { methodTouched = true; syncMethod(); });
    const name = h('input', { type: 'text', id: 'u-name', value: u.name });
    const email = h('input', { type: 'email', id: 'u-email', value: u.email });
    const role = h('select', { id: 'u-role' }, roleData.roles.filter(r => r.active || r.key === u.role).map(r => h('option', { value: r.key, selected: r.key === u.role }, r.label)));
    const active = h('input', { type: 'checkbox', checked: !!u.active });
    const pboxes = projects.map(p => ({ id: p.id, el: h('input', { type: 'checkbox', checked: u.project_ids.includes(p.id) }) }));
    const msg = h('div', { class: 'notice', hidden: true });
    const roleHelp = h('p', { class: 'help' });
    const syncHelp = () => {
      const r = roleMeta[role.value] || {};
      roleHelp.replaceChildren(r.description ? h('strong', null, r.description + '. ') : null, permissionSummary(r.permissions || {}, role.value === 'admin'), ' ',
        r.permissions && r.permissions.record ? h('span', { class: 'muted' }, `Kirjauksiin tallentuu: ”${r.recorder_role}”.`) : null);
    };
    role.addEventListener('change', () => { syncHelp(); if (!methodTouched) { method.value = defaultMethod(role.value); syncMethod(); } }); syncHelp(); syncMethod();

    editorBox.replaceChildren(h('div', { class: 'card editor' },
      h('h2', null, isNew ? 'Uusi käyttäjä' : 'Muokkaa käyttäjää'),
      h('div', { class: 'row' }, h('div', { class: 'field' }, h('label', { for: 'u-name' }, 'Nimi'), name),
        h('div', { class: 'field' }, h('label', { for: 'u-email' }, 'Sähköposti (käyttäjätunnus)'), email)),
      h('div', { class: 'field' }, h('label', { for: 'u-role' }, 'Rooli'), roleHelp, role),
      h('div', { class: 'field' }, h('label', { for: 'u-method' }, 'Kirjautumistapa'), method, methodHelp),
      h('div', { class: 'field' }, h('div', { class: 'label' }, 'Hankkeet'), h('div', { class: 'checks' },
        pboxes.map(b => h('label', { class: 'opt' }, b.el, h('span', null, pname(b.id)))))),
      !isNew ? h('div', { class: 'field' }, h('label', { class: 'switch' }, active, 'Tunnus käytössä')) : null,
      msg,
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
          const body = { name: name.value, email: email.value, role: role.value, active: active.checked, auth_method: method.value, project_ids: pboxes.filter(b => b.el.checked).map(b => b.id) };
          try {
            if (isNew) {
              const r = await api('/users', { method: 'POST', body });
              if (r.temporaryPassword) showTemp(`Käyttäjä luotu. Väliaikainen salasana:`, r.temporaryPassword);
              else { toast('Käyttäjä luotu. Hän kirjautuu Microsoft-tunnuksella.'); viewUsers(); }
            } else {
              const r = await api('/users/' + u.id, { method: 'PUT', body });
              if (r.temporaryPassword) showTemp(`Kirjautumistapa vaihdettu. Väliaikainen salasana:`, r.temporaryPassword);
              else { toast('Tallennettu.'); viewUsers(); }
            }
          } catch (ex) { msg.className = 'notice err'; msg.textContent = ex.message; msg.hidden = false; }
        } }, isNew ? 'Luo käyttäjä' : 'Tallenna'),
        !isNew && u.auth_method === 'local' ? h('button', { class: 'btn btn-secondary', type: 'button', onclick: async () => {
          try { const r = await api(`/users/${u.id}/reset-password`, { method: 'POST' }); showTemp(`Salasana nollattu käyttäjälle ${u.name}. Uusi väliaikainen salasana:`, r.temporaryPassword); }
          catch (ex) { toast(ex.message, true); }
        } }, 'Nollaa salasana') : null,
        !isNew && u.auth_method === 'local' && u.mfa_enabled ? h('button', { class: 'btn btn-secondary', type: 'button', onclick: async (ev) => {
          const b = ev.currentTarget;
          if (!b.classList.contains('confirming')) { b.classList.add('confirming'); b.textContent = 'Vahvista: nollaa todennussovellus'; return; }
          try { await api(`/users/${u.id}/reset-mfa`, { method: 'POST' }); toast(`${u.name} ottaa todennussovelluksen uudelleen käyttöön seuraavalla kirjautumisella.`); viewUsers(); }
          catch (ex) { toast(ex.message, true); }
        } }, 'Nollaa todennussovellus') : null,
        h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => editorBox.replaceChildren() }, 'Peruuta'))));
    editorBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
    name.focus();
  }
  function showTemp(text, pw) {
    editorBox.replaceChildren(h('div', { class: 'notice ok' }, h('p', null, text), h('p', null, h('span', { class: 'secret' }, pw)),
      h('p', { class: 'small' }, 'Toimita salasana käyttäjälle turvallista kanavaa pitkin. Salasana näytetään vain kerran, ja käyttäjä vaihtaa sen ensimmäisellä kirjautumisella.'),
      h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => viewUsers() }, 'Valmis')));
  }

  // Haku ja rajaukset (säilyvät, kun palataan näkymään)
  const f = userFilter;
  const norm = (v) => String(v || '').toLocaleLowerCase('fi').normalize('NFD').replace(/\p{M}+/gu, '');
  const matches = (u) => {
    const q = norm(f.q).trim();
    if (q && !q.split(/\s+/).every(w => norm(u.name).includes(w) || norm(u.email).includes(w))) return false;
    if (f.role && u.role !== f.role) return false;
    if (f.project && !(u.role === 'admin' || u.project_ids.includes(Number(f.project)))) return false;
    if (f.status === 'active' && !u.active) return false;
    if (f.status === 'closed' && u.active) return false;
    if (f.status === 'nomfa' && !(u.active && u.auth_method === 'local' && !u.mfa_enabled)) return false;
    if (f.status === 'never' && u.last_login_at) return false;
    return true;
  };
  const tbody = h('tbody');
  const count = h('p', { class: 'muted' });
  const drawRows = () => {
    const list = users.filter(matches).sort((a, b) => a.name.localeCompare(b.name, 'fi'));
    count.textContent = list.length === users.length ? `${users.length} käyttäjää` : `${list.length} / ${users.length} käyttäjää`;
    tbody.replaceChildren(...(list.length ? list.map(u => h('tr', { class: 'clickable' + (u.active ? '' : ' dim'), tabindex: '0', onclick: () => openEditor(u), onkeydown: (e) => { if (e.key === 'Enter') openEditor(u); } },
      h('td', null, h('strong', null, u.name)), h('td', null, u.email), h('td', null, h('span', { class: 'badge blue' }, roles[u.role] || u.role)),
      h('td', { class: 'small' }, u.auth_method === 'entra' ? 'Microsoft' : ['Salasana', ' ', u.mfa_enabled ? h('span', { class: 'badge green' }, 'MFA') : h('span', { class: 'badge grey' }, 'MFA ei vielä')]),
      h('td', { class: 'small' }, u.role === 'admin' ? 'Kaikki' : u.project_ids.map(pname).join(', ') || h('span', { class: 'badge red' }, 'Ei hankkeita')),
      h('td', { class: 'small muted' }, u.last_login_at ? fmtDateTime(u.last_login_at) : '–'),
      h('td', null, u.active ? h('span', { class: 'badge green' }, 'Käytössä') : h('span', { class: 'badge grey' }, 'Suljettu'))))
      : [h('tr', null, h('td', { colspan: 7, class: 'muted' }, 'Ei hakua vastaavia käyttäjiä.'))]));
  };
  const search = h('input', { type: 'text', inputmode: 'search', id: 'u-search', value: f.q, placeholder: 'Nimi tai sähköposti', autocomplete: 'off',
    oninput: (e) => { f.q = e.target.value; drawRows(); } });
  const sel = (key, id, first, opts) => { const el = h('select', { id }, h('option', { value: '' }, first), opts.map(([v, t]) => h('option', { value: v, selected: String(f[key]) === String(v) }, t)));
    el.addEventListener('change', () => { f[key] = el.value; drawRows(); }); return el; };
  drawRows();
  $app.replaceChildren(adminTabs('#/hallinta/kayttajat'),
    h('div', { class: 'page-head' }, count,
      h('div', { class: 'actions' },
        h('a', { class: 'btn btn-secondary', href: '/api/users/export.xlsx', title: 'Käyttäjät ja roolit Exceliin (ei salasanoja). Tiedosto sisältää henkilötietoja.' }, icon('download'), ' Lataa Excel'),
        h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openEditor(null) }, '+ Uusi käyttäjä'))),
    h('div', { class: 'card' }, h('div', { class: 'filters' },
      h('div', { class: 'field' }, h('label', { for: 'u-search' }, 'Hae'), search),
      h('div', { class: 'field' }, h('label', { for: 'u-role' + '-f' }, 'Rooli'), sel('role', 'u-role-f', 'Kaikki roolit', Object.entries(roles))),
      h('div', { class: 'field' }, h('label', { for: 'u-proj-f' }, 'Hanke'), sel('project', 'u-proj-f', 'Kaikki hankkeet', projects.map(p => [p.id, p.name]))),
      h('div', { class: 'field' }, h('label', { for: 'u-status-f' }, 'Tila'), sel('status', 'u-status-f', 'Kaikki', [['active', 'Käytössä'], ['closed', 'Suljettu'], ['nomfa', 'Todennussovellus ottamatta käyttöön'], ['never', 'Ei ole kirjautunut']]))),
      h('p', { class: 'help' }, 'Todennussovelluksen (MFA) nollaus: avaa käyttäjä ja valitse ”Nollaa todennussovellus”. Käyttäjä ottaa sovelluksen uudelleen käyttöön seuraavalla kirjautumisella.')),
    editorBox,
    h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, 'Nimi'), h('th', null, 'Sähköposti'), h('th', null, 'Rooli'), h('th', null, 'Kirjautuminen'), h('th', null, 'Hankkeet'), h('th', null, 'Viimeksi kirjautunut'), h('th', null, 'Tila'))),
      tbody)));
  if (f.q) { search.focus(); search.setSelectionRange(f.q.length, f.q.length); }
}

// --- Hankkeet
async function viewProjects() {
  $app.classList.add('container');
  const { projects } = await api('/projects');
  const editorBox = h('div');
  function openEditor(p) {
    const isNew = !p;
    const code = h('input', { type: 'text', id: 'p-code', value: p ? p.code : '', disabled: !isNew, maxlength: '20' });
    const name = h('input', { type: 'text', id: 'p-name', value: p ? p.name : '' });
    const active = h('input', { type: 'checkbox', checked: p ? !!p.active : true });
    const msg = h('div', { class: 'notice err', hidden: true });
    // Teemaväri: 1–2 väriä säätiön paletista tai vapaasti
    let colors = projectColors(p);
    const preview = h('div', { class: 'options project-cards color-preview' });
    const colorBox = h('div');
    const drawColors = () => {
      const slot = (i) => {
        const inp = h('input', { type: 'color', value: colors[i] || '#0037d3', 'aria-label': i ? 'Toinen väri' : 'Väri' });
        inp.addEventListener('input', () => { colors[i] = inp.value; drawPreview(); });
        return h('div', { class: 'color-slot' }, inp,
          h('div', { class: 'swatches', role: 'group', 'aria-label': 'Säätiön värit' }, BRAND_SWATCHES.map(([c, n]) => {
            const b = h('button', { type: 'button', class: 'swatch' + (colors[i] === c ? ' on' : ''), title: n, 'aria-label': n, 'aria-pressed': String(colors[i] === c), onclick: () => { colors[i] = c; drawColors(); } });
            b.style.background = c; return b; })));
      };
      colorBox.replaceChildren(...[
        colors.length ? slot(0) : null,
        colors.length > 1 ? slot(1) : null,
        h('div', { class: 'actions' },
          !colors.length ? h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => { colors = ['#0037d3']; drawColors(); } }, 'Lisää väri') : null,
          colors.length === 1 ? h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => { colors.push('#00a0f4'); drawColors(); } }, 'Lisää toinen väri') : null,
          colors.length === 2 ? h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => { colors.pop(); drawColors(); } }, 'Poista toinen väri') : null,
          colors.length ? h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => { colors = []; drawColors(); } }, 'Ei väriä') : null),
      ].filter(Boolean));
      drawPreview();
    };
    const drawPreview = () => preview.replaceChildren(paintProject(h('label', { class: 'opt' }, h('input', { type: 'radio', name: 'pv', checked: false }),
      h('span', null, h('span', { class: 'opt-title' }, name.value || 'Hanke'))), { color: colors.join(',') }));
    name.addEventListener('input', drawPreview);
    drawColors();
    editorBox.replaceChildren(h('div', { class: 'card editor' }, h('h2', null, isNew ? 'Uusi hanke' : 'Muokkaa hanketta'),
      h('div', { class: 'row' },
        h('div', { class: 'field' }, h('label', { for: 'p-code' }, 'Tunnus'), h('p', { class: 'help' }, 'Pysyvä, esim. KATUKLINIKKA. Ei voi muuttaa myöhemmin.'), code),
        h('div', { class: 'field' }, h('label', { for: 'p-name' }, 'Nimi lomakkeella'), h('p', { class: 'help' }, 'Näkyy kirjaajille ja raporteissa.'), name)),
      h('div', { class: 'field' }, h('div', { class: 'label' }, 'Teemaväri'),
        h('p', { class: 'help' }, 'Näkyy raitana hankevalinnassa ja kirjauslistassa, jotta oman hankkeen löytää nopeasti. Digipalveluiden värit ovat niiden verkkosivuilta.'),
        colorBox, h('div', { class: 'label small' }, 'Esikatselu'), preview),
      !isNew ? h('div', { class: 'field' }, h('label', { class: 'switch' }, active, 'Käytössä (näkyy lomakkeella)'),
        h('p', { class: 'help' }, 'Käytöstä poistetun hankkeen vanhat kirjaukset säilyvät raporteissa.')) : null,
      msg, h('div', { class: 'actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
          try {
            if (isNew) await api('/projects', { method: 'POST', body: { code: code.value, name: name.value, color: colors.join(',') } });
            else await api('/projects/' + p.id, { method: 'PUT', body: { name: name.value, active: active.checked, color: colors.join(',') } });
            state.form = null; await loadMe(); toast('Tallennettu.'); viewProjects();
          } catch (ex) { msg.textContent = ex.message; msg.hidden = false; }
        } }, 'Tallenna'),
        h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => editorBox.replaceChildren() }, 'Peruuta'))));
    (isNew ? code : name).focus();
  }
  $app.replaceChildren(adminTabs('#/hallinta/hankkeet'),
    h('div', { class: 'page-head' }, h('p', { class: 'muted' }, 'Hankkeet näkyvät lomakkeen hankevalinnassa. Käyttäjät liitetään hankkeisiin Käyttäjät-sivulla.'),
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openEditor(null) }, '+ Uusi hanke')),
    editorBox,
    h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, 'Hanke'), h('th', null, 'Tunnus'), h('th', { class: 'num' }, 'Kirjauksia'), h('th', null, 'Tila'))),
      h('tbody', null, projects.map(p => h('tr', { class: 'clickable', tabindex: '0', onclick: () => openEditor(p), onkeydown: (e) => { if (e.key === 'Enter') openEditor(p); } },
        h('td', null, projectDot(p), h('strong', null, p.name)), h('td', { class: 'small' }, p.code), h('td', { class: 'num' }, fmtNum(p.encounter_rows)),
        h('td', null, p.active ? h('span', { class: 'badge green' }, 'Käytössä') : h('span', { class: 'badge grey' }, 'Ei käytössä'))))))));
}

// --- Kysymykset
async function viewQuestions() {
  $app.classList.add('container');
  const [{ questions }, { projects }] = await Promise.all([api('/questions'), api('/projects')]);
  const editorBox = h('div');
  const slug = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 30);

  function openEditor(q, projectId) {
    const isNew = !q;
    q = q || { label: '', help: '', type: 'choice', options: ['', ''], required: false, applies: null, show_if: null, active: true, project_id: projectId, answer_count: 0 };
    const proj = projects.find(p => p.id === q.project_id);
    const label = h('input', { type: 'text', id: 'q-label', value: q.label });
    const key = h('input', { type: 'text', id: 'q-key', value: q.key || '', disabled: !isNew });
    let keyTouched = false;
    key.addEventListener('input', () => { keyTouched = true; });
    label.addEventListener('input', () => { if (isNew && !keyTouched) key.value = ((proj ? proj.code.toLowerCase() + '_' : '') + slug(label.value)).slice(0, 40); });
    const help = h('textarea', { id: 'q-help', value: q.help || '' });
    const type = h('select', { id: 'q-type', disabled: !isNew && q.answer_count > 0 }, Object.entries(QTYPES).map(([k, v]) => h('option', { value: k, selected: k === q.type }, v)));
    // Näytetään: kaikissa tai valituissa kirjaustyypeissä
    const typeChecks = recordTypes().map(t => ({ key: t.key, el: h('input', { type: 'checkbox', checked: !q.applies || q.applies.includes(t.key) }) }));
    const appliesBox = h('div', { class: 'checks', role: 'group', 'aria-labelledby': 'l-applies' },
      typeChecks.map(c => h('label', { class: 'opt' }, c.el, h('span', null, typeLabel(c.key), recordType(c.key).active ? '' : ' (ei käytössä)'))));
    // Ehto: näytetään vain, jos toisen (valinta)kysymyksen vastaus tai toteuttajan rooli on jokin valituista
    const condSources = [{ key: '_toteuttaja', label: 'Kohtaamisen toteuttajan rooli', options: state.me.recorderRoles },
      ...questions.filter(x => ['choice', 'multichoice'].includes(x.type) && x.key !== q.key && (x.project_id == null || x.project_id === q.project_id))
        .map(x => ({ key: x.key, label: x.label, options: x.options }))];
    let cond = q.show_if ? { key: q.show_if.key, values: [...q.show_if.values] } : null;
    const condBox = h('div');
    const drawCond = () => {
      const srcSel = h('select', { id: 'q-cond' }, h('option', { value: '' }, 'Aina (ei ehtoa)'),
        condSources.map(c => h('option', { value: c.key, selected: cond && cond.key === c.key }, c.label)));
      srcSel.addEventListener('change', () => { cond = srcSel.value ? { key: srcSel.value, values: [] } : null; drawCond(); });
      const src = cond && condSources.find(c => c.key === cond.key);
      condBox.replaceChildren(...[srcSel,
        src ? h('div', { class: 'checks cond-values', role: 'group', 'aria-label': 'Ehdon arvot' }, (src.options || []).map(o => {
          const el = h('input', { type: 'checkbox', checked: cond.values.includes(String(o)) });
          el.addEventListener('change', () => { cond.values = el.checked ? [...cond.values, String(o)] : cond.values.filter(v => v !== String(o)); });
          return h('label', { class: 'opt' }, el, h('span', null, String(o))); })) : null].filter(Boolean));
    };
    drawCond();
    const minValue = h('input', { type: 'number', id: 'q-min', class: 'input-narrow', step: '1', value: q.min_value ?? 0 });
    const minField = h('div', { class: 'field' }, h('label', { for: 'q-min' }, 'Pienin sallittu arvo'), minValue);
    const syncMin = () => { minField.hidden = type.value !== 'number'; };
    type.addEventListener('change', syncMin); syncMin();
    const required = h('input', { type: 'checkbox', checked: q.required });
    const suggest = h('input', { type: 'checkbox', checked: !!q.suggest });
    const suggestLabel = h('label', { class: 'switch' }, suggest, 'Täydennysehdotukset');
    const syncSuggest = () => { suggestLabel.hidden = type.value !== 'text'; };
    type.addEventListener('change', syncSuggest); syncSuggest();
    const dmode = h('select', { id: 'q-dmode' }, [['show', 'Näytetään aina'], ['hide', `Piilotetaan, kun sijainti on ”${DIGITAL_LOCATION}”`]]
      .map(([v, t]) => h('option', { value: v, selected: (q.digital_mode === 'hide' ? 'hide' : 'show') === v }, t)));
    const active = h('input', { type: 'checkbox', checked: q.active });
    const optsBox = h('div', { class: 'options' });
    let opts = Array.isArray(q.options) && ['choice', 'multichoice'].includes(q.type) ? [...q.options] : ['', ''];
    const renderOpts = () => {
      const show = ['choice', 'multichoice'].includes(type.value);
      optField.hidden = !show;
      optsBox.replaceChildren(...opts.map((o, i) => h('div', { class: 'actions' },
        h('input', { type: 'text', value: o, 'aria-label': `Vaihtoehto ${i + 1}`, class: 'grow', oninput: (e) => { opts[i] = e.target.value; } }),
        h('button', { type: 'button', class: 'btn btn-secondary btn-sm', disabled: i === 0, onclick: () => { [opts[i - 1], opts[i]] = [opts[i], opts[i - 1]]; renderOpts(); } }, '↑'),
        h('button', { type: 'button', class: 'btn btn-danger btn-sm', onclick: () => { opts.splice(i, 1); renderOpts(); } }, 'Poista'))),
        h('div', null, h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => { opts.push(''); renderOpts(); } }, '+ Lisää vaihtoehto')));
    };
    const optField = h('div', { class: 'field' }, h('div', { class: 'label' }, 'Vastausvaihtoehdot'),
      q.answer_count ? h('p', { class: 'help' }, 'Vanhat vastaukset säilyvät sellaisinaan. Jos muutat vaihtoehdon tekstiä, aiemmat vastaukset jäävät vanhalle tekstille.') : null, optsBox);
    type.addEventListener('change', renderOpts);
    const msg = h('div', { class: 'notice err', hidden: true });

    editorBox.replaceChildren(h('div', { class: 'card editor' },
      h('h2', null, (isNew ? 'Uusi kysymys' : 'Muokkaa kysymystä') + ' – ' + (proj ? proj.name : 'Yhteiset kysymykset')),
      h('div', { class: 'field' }, h('label', { for: 'q-label' }, 'Kysymys'), label),
      h('div', { class: 'field' }, h('label', { for: 'q-help' }, 'Ohjeteksti (valinnainen)'), help),
      h('div', { class: 'row' },
        h('div', { class: 'field' }, h('label', { for: 'q-type' }, 'Tyyppi'), type,
          !isNew && q.answer_count ? h('p', { class: 'help small' }, 'Tyyppiä ei voi muuttaa, koska kysymykseen on vastattu.') : null),
        h('div', { class: 'field' }, h('label', { for: 'q-key' }, 'Pysyvä tunniste'), key, h('p', { class: 'help small' }, 'Raportoinnin sarakenimi. Ei muutu myöhemmin.'))),
      h('div', { class: 'field' }, h('div', { class: 'label', id: 'l-applies' }, 'Näytetään kirjaustyypeissä'), appliesBox),
      h('div', { class: 'field' }, h('label', { for: 'q-cond' }, 'Näytetään vain, jos'),
        h('p', { class: 'help' }, 'Esim. jatkokysymys vain, kun edelliseen on vastattu ”Kyllä”, tai vain ammattilaisten kirjauksissa.'), condBox),
      optField, minField,
      q.key !== 'sijainti' ? h('div', { class: 'field' }, h('label', { for: 'q-dmode' }, 'Digialustalla tapahtuneet kohtaamiset'),
        h('p', { class: 'help' }, 'Esim. kaupunkia ja kadunnimeä ei kysytä, kun kohtaamisen sijainniksi valitaan digialusta.'), dmode) : null,
      h('div', { class: 'actions field' }, h('label', { class: 'switch' }, required, 'Pakollinen'), suggestLabel,
        !isNew ? h('label', { class: 'switch' }, active, 'Käytössä lomakkeella') : null),
      msg,
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
          const chosen = typeChecks.filter(c => c.el.checked).map(c => c.key);
          if (!chosen.length) { msg.textContent = 'Valitse vähintään yksi kirjaustyyppi.'; msg.hidden = false; return; }
          if (cond && !cond.values.length) { msg.textContent = 'Valitse ehdolle vähintään yksi arvo tai ”Aina”.'; msg.hidden = false; return; }
          const body = { key: key.value, project_id: q.project_id ?? null, label: label.value, help: help.value, type: type.value,
            applies: chosen.length === typeChecks.length ? null : chosen, show_if: cond, min_value: type.value === 'number' ? Number(minValue.value || 0) : null,
            required: required.checked, active: active.checked, options: opts, suggest: type.value === 'text' && suggest.checked,
            digital_mode: q.key === 'sijainti' ? 'show' : dmode.value, digital_value: null };
          try {
            if (isNew) await api('/questions', { method: 'POST', body }); else await api('/questions/' + q.id, { method: 'PUT', body });
            state.form = null; toast('Tallennettu.'); viewQuestions();
          } catch (ex) { msg.textContent = ex.message; msg.hidden = false; }
        } }, 'Tallenna'),
        h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => editorBox.replaceChildren() }, 'Peruuta'))));
    renderOpts();
    editorBox.scrollIntoView({ behavior: 'smooth', block: 'start' });
    label.focus();
  }

  async function move(group, idx, dir) {
    const ids = group.map(q => q.id);
    const j = idx + dir; if (j < 0 || j >= ids.length) return;
    [ids[idx], ids[j]] = [ids[j], ids[idx]];
    await api('/questions/reorder', { method: 'POST', body: { ids } });
    state.form = null; viewQuestions();
  }

  const groupBlock = (title, pid, list) => h('div', { class: 'q-group card' },
    h('div', { class: 'page-head' }, h('h2', null, title), h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => openEditor(null, pid) }, '+ Lisää kysymys')),
    list.length ? list.map((q, i) => h('div', { class: 'q-item' + (q.active ? '' : ' inactive') },
      h('div', { class: 'q-main' }, h('strong', null, q.label), q.required ? h('span', { class: 'req' }, ' *') : null,
        h('div', { class: 'q-meta' }, h('span', { class: 'badge' }, QTYPES[q.type]), q.applies ? h('span', { class: 'badge blue' }, 'Vain: ' + q.applies.map(typeLabel).join(', ')) : null,
          q.show_if ? h('span', { class: 'badge' }, 'Ehto: ' + (q.show_if.key === '_toteuttaja' ? 'toteuttajan rooli' : ((questions.find(x => x.key === q.show_if.key) || {}).label || q.show_if.key).slice(0, 40) + ' = ' + q.show_if.values.join(' / '))) : null,
          !q.active ? h('span', { class: 'badge grey' }, 'Ei käytössä') : null, h('span', { class: 'badge grey' }, `${fmtNum(q.answer_count)} vastausta`),
          q.digital_mode === 'hide' ? h('span', { class: 'badge' }, 'Piilotetaan digialustalla') : null,
          h('span', { class: 'small muted' }, q.key))),
      h('div', { class: 'q-ctrl' },
        h('button', { class: 'btn btn-secondary btn-sm', type: 'button', 'aria-label': 'Siirrä ylös', disabled: i === 0, onclick: () => move(list, i, -1) }, '↑'),
        h('button', { class: 'btn btn-secondary btn-sm', type: 'button', 'aria-label': 'Siirrä alas', disabled: i === list.length - 1, onclick: () => move(list, i, 1) }, '↓'),
        h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => openEditor(q) }, 'Muokkaa'))))
      : h('p', { class: 'muted small' }, 'Ei hankekohtaisia kysymyksiä.'));

  $app.replaceChildren(adminTabs('#/hallinta/kysymykset'),
    h('div', { class: 'notice info' }, 'Lomakkeen kiinteät perustiedot (ajankohta, hanke, toteuttaja, kirjaustyyppi, määrät ja asiakastunniste) ovat aina mukana. Kirjaustyyppejä hallitaan sivulla Kirjaustyypit. ',
      'Kysymyksiä ei poisteta, vaan ne otetaan pois käytöstä – näin aiempien vuosien raportointi säilyy ehjänä.'),
    editorBox,
    groupBlock('Yhteiset kysymykset', null, questions.filter(q => q.project_id == null)),
    ...projects.map(p => groupBlock(p.name + (p.active ? '' : ' (ei käytössä)'), p.id, questions.filter(q => q.project_id === p.id))));
}

// --- Tilastojen suodattimet: yhteiset valintakysymykset, joilla Tilastot-sivua voi rajata
async function viewDashFilters() {
  const { questions } = await api('/questions');
  const eligible = questions.filter(q => q.project_id == null && ['choice', 'multichoice', 'rating'].includes(q.type));
  const boxes = eligible.map(q => ({ q, el: h('input', { type: 'checkbox', checked: !!q.dash_filter }) }));
  const msg = h('div', { class: 'notice err', hidden: true });
  $app.replaceChildren(adminTabs('#/hallinta/suodattimet'),
    h('p', { class: 'muted' }, 'Valitse yhteiset kysymykset, joilla Tilastot- ja Hankkeen tilastot -sivua voi rajata. Jokaisesta tulee rajauksiin monivalintavalikko. Hankkeiden omilla kysymyksillä rajataan Hankkeen tilastoissa.'),
    h('div', { class: 'card' },
      eligible.length ? h('div', { class: 'checks' }, boxes.map(b => h('label', { class: 'opt' }, b.el, h('span', null, b.q.label, b.q.active ? '' : ' (ei käytössä)'))))
        : h('p', { class: 'muted' }, 'Yhteisiä valintakysymyksiä ei ole.'),
      msg,
      h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn btn-primary', onclick: async () => {
        msg.hidden = true;
        try { await api('/dash-filters', { method: 'PUT', body: { keys: boxes.filter(b => b.el.checked).map(b => b.q.key) } }); toast('Suodattimet tallennettu.'); }
        catch (ex) { msg.textContent = ex.message; msg.hidden = false; } } }, 'Tallenna suodattimet'))));
}

// --- Kirjaustyypit ("Valitse, mitä raportoit")
// --- Muut toteuttajat (vapaaehtoinen, vertainen ym.)
async function viewPerformerTypes() {
  $app.classList.add('container');
  const { types, recorderRoles } = await api('/performer-types');
  const msg = h('div', { class: 'notice', hidden: true });
  const recSel = (val, id) => h('select', { id }, recorderRoles.map((r, i) => h('option', { value: i, selected: i === val }, r)));
  const save = async (key, body) => {
    try {
      if (key) await api('/performer-types/' + key, { method: 'PUT', body }); else await api('/performer-types', { method: 'POST', body });
      await loadMe(); state.form = null; toast(key ? 'Tallennettu.' : 'Lisätty.'); viewPerformerTypes();
    } catch (ex) { msg.className = 'notice err'; msg.textContent = ex.message; msg.hidden = false; }
  };
  const rows = types.map(t => {
    const label = h('input', { type: 'text', value: t.label, maxlength: 60, 'aria-label': 'Nimi' });
    const rec = recSel(t.recorder_index, 'pt-rec-' + t.key);
    const active = h('input', { type: 'checkbox', checked: t.active });
    return h('tr', { class: t.active ? null : 'dim' },
      h('td', null, label), h('td', null, rec),
      h('td', { class: 'num' }, fmtNum(t.encounter_rows)),
      h('td', null, h('label', { class: 'switch' }, active, 'Käytössä')),
      h('td', null, h('button', { class: 'btn btn-secondary btn-sm', type: 'button',
        onclick: () => save(t.key, { label: label.value, recorder_index: Number(rec.value), active: active.checked }) }, 'Tallenna')));
  });
  const newLabel = h('input', { type: 'text', id: 'pt-new', maxlength: 60, placeholder: 'esim. Kokemusasiantuntija' });
  const newRec = recSel(2, 'pt-new-rec');
  $app.replaceChildren(adminTabs('#/hallinta/toteuttajat'),
    h('p', { class: 'muted' }, 'Lomakkeen kohdassa ”Kohtaamisen toteutti” voi valita oman nimen, hankkeen työntekijän tai jonkin alla olevista toteuttajista. Kirjaukseen tallentuu toteuttaja sekä valittu kirjaajan rooli, jota tilastot ja Excel käyttävät. Toteuttajaa ei poisteta, jotta vanhat kirjaukset säilyvät; poista se tarvittaessa käytöstä.'),
    msg,
    h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, 'Toteuttaja'), h('th', null, 'Kirjauksiin tallentuva rooli'), h('th', { class: 'num' }, 'Kirjauksia'), h('th', null, 'Tila'), h('th', null, ''))),
      h('tbody', null, rows))),
    h('div', { class: 'card' }, h('h2', null, 'Lisää toteuttaja'),
      h('div', { class: 'row' }, h('div', { class: 'field' }, h('label', { for: 'pt-new' }, 'Nimi'), newLabel),
        h('div', { class: 'field' }, h('label', { for: 'pt-new-rec' }, 'Kirjauksiin tallentuva rooli'), newRec)),
      h('div', { class: 'actions' }, h('button', { class: 'btn btn-primary', type: 'button', onclick: () => save(null, { label: newLabel.value, recorder_index: Number(newRec.value) }) }, 'Lisää'))));
}

async function viewRecordTypes() {
  $app.classList.add('container');
  const { types, kinds } = await api('/record-types');
  const editorBox = h('div');
  function openEditor(t) {
    const isNew = !t;
    t = t || { label: '', description: '', kind: 'yksilo', count_label: '', active: true };
    const label = h('input', { type: 'text', id: 't-label', value: t.label, maxlength: '60' });
    const desc = h('input', { type: 'text', id: 't-desc', value: t.description || '', maxlength: '120' });
    const kind = h('select', { id: 't-kind', disabled: !isNew }, Object.entries(kinds).map(([k, v]) => h('option', { value: k, selected: k === t.kind }, v)));
    const countL = h('input', { type: 'text', id: 't-count', value: t.count_label || '', maxlength: '60', placeholder: 'esim. Tavoitettujen määrä' });
    const countField = h('div', { class: 'field' }, h('label', { for: 't-count' }, 'Määräkentän otsikko'), countL);
    const syncKind = () => { countField.hidden = kind.value === 'yksilo'; };
    kind.addEventListener('change', syncKind); syncKind();
    const active = h('input', { type: 'checkbox', checked: t.active });
    const msg = h('div', { class: 'notice err', hidden: true });
    editorBox.replaceChildren(h('div', { class: 'card editor' }, h('h2', null, isNew ? 'Uusi kirjaustyyppi' : 'Muokkaa kirjaustyyppiä'),
      h('div', { class: 'row' },
        h('div', { class: 'field' }, h('label', { for: 't-label' }, 'Nimi lomakkeella'), label),
        h('div', { class: 'field' }, h('label', { for: 't-desc' }, 'Lyhyt kuvaus'), desc)),
      h('div', { class: 'field' }, h('label', { for: 't-kind' }, 'Toimintatapa'),
        h('p', { class: 'help' }, isNew ? 'Määrää lomakkeen määräkentät ja sen, miten kirjaus lasketaan tilastoissa. Ei voi muuttaa myöhemmin.' : 'Toimintatapaa ei voi muuttaa, koska se vaikuttaisi aiempien kirjausten tilastointiin.'), kind),
      countField,
      !isNew ? h('div', { class: 'field' }, h('label', { class: 'switch' }, active, 'Käytössä lomakkeella'),
        h('p', { class: 'help' }, 'Käytöstä poistetun tyypin vanhat kirjaukset säilyvät raporteissa.')) : null,
      msg, h('div', { class: 'actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
          const body = { label: label.value, description: desc.value, kind: kind.value, count_label: countL.value, active: active.checked };
          try {
            if (isNew) await api('/record-types', { method: 'POST', body }); else await api('/record-types/' + t.key, { method: 'PUT', body });
            state.form = null; await loadMe(); toast('Tallennettu.'); viewRecordTypes();
          } catch (ex) { msg.textContent = ex.message; msg.hidden = false; }
        } }, 'Tallenna'),
        h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => editorBox.replaceChildren() }, 'Peruuta'))));
    label.focus();
  }
  $app.replaceChildren(adminTabs('#/hallinta/kirjaustyypit'),
    h('div', { class: 'page-head' }, h('p', { class: 'muted' }, 'Kirjaustyypit näkyvät lomakkeella kohdassa ”Valitse, mitä raportoit”. Kysymyksen voi rajata koskemaan vain tiettyjä tyyppejä (Kysymykset-välilehti).'),
      h('button', { class: 'btn btn-primary', type: 'button', onclick: () => openEditor(null) }, '+ Uusi kirjaustyyppi')),
    editorBox,
    h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, 'Nimi'), h('th', null, 'Toimintatapa'), h('th', { class: 'num' }, 'Kirjauksia'), h('th', null, 'Tila'))),
      h('tbody', null, types.map(t => h('tr', { class: 'clickable', tabindex: '0', onclick: () => openEditor(t), onkeydown: (e) => { if (e.key === 'Enter') openEditor(t); } },
        h('td', null, h('strong', null, t.label), t.description ? h('span', { class: 'small muted block' }, t.description) : null),
        h('td', { class: 'small' }, kinds[t.kind]), h('td', { class: 'num' }, fmtNum(t.encounter_rows)),
        h('td', null, t.active ? h('span', { class: 'badge green' }, 'Käytössä') : h('span', { class: 'badge grey' }, 'Ei käytössä'))))))));
}

// --- Testidata
async function viewDemo() {
  const c = await api('/admin/demo-data');
  const count = h('input', { type: 'number', id: 'd-count', class: 'input-narrow', min: '1', max: '500', value: 40 });
  const projSel = h('select', { id: 'd-proj-demo', class: 'input-narrow' }, h('option', { value: '' }, 'Kaikki hankkeet'),
    (state.me.dashProjects || state.me.projects).map(x => h('option', { value: x.id }, x.name)));
  const msg = h('div', { class: 'notice', hidden: true });
  const show = (cls, text) => { msg.className = 'notice ' + cls; msg.textContent = text; msg.hidden = false; };
  const createBtn = h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
    createBtn.disabled = true;
    try { const r = await api('/admin/demo-data', { method: 'POST', body: { count: Number(count.value), project_id: projSel.value || null } });
      toast(`Luotiin ${r.created} testikirjausta.`); viewDemo(); }
    catch (ex) { show('err', ex.message); createBtn.disabled = false; }
  } }, 'Luo testikirjaukset');
  const delBtn = h('button', { class: 'btn btn-danger', type: 'button', disabled: !c.rows, onclick: async (ev) => {
    const b = ev.currentTarget;
    if (!b.classList.contains('confirming')) { b.classList.add('confirming'); b.textContent = 'Vahvista: poista kaikki testikirjaukset';
      setTimeout(() => { b.classList.remove('confirming'); b.textContent = 'Poista kaikki testidata'; }, 4000); return; }
    try { const r = await api('/admin/demo-data', { method: 'DELETE' }); toast(`Poistettiin ${r.deleted} testikirjausta.`); viewDemo(); }
    catch (ex) { show('err', ex.message); }
  } }, 'Poista kaikki testidata');

  $app.replaceChildren(adminTabs('#/hallinta/testidata'),
    h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('b', null, fmtNum(c.rows)), h('span', null, 'testikirjausta')),
      h('div', { class: 'stat' }, h('b', null, fmtNum(c.encounters)), h('span', null, 'kohtaamista niissä'))),
    h('div', { class: 'card' },
      h('h2', null, 'Luo testikirjauksia'),
      h('p', { class: 'muted' }, 'Luo vaihtelevia kirjauksia kaikkiin käytössä oleviin hankkeisiin kuluvan vuoden ajalle: yksilö- ja ryhmäkohtaamisia, toistuvia nimimerkkejä, eri kirjaajarooleja, kaupunkeja, arvioita ja vapaatekstejä. Myös myöhemmin lisättyihin hankekohtaisiin kysymyksiin vastataan.'),
      h('p', { class: 'muted' }, 'Testikirjaukset näkyvät listassa merkinnällä ”testi” ja Excel-viennissä sarakkeessa ”Testidata”.'),
      h('div', { class: 'field' }, h('label', { for: 'd-count' }, 'Määrä'), count),
      h('div', { class: 'field' }, h('label', { for: 'd-proj-demo' }, 'Hanke'), projSel,
        h('p', { class: 'help' }, 'Valitse hanke, jos haluat kaikki testikirjaukset yhteen hankkeeseen, esimerkiksi hankkeen tilastojen rajausten kokeilemiseksi. Vähintään 200 kirjausta antaa useimmille vaihtoehdoille yli 5 vastausta.')),
      msg, h('div', { class: 'actions' }, createBtn)),
    h('div', { class: 'card' },
      h('h2', null, 'Poista testidata'),
      h('p', { class: 'muted' }, 'Poistaa pysyvästi kaikki testikirjaukset. Oikeisiin kirjauksiin ei kosketa. Tee tämä ennen varsinaista käyttöönottoa.'),
      delBtn));
}

// --- Kytkettävät toiminnot
async function viewFeatures() {
  $app.classList.add('container');
  const { features } = await api('/features');
  const card = (f) => {
    const id = 'feat-' + f.key;
    const status = h('span', { class: 'badge' + (f.enabled ? ' on' : '') }, f.enabled ? 'Käytössä' : 'Piilotettu');
    const cb = h('input', { type: 'checkbox', id, checked: f.enabled });
    cb.addEventListener('change', async () => {
      cb.disabled = true;
      try {
        const r = await api('/features/' + f.key, { method: 'PUT', body: { enabled: cb.checked } });
        status.textContent = r.enabled ? 'Käytössä' : 'Piilotettu'; status.classList.toggle('on', r.enabled);
        toast(r.enabled ? `${f.label} otettu käyttöön.` : `${f.label} piilotettu.`);
        state.form = null; // lomake (palveluohjaukset) ladataan uudelleen
        await loadMe(); renderNav(location.hash);
      } catch (ex) { cb.checked = !cb.checked; toast(ex.message); }
      finally { cb.disabled = false; }
    });
    return h('div', { class: 'card feature' },
      h('div', { class: 'feature-head' }, h('h2', null, f.label), status),
      h('p', { class: 'muted' }, f.description),
      h('label', { class: 'feature-toggle', for: id }, cb, h('span', null, 'Näytä käyttäjille')));
  };
  $app.replaceChildren(adminTabs('#/hallinta/toiminnot'),
    h('p', { class: 'muted' }, 'Toiminnot, jotka voidaan ottaa käyttöön myöhemmin. Muutos näkyy käyttäjille heti seuraavalla sivunlatauksella.'),
    ...features.map(card));
}

// --- Tapahtumaloki
// --- Sovellusversion asennusohje
async function viewInstall() {
  $app.classList.add('container');
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const android = /Android/.test(ua);
  const steps = ios ? [
    ['Avaa tämä sivu Safarissa', 'Asennus toimii iPhonessa Safari-selaimella.'],
    ['Paina Jaa-painiketta', 'Neliö, josta nuoli osoittaa ylös – selaimen alareunassa (tai yläreunassa).'],
    ['Valitse ”Lisää Koti-valikkoon”', 'Tarvittaessa vieritä valikkoa alaspäin. Nimeksi tulee Kohtaamiset.'],
    ['Avaa Kohtaamiset kotinäytöltä', 'Sovellus avautuu omaan ikkunaansa ilman selaimen palkkeja. Kirjaudu kerran sisään.'],
  ] : android ? [
    ['Avaa tämä sivu Chromessa', 'Myös Edge ja Samsung Internet toimivat.'],
    ['Paina selaimen valikkoa (⋮)', 'Oikeassa yläkulmassa.'],
    ['Valitse ”Asenna sovellus” tai ”Lisää aloitusnäyttöön”', ''],
    ['Avaa Kohtaamiset aloitusnäytöltä', 'Sovellus avautuu omaan ikkunaansa. Kirjaudu kerran sisään.'],
  ] : [
    ['Avaa tämä sivu puhelimella', 'Osoite on sama kuin tällä koneella.'],
    ['iPhone: Safari → Jaa → ”Lisää Koti-valikkoon”', ''],
    ['Android: Chrome → valikko (⋮) → ”Asenna sovellus”', ''],
  ];
  const btn = installPrompt ? h('button', { class: 'btn btn-primary btn-lg', type: 'button', onclick: async () => {
    installPrompt.prompt(); const r = await installPrompt.userChoice.catch(() => null); installPrompt = null;
    if (r && r.outcome === 'accepted') toast('Kohtaamiset asennettiin.'); viewInstall(); } }, 'Asenna sovellus') : null;
  $app.replaceChildren(h('div', { class: 'narrow' },
    h('h1', null, 'Kohtaamiset puhelimeen'),
    h('p', { class: 'muted' }, 'Lisää Kohtaamiset puhelimen kotinäytölle, niin se toimii kuin sovellus: avautuu yhdellä napautuksella omaan ikkunaansa, ja alareunan valikosta pääset kirjaamaan (+) ja muihin näkymiin.'),
    isStandalone() ? h('div', { class: 'notice ok' }, 'Käytät jo sovellusversiota.') : null,
    btn ? h('div', { class: 'card' }, h('p', null, 'Selaimesi tukee suoraa asennusta:'), btn) : null,
    h('ol', { class: 'install-steps card' }, steps.map(([t, d]) => h('li', null, h('strong', null, t), d ? h('span', { class: 'muted block' }, d) : null))),
    h('p', { class: 'small muted' }, 'Sovellus ei tallenna kirjauksia puhelimeen: tiedot ovat aina palvelimella, ja kirjaaminen vaatii verkkoyhteyden. Kirjautuminen säilyy samalla tavalla kuin selaimessa.')));
}

// --- Ilmoita ongelmasta (testaajat ja käyttäjät)
async function viewFeedback() {
  $app.classList.add('container');
  const text = h('textarea', { id: 'fb-text', rows: 6, maxlength: 1000, placeholder: 'Esim. Tallennus ei onnistunut Osis-hankkeen ryhmäkirjauksessa, tuli ilmoitus ”Load failed”.' });
  const where = h('input', { type: 'text', id: 'fb-where', maxlength: 100, placeholder: 'Esim. Uusi kirjaus, Tilastot, Työntekijät' });
  const msg = h('div', { class: 'notice', hidden: true });
  const btn = h('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
    const t = text.value.trim();
    if (t.length < 5) { msg.className = 'notice err'; msg.textContent = 'Kirjoita lyhyt kuvaus ongelmasta.'; msg.hidden = false; return; }
    const hit = sensitiveHit(t);
    if (hit) { msg.className = 'notice err'; msg.textContent = `Teksti näyttää sisältävän ${hit} näyttävää tietoa. Poista tunnistetiedot.`; msg.hidden = false; return; }
    btn.disabled = true;
    try {
      const r = await fetch('/api/client-errors', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'kohtaamiset' },
        body: JSON.stringify({ items: [{ kind: 'feedback', message: t, view: where.value.trim() || null }] }) }).then(x => x.json());
      $app.replaceChildren(h('div', { class: 'narrow' }, h('div', { class: 'card success' }, h('h1', null, 'Kiitos!'),
        h('p', null, 'Ilmoitus on tallennettu virhelokiin. Tunniste: ', h('strong', { class: 'mono' }, (r.codes || [])[0] || '–')),
        h('p', { class: 'muted' }, 'Laite, selain ja sovelluksen versio tallentuivat ilmoitukseen automaattisesti.'),
        h('div', { class: 'actions' }, h('a', { class: 'btn btn-primary', href: homeHash(state.me.permissions) }, 'Takaisin')))));
    } catch { msg.className = 'notice err'; msg.textContent = 'Lähetys ei onnistunut. Tarkista verkkoyhteys.'; msg.hidden = false; btn.disabled = false; }
  } }, 'Lähetä ilmoitus');
  $app.replaceChildren(h('div', { class: 'narrow' },
    h('h1', null, 'Ilmoita ongelmasta'),
    h('p', { class: 'muted' }, 'Kerro, mitä yritit tehdä ja mitä tapahtui. Ilmoitus menee ylläpidon virhelokiin.'),
    h('div', { class: 'notice info small' }, 'Älä kirjoita asiakkaan nimeä, yhteystietoja tai muita tunnistetietoja.'),
    h('div', { class: 'card' },
      h('div', { class: 'field' }, h('label', { for: 'fb-where' }, 'Missä kohdassa? (vapaaehtoinen)'), where),
      h('div', { class: 'field' }, h('label', { for: 'fb-text' }, 'Mitä tapahtui?'), text),
      msg, h('div', { class: 'actions' }, btn))));
}

// --- Virheloki (ylläpito)
const errorState = { days: '7', kind: '' };
async function viewErrors() {
  $app.classList.add('container');
  const KIND = { server_error: 'Palvelinvirhe', rejected: 'Hylätty pyyntö', js_error: 'Selainvirhe', network: 'Yhteyskatko', feedback: 'Käyttäjän ilmoitus' };
  const KIND_BADGE = { server_error: 'red', js_error: 'red', network: 'grey', rejected: 'blue', feedback: 'green' };
  const box = h('div');
  const asText = (rows) => rows.map(r => [fmtDateTime(r.at), r.code, KIND[r.kind] || r.kind, r.status || '', r.method ? `${r.method} ${r.path || ''}` : (r.path || ''),
    r.view || '', state.me.roles[r.role] || r.role || '', r.device || '', r.build || '', (r.message || '').replace(/\s+/g, ' ')].join(' | ')).join('\n');
  async function load() {
    box.replaceChildren(h('div', { class: 'loading' }, 'Ladataan…'));
    const { rows, build } = await api(`/errors?days=${errorState.days}&kind=${errorState.kind}`);
    // Yhteenveto: samanlaiset virheet ryhmiteltyinä
    const groups = new Map();
    for (const r of rows) {
      const k = `${r.kind}|${r.status || ''}|${r.path || r.view || ''}|${(r.message || '').slice(0, 120)}`;
      const g = groups.get(k) || { ...r, n: 0, users: new Set(), last: r.at }; g.n++; if (r.user_id) g.users.add(r.user_id); groups.set(k, g);
    }
    const summary = [...groups.values()].filter(g => g.kind !== 'feedback').sort((a, b) => b.n - a.n).slice(0, 15);
    const copyText = `Virheloki ${errorState.days} pv, versio ${build}, ${rows.length} riviä\nAika | Koodi | Tyyppi | Tila | Pyyntö | Näkymä | Rooli | Laite | Versio | Viesti\n` + asText(rows);
    box.replaceChildren(
      h('div', { class: 'stats' },
        ...['server_error', 'js_error', 'network', 'rejected', 'feedback'].map(k => h('div', { class: 'stat' }, h('b', null, fmtNum(rows.filter(r => r.kind === k).length)), h('span', null, KIND[k])))),
      h('div', { class: 'actions' },
        h('button', { class: 'btn btn-primary', type: 'button', onclick: async (ev) => {
          try { await navigator.clipboard.writeText(copyText); ev.currentTarget.textContent = 'Kopioitu ✓'; } catch { toast('Kopiointi ei onnistunut.', true); } } }, 'Kopioi lista'),
        h('button', { class: 'btn btn-secondary', type: 'button', onclick: () => {
          const csv = '﻿' + ['Aika;Koodi;Tyyppi;Tila;Pyyntö;Näkymä;Käyttäjä;Rooli;Laite;Versio;Viesti;Lisätiedot'].concat(rows.map(r => [fmtDateTime(r.at), r.code, KIND[r.kind] || r.kind, r.status || '',
            r.method ? `${r.method} ${r.path || ''}` : (r.path || ''), r.view || '', r.user_name || '', state.me.roles[r.role] || r.role || '', r.device || '', r.build || '', r.message || '', r.detail || '']
            .map(v => `"${csvSafe(v).replace(/"/g, '""')}"`).join(';'))).join('\r\n');
          const a = h('a', { href: URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' })), download: `virheloki_${state.me.today}.csv` }); document.body.append(a); a.click(); a.remove();
        } }, 'Lataa CSV'),
        h('button', { class: 'btn btn-secondary', type: 'button', onclick: async (ev) => {
          const b = ev.currentTarget;
          if (!b.classList.contains('confirming')) { b.classList.add('confirming'); b.textContent = 'Vahvista: tyhjennä koko loki'; return; }
          try { await api('/errors', { method: 'DELETE' }); toast('Virheloki tyhjennetty.'); load(); } catch (ex) { toast(ex.message, true); }
        } }, 'Tyhjennä loki')),
      summary.length ? h('div', { class: 'card' }, h('h2', null, 'Yleisimmät'), h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, h('th', { class: 'num' }, 'Kpl'), h('th', null, 'Tyyppi'), h('th', null, 'Missä'), h('th', null, 'Viesti'), h('th', { class: 'num' }, 'Käyttäjiä'), h('th', null, 'Viimeksi'))),
        h('tbody', null, summary.map(g => h('tr', null, h('td', { class: 'num' }, h('strong', null, fmtNum(g.n))),
          h('td', null, h('span', { class: 'badge ' + (KIND_BADGE[g.kind] || 'grey') }, KIND[g.kind] || g.kind), g.status ? ' ' + g.status : ''),
          h('td', { class: 'small' }, g.method ? `${g.method} ${g.path || ''}` : (g.view || g.path || '')),
          h('td', { class: 'small' }, g.message || ''), h('td', { class: 'num' }, fmtNum(g.users.size)), h('td', { class: 'small muted' }, fmtDateTime(g.last)))))))) : null,
      !rows.length ? h('div', { class: 'card empty' }, 'Ei virheitä valitulla aikavälillä.') :
      h('div', { class: 'table-wrap' }, h('table', null,
        h('thead', null, h('tr', null, h('th', null, 'Aika'), h('th', null, 'Koodi'), h('th', null, 'Tyyppi'), h('th', null, 'Missä'), h('th', null, 'Viesti'), h('th', null, 'Käyttäjä'), h('th', null, 'Laite'))),
        h('tbody', null, rows.map(r => h('tr', null,
          h('td', { class: 'small' }, fmtDateTime(r.at)), h('td', { class: 'mono small' }, r.code),
          h('td', null, h('span', { class: 'badge ' + (KIND_BADGE[r.kind] || 'grey') }, KIND[r.kind] || r.kind), r.status ? ' ' + r.status : ''),
          h('td', { class: 'small' }, r.method ? `${r.method} ${r.path || ''}` : '', r.view ? h('div', { class: 'muted' }, r.view) : null),
          h('td', { class: 'small' }, r.message || '', r.detail ? h('details', null, h('summary', null, 'Lisätiedot'), h('pre', { class: 'small pre-wrap' }, r.detail)) : null),
          h('td', { class: 'small' }, r.user_name || '–', r.role ? h('div', { class: 'muted' }, state.me.roles[r.role] || r.role) : null),
          h('td', { class: 'small muted' }, r.device || '', r.build ? h('div', null, 'v. ' + r.build) : null)))))));
  }
  const sel = (key, opts) => { const el = h('select', null, opts.map(([v, t]) => h('option', { value: v, selected: errorState[key] === v }, t))); el.addEventListener('change', () => { errorState[key] = el.value; load(); }); return el; };
  $app.replaceChildren(adminTabs('#/hallinta/virheloki'),
    h('p', { class: 'muted' }, 'Palvelinvirheet, hylätyt tallennukset, selaimen virheet, yhteyskatkot ja käyttäjien ilmoitukset. Lomakkeiden sisältöä ei tallenneta, ja tunnistetiedoilta näyttävät merkkijonot poistetaan. Rivit poistuvat 90 päivän jälkeen. ”Kopioi lista” kopioi rivit tekstinä, jonka voi liittää esimerkiksi keskusteluun Clauden kanssa.'),
    h('div', { class: 'card' }, h('div', { class: 'filters' },
      h('div', { class: 'field' }, h('label', null, 'Aikaväli'), sel('days', [['1', 'Vuorokausi'], ['7', '7 päivää'], ['30', '30 päivää'], ['90', '90 päivää']])),
      h('div', { class: 'field' }, h('label', null, 'Tyyppi'), sel('kind', [['', 'Kaikki'], ['server_error', 'Palvelinvirheet'], ['js_error', 'Selainvirheet'], ['network', 'Yhteyskatkot'], ['rejected', 'Hylätyt pyynnöt'], ['feedback', 'Käyttäjien ilmoitukset']])))),
    box);
  await load();
}

async function viewAudit() {
  $app.classList.add('container');
  const { rows } = await api('/audit');
  const LABELS = { login: 'Kirjautuminen', login_failed: 'Epäonnistunut kirjautuminen', password_changed: 'Salasana vaihdettu', encounter_create: 'Kirjaus luotu',
    encounter_update: 'Kirjaus korjattu', encounter_delete: 'Kirjaus poistettu', export: 'Excel-vienti', user_create: 'Käyttäjä luotu', role_create: 'Rooli luotu', role_update: 'Rooli muokattu', role_delete: 'Rooli poistettu', user_update: 'Käyttäjä muokattu',
    user_reset_password: 'Salasana nollattu', demo_create: 'Testidataa luotu', demo_delete: 'Testidata poistettu', project_create: 'Hanke luotu', project_update: 'Hanke muokattu', question_create: 'Kysymys luotu', question_update: 'Kysymys muokattu',
    record_type_create: 'Kirjaustyyppi luotu', performer_type_create: 'Toteuttaja lisätty', performer_type_update: 'Toteuttaja muokattu', errorlog_clear: 'Virheloki tyhjennetty', record_type_update: 'Kirjaustyyppi muokattu', feature_enable: 'Toiminto otettu käyttöön', mfa_failed: 'Väärä tunnistautumiskoodi', mfa_enrolled: 'Todennussovellus otettu käyttöön', mfa_remember_device: 'Laite muistetaan (MFA)', user_reset_mfa: 'Todennussovellus nollattu', feature_disable: 'Toiminto piilotettu' };
  $app.replaceChildren(adminTabs('#/hallinta/loki'),
    h('p', { class: 'muted' }, '200 viimeisintä tapahtumaa.'),
    h('div', { class: 'table-wrap' }, h('table', null,
      h('thead', null, h('tr', null, h('th', null, 'Aika'), h('th', null, 'Käyttäjä'), h('th', null, 'Tapahtuma'), h('th', null, 'Kohde'))),
      h('tbody', null, rows.map(r => h('tr', null, h('td', { class: 'small' }, fmtDateTime(r.at)), h('td', null, r.user_name || '–'),
        h('td', null, LABELS[r.action] || r.action), h('td', { class: 'small muted' }, r.entity ? `${r.entity} ${r.entity_id || ''}` : '')))))));
}

route();
