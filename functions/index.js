/* ════════════════════════════════════════════════════════════════════
   Webanagrafica → Performance Tracker (sola lettura, utente tecnico)

   Login:  POST api/operatori/checkLogin   {l:{operatore:{username,password,forzaLogin}}}
           → [ok, esito, descrizione, twoFactorEnable, ana2stepauth, id_user]
   2FA:    POST api/operatori/checkLogin2PA {auth: <codice TOTP come intero>}
           (il codice lo genera la funzione dal seme del Google Authenticator)

   Credenziali SOLO in Secret Manager (mai nel repo, mai su Firestore):
     WA_USER, WA_PASS, WA_TOTP_SECRET   → firebase functions:secrets:set …

   La funzione chiama SOLO endpoint di lettura (elenco in READ_ONLY_API):
   qualunque altro endpoint viene rifiutato prima di partire.

   Cosa aggiorna (documento operatorData/<ADMIN_UID>_vip_meta):
     meta.lim  = limiti di deposito (autolimitazioni) di ogni VIP
     meta.cons = consensi marketing (email, SMS, chat, profilazione) e autoesclusione
   Stato dell'ultima esecuzione: operatorData/<ADMIN_UID>_wa_status
   ════════════════════════════════════════════════════════════════════ */
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret, defineString } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');
const { authenticator } = require('otplib');

admin.initializeApp();
const fs = admin.firestore();

const WA_USER = defineSecret('WA_USER');
const WA_PASS = defineSecret('WA_PASS');
const WA_TOTP_SECRET = defineSecret('WA_TOTP_SECRET');
const ADMIN_UID = defineString('ADMIN_UID', { default: 'KOxarDHfU2QCRLFWu8C4CAmHTiA3' });

const BASE = 'https://www2.marathonbet.it/webanagrafica/';
/* Milano: uscita da IP italiano */
const OPTS = { region: 'europe-west8', secrets: [WA_USER, WA_PASS, WA_TOTP_SECRET], timeoutSeconds: 540, memory: '512MiB' };

/* endpoint ammessi: login/logout e sola lettura */
const READ_ONLY_API = new Set([
  'api/operatori/checkLogin',
  'api/operatori/checkLogin2PA',
  'api/operatori/logout',
  'api/operatori/getMenu',
  'api/conti/getAutolimitazioneDepositi',
  'api/conti/ricercaContogiocoSession',
  'api/conti/loadAccountsSession',
]);

const SE_PRODUCTS = ['PSQF', 'PSEX', 'PSIP', 'PSR', 'PSCP', 'PGDA', 'PBAD', 'PSV'];

/* ── sessione HTTP con cookie ── */
class WaSession {
  constructor() { this.cookies = {}; }
  cookieHeader() { return Object.entries(this.cookies).map(([k, v]) => k + '=' + v).join('; '); }
  keepCookies(res) {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
    list.forEach((c) => { const [kv] = c.split(';'); const i = kv.indexOf('='); if (i > 0) this.cookies[kv.slice(0, i).trim()] = kv.slice(i + 1).trim(); });
  }
  async get(path) {
    const res = await fetch(BASE + path, { headers: { Cookie: this.cookieHeader(), 'User-Agent': 'Mozilla/5.0 (MBI Performance Tracker)' }, redirect: 'manual' });
    this.keepCookies(res); await res.text(); return res.status;
  }
  async api(path, body, referer) {
    if (!READ_ONLY_API.has(path)) throw new Error('Endpoint non ammesso (sola lettura): ' + path);
    const res = await fetch(BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Cookie: this.cookieHeader(), Origin: 'https://www2.marathonbet.it', Referer: BASE + (referer || 'index.jsp'), 'User-Agent': 'Mozilla/5.0 (MBI Performance Tracker)' },
      body: JSON.stringify(body || {}),
    });
    this.keepCookies(res);
    const text = await res.text();
    if (!res.ok) throw new Error(path + ' → HTTP ' + res.status);
    try { return JSON.parse(text); } catch (e) { return text; }
  }
}

/* ── login con 2FA ── */
async function login(log) {
  const s = new WaSession();
  await s.get('index.jsp'); /* cookie di sessione iniziale */
  const user = WA_USER.value().trim(), pass = WA_PASS.value();
  let r = await s.api('api/operatori/checkLogin', { l: { operatore: { username: user, password: pass, forzaLogin: 0 } } });
  /* -6279 = utente già collegato altrove: l'utente è tecnico e dedicato, quindi si forza il login */
  if (Array.isArray(r) && !r[0] && +r[1] === -6279) {
    log.push('sessione già aperta: login forzato');
    r = await s.api('api/operatori/checkLogin', { l: { operatore: { username: user, password: pass, forzaLogin: 1 } } });
  }
  if (!Array.isArray(r) || !r[0]) throw new Error('Login rifiutato (esito ' + (Array.isArray(r) ? r[1] + ' ' + (r[2] || '') : String(r).slice(0, 120)) + ')');
  log.push('password ok');
  if (+r[4] === 1 || +r[3] === 1) {
    const secret = WA_TOTP_SECRET.value().replace(/\s+/g, '').toUpperCase();
    /* se il codice sta per scadere si aspetta il successivo */
    if (!/^[A-Z2-7]{16,}=*$/.test(secret)) throw new Error('WA_TOTP_SECRET non valido: deve essere il codice di configurazione (lettere A–Z e numeri 2–7, almeno 16 caratteri), non le 6 cifre');
    /* come il browser: dopo la password si passa dalla pagina della 2FA */
    await s.get('accesso2step.jsp');
    if (authenticator.timeRemaining() < 5) await new Promise((ok) => setTimeout(ok, (authenticator.timeRemaining() + 1) * 1000));
    const code = authenticator.generate(secret);
    const r2 = await s.api('api/operatori/checkLogin2PA', { auth: parseInt(code, 10) || 0 }, 'accesso2step.jsp');
    /* forma della risposta (solo tipi e valori brevi, per la diagnosi) */
    const shape = Array.isArray(r2) ? '[' + r2.slice(0, 4).map((v) => (typeof v === 'string' ? JSON.stringify(v.slice(0, 60)) : JSON.stringify(v))).join(',') + ']' : (r2 && typeof r2 === 'object' && 'loginOK' in r2 ? 'loginOK=' + r2.loginOK : JSON.stringify(r2).slice(0, 120));
    log.push('2FA → ' + shape);
    /* risposta reale: {loginOK:true|false, operatore:{username, idUser, …}, …} */
    const okFlag = Array.isArray(r2) ? r2[0] : (r2 && typeof r2 === 'object' && 'loginOK' in r2 ? r2.loginOK : r2);
    if (r2 && r2.operatore && r2.operatore.username) log.push('utente ' + r2.operatore.username);
    if (okFlag === false || okFlag === 0 || okFlag === '0' || (typeof okFlag === 'number' && okFlag < 0)) throw new Error('Codice 2FA rifiutato ' + shape + ' — controlla WA_TOTP_SECRET e che l\'utente tecnico abbia attivato il Google Authenticator con quel codice');
    await s.get('index.jsp'); /* come goHome() nel browser */
  }
  /* verifica che la sessione sia davvero attiva */
  let menu;
  try { menu = await s.api('api/operatori/getMenu', {}); }
  catch (e) { throw new Error('Sessione non autenticata dopo la 2FA (' + e.message + '). Passi: ' + log.join(' → ')); }
  if (!menu || (Array.isArray(menu) && !menu.length)) throw new Error('Sessione non attiva dopo il login');
  log.push('sessione attiva');
  return s;
}

async function pool(items, n, fn) {
  const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}

/* ── limiti di deposito ── */
async function fetchLimits(s, ids) {
  const rows = {}; let err = 0;
  await pool(ids, 6, async (id) => {
    try {
      const j = await s.api('api/conti/getAutolimitazioneDepositi', { id_conto: +id });
      const L = (j[0] || []).map((x) => ({ a: x.is_attiva === '1', p: String(x.tipo_periodo || '').charAt(0), n: +x.numero_periodo || 1, v: Math.round(+x.importo) / 100, d: String(x.data_attivazione || x.data_inserimento || '').slice(0, 8) }))
        .sort((a, b) => b.d.localeCompare(a.d));
      const fmt = (x, old) => { const o = { v: x.v, p: x.p + (x.n > 1 ? x.n : ''), d: x.d }; if (old) o.old = 1; return o; };
      rows[id] = L.filter((x) => x.a).map((x) => fmt(x)).concat(L.filter((x) => !x.a).slice(0, 1).map((x) => fmt(x, true)));
    } catch (e) { err++; }
  });
  return { rows, err };
}

/* ── consensi e autoesclusione (solo questi campi: nessun dato anagrafico esce da webanagrafica) ── */
async function fetchConsents(s, ids) {
  const rows = {}; let err = 0, seq = Date.now();
  await pool(ids, 4, async (id) => {
    try {
      const ts = String(seq++);
      await s.api('api/conti/ricercaContogiocoSession', { id_conto: +id, timestamp: ts });
      const list = await s.api('api/conti/loadAccountsSession', { last: 0, record: 50, timestamp: ts });
      const o = (Array.isArray(list) ? list : []).find((x) => String(x.idConto) === String(id));
      if (!o) { err++; return; }
      const r = { e: +o.flagNewsLetter || +o.flagNewsLetterMark ? 1 : 0, s: +o.flagSms ? 1 : 0, ch: +o.flagMarketingChat ? 1 : 0, pr: +o.flagProfilazione ? 1 : 0, tr: +o.isAutoesclusoTrasversale ? +o.isAutoesclusoTrasversale : 0 };
      const se = SE_PRODUCTS.filter((k) => +o['selfExclusion' + k]); if (se.length) r.se = se;
      if (+o.idTipoAutoesclusione) r.ae = { t: o.descrTipoAutoesclusione || '', da: o.dataInizioAutoesclusione || '', a: o.dataFineAutoesclusione || '' };
      rows[id] = r;
    } catch (e) { err++; }
  });
  return { rows, err };
}

async function runSync(trigger) {
  const uid = ADMIN_UID.value();
  const statusRef = fs.collection('operatorData').doc(uid + '_wa_status');
  const log = []; const t0 = Date.now(); let s = null;
  try {
    const metaRef = fs.collection('operatorData').doc(uid + '_vip_meta');
    const snap = await metaRef.get();
    const labels = (snap.exists && snap.data().meta && snap.data().meta.labels) || {};
    const ids = Object.keys(labels);
    if (!ids.length) throw new Error('Nessun VIP in vipMeta.labels');
    s = await login(log);
    const lim = await fetchLimits(s, ids); log.push('limiti: ' + Object.keys(lim.rows).length + ' (errori ' + lim.err + ')');
    const cons = await fetchConsents(s, ids); log.push('consensi: ' + Object.keys(cons.rows).length + ' (errori ' + cons.err + ')');
    /* controllo: si salva solo se almeno il 90% dei VIP è stato letto */
    if (Object.keys(lim.rows).length < ids.length * 0.9 || Object.keys(cons.rows).length < ids.length * 0.9) throw new Error('Dati incompleti, nessun salvataggio (' + log.slice(-2).join(' · ') + ')');
    const asOf = new Date().toISOString().slice(0, 10);
    await metaRef.update({ 'meta.lim': { asOf, rows: lim.rows }, 'meta.cons': { asOf, rows: cons.rows } });
    const selfEx = Object.values(cons.rows).filter((r) => r.tr || (r.se && r.se.length)).length;
    await statusRef.set({ userId: uid, kind: 'wa-status', ok: true, trigger, at: new Date().toISOString(), ms: Date.now() - t0, vip: ids.length, selfEx, log }, { merge: false });
    return { ok: true, vip: ids.length, selfEx, log };
  } catch (e) {
    logger.error('webanagrafica sync', e);
    await statusRef.set({ userId: uid, kind: 'wa-status', ok: false, trigger, at: new Date().toISOString(), error: String(e.message || e), log }, { merge: false });
    return { ok: false, error: String(e.message || e), log };
  } finally {
    if (s) { try { await s.api('api/operatori/logout', {}); } catch (e) { /* ignore */ } }
  }
}

/* ogni giorno alle 6:40 (ora italiana) */
exports.waDailySync = onSchedule({ ...OPTS, schedule: '40 6 * * *', timeZone: 'Europe/Rome' }, async () => { await runSync('schedule'); });

/* pulsante "Aggiorna ora" nel Tracker: solo l'amministratore */
exports.waSyncNow = onCall(OPTS, async (req) => {
  if (!req.auth || req.auth.uid !== ADMIN_UID.value()) throw new HttpsError('permission-denied', 'Solo l\'amministratore');
  return runSync('manual');
});

/* prova del solo login (nessun dato letto) */
exports.waTestLogin = onCall(OPTS, async (req) => {
  if (!req.auth || req.auth.uid !== ADMIN_UID.value()) throw new HttpsError('permission-denied', 'Solo l\'amministratore');
  const log = []; let s = null;
  try { s = await login(log); return { ok: true, log }; }
  catch (e) { return { ok: false, error: String(e.message || e), log }; }
  finally { if (s) { try { await s.api('api/operatori/logout', {}); } catch (e) { /* ignore */ } } }
});
