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
/* Milano, con uscita dall'IP statico riservato (webanagrafica-ip): tutto il traffico passa dalla rete "default"
   e dal Cloud NAT webanagrafica-nat. È l'IP da far autorizzare a Exalogic. */
const EGRESS_IP = '34.154.194.130';
const OPTS = { region: 'europe-west8', secrets: [WA_USER, WA_PASS, WA_TOTP_SECRET], timeoutSeconds: 540, memory: '512MiB',
  networkInterface: { network: 'default', subnetwork: 'default' }, vpcEgress: 'ALL_TRAFFIC' };

/* IP pubblico con cui la funzione esce su internet (solo per la prova del login) */
async function egressIp() {
  const res = await fetch('https://checkip.amazonaws.com/', { signal: AbortSignal.timeout(10000) });
  return (await res.text()).trim().slice(0, 45);
}

/* endpoint ammessi: login/logout e sola lettura */
const READ_ONLY_API = new Set([
  'api/operatori/checkLogin',
  'api/operatori/checkLogin2PA',
  'api/operatori/logout',
  'api/operatori/getMenu',
  'api/conti/getAutolimitazioneDepositi',
  'api/conti/ricercaContogiocoSession',
  'api/conti/loadAccountsSession',
  'api/conti/getStatisticaAll',           /* statistica giochi multi-livello: avvia la ricerca */
  'api/conti/loadStatisticaAll',          /*   … e ne legge il risultato */
  'api/conti/getStatisticaMovimentiAll',  /* statistica movimenti: avvia la ricerca */
  'api/conti/loadStatisticaMovimentiAll', /*   … e ne legge il risultato */
  'api/puntivendita/getEtichetteMultiTimer', /* gestione etichette: avvia la ricerca dei conti per etichetta */
  'api/puntivendita/loadEtichetteMulti',     /*   … e ne legge il risultato */
  'api/promozioni/ricercaVerificaContabile', /* verifica contabile bonus accreditati (BONUS_PTLF): avvia la ricerca */
  'api/promozioni/loadVerificaContabile',    /*   … e ne legge il risultato */
  /* statistica conti (registrazioni, documenti, report KPI giornaliero): imbuto degli Utenti diretti (solo totali) e diagnostica (waProbe) */
  'api/conti/dailyReportKPIsTemplate3',
  'api/conti/loadDailyReportKPIsTemplate3',
  'api/conti/statisticheTelematicoAsync',
  'api/conti/loadStatisticheTelematico',
  'api/conti/loadStatoDocumenti',
  'api/conti/loadStatoConti',
]);

/* etichette VIP in webanagrafica (gestione etichette): id → etichetta del Tracker.
   Se un conto ne ha più d'una si tiene quella che aveva già, altrimenti in quest'ordine. */
const VIP_LABEL_IDS = { 7: 'VIP Cross', 5: 'VIP Casino', 6: 'VIP Sport', 8: 'POTENTIAL VIP CASINO', 9: 'POTENTIAL VIP SPORT' };
const VIP_LABEL_ORDER = ['7', '5', '6', '8', '9'];

/* promoter (skin) degli affiliati: id_conto in webanagrafica → chiave usata dal Tracker */
const AFF_SKINS = [
  { skin: 'pvr', id: 86210 },  /* MARATHONBETPVR-SKIN */
  { skin: 'mb', id: 37966 },   /* MARATHONBET-SKIN */
  { skin: 'tip', id: 151934 }, /* MARATHONBETTIPSTER-SKIN */
];
/* reti della skin PVR (come affNetworkOf in index.html) */
const AFF_NETWORKS = { TANGO_PVR_NETWORK: 'TANGO_PVR_NETWORK', TANGO_WEB_NETWORK: 'TANGO_WEB_NETWORK', SUPERNETBREATH: 'SuperNetbreath' };
/* codici di aggregazione delle due statistiche */
const AGG_CONTO_PIATTAFORMA = 21, AGG_PADRE_CATEGORIA = 24, AGG_MOV_CONTO_DATA = 3, AGG_MOV_CONTO = 1;
const EX_VIP_LABEL_ID = 11; /* EX VIP: clienti VIP con conto chiuso o autoesclusi */
/* watchlist: conti senza etichetta VIP con depositi rilevanti */
const WATCH = { dep1: 300, avg: 150, keepGgr: 50 }; /* entra con depositi ieri ≥ 300 € o media ≥ 150 €/g; poi resta finché il GGR medio (sport + casino) è almeno 50 €/g */
/* lo storico di webanagrafica (movimenti e giocate) parte da qui: prima non ci sono dati */
const MOV_HISTORY_FROM = '2025-03-24';
/* il lifetime delle giocate si calcola mese per mese da qui: una ricerca su tutto il periodo
   impiega circa 5 minuti ogni 90 conti, una ricerca mensile pochi secondi */
const LT_GAMES_FROM = '2025-03';
/* piattaforme delle scommesse (codici che iniziano con PS) */
const SPORT_PLATFORMS = 'PSQF,PSIP-IQF,PSIP-RIV,PSR-TRIS,PSR-BIG,PSV,PSCP';
/* NGR lifetime come nei dati già presenti: GGR × 0,73 − bonus */
const LT_NGR_FACTOR = 0.73;

/* endpoint di sola lettura sulle autoesclusioni, trovati nel codice della scheda conto (get…/load…/ricerca… con "escl" nel nome) */
const SELF_EXCL_READ = /^api\/[a-z]+\/(get|load|ricerca)[A-Za-z0-9_]*(escl|Escl|ESCL)[A-Za-z0-9_]*$/;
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
  async getText(path) {
    const res = await fetch(BASE + path, { headers: { Cookie: this.cookieHeader(), 'User-Agent': 'Mozilla/5.0 (MBI Performance Tracker)' }, redirect: 'manual' });
    this.keepCookies(res); return res.ok ? res.text() : '';
  }
  async api(path, body, referer) {
    if (!READ_ONLY_API.has(path) && !SELF_EXCL_READ.test(path)) throw new Error('Endpoint non ammesso (sola lettura): ' + path);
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
/* compleanno: si tiene solo giorno e mese ('MM-DD'), mai l'anno */
const BD_KEY = /nascit|birth/i;
function bdOf(v) {
  if (v === null || v === undefined || v === '') return null;
  const t = String(v).trim(); let m;
  if ((m = t.match(/^(\d{4})-?(\d{2})-?(\d{2})/))) return okBd(m[2], m[3]);          /* 1980-05-12, 19800512, ISO */
  if ((m = t.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})/))) return okBd(m[2], m[1]); /* 12/05/1980 */
  if (/^\d{11,13}$/.test(t)) { const d = new Date(+t); return okBd(d.getUTCMonth() + 1, d.getUTCDate()); }
  return null;
}
function okBd(mm, dd) { mm = +mm; dd = +dd; return mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31 ? String(mm).padStart(2, '0') + '-' + String(dd).padStart(2, '0') : null; }
/* anno di nascita (solo l'anno, per la fascia d'età 18–24 / 25+ dei controlli di gioco responsabile) */
function byFromRow(o) {
  for (const k of Object.keys(o || {})) if (BD_KEY.test(k)) {
    const t = String(o[k] == null ? '' : o[k]).trim(); let m;
    if ((m = t.match(/^(\d{4})-?\d{2}-?\d{2}/))) return +m[1];
    if ((m = t.match(/^\d{1,2}[\/.\-]\d{1,2}[\/.\-](\d{4})/))) return +m[1];
    if (/^\d{11,13}$/.test(t)) return new Date(+t).getUTCFullYear();
  }
  return null;
}
function bdFromRow(o) { for (const k of Object.keys(o || {})) if (BD_KEY.test(k)) { const b = bdOf(o[k]); if (b) return b; } return null; }
let bdKeysLogged = false;

async function fetchConsents(s, ids, log) {
  const rows = {}; const acc = {}; let err = 0, seq = Date.now();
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
      const bd = bdFromRow(o); if (bd) r.bd = bd;
      const by = byFromRow(o); if (by && by > 1900 && by <= new Date().getUTCFullYear() - 18) r.by = by;
      else if (log && !bdKeysLogged) { bdKeysLogged = true; log.push('compleanno: campo non trovato nella scheda conto (campi: ' + Object.keys(o).filter((k) => /dat|nasc|birth/i.test(k)).join(', ') + ')'); }
      rows[id] = r; acc[id] = { st: +o.statoConto || 0, nick: String(o.nick || '') };
    } catch (e) { err++; }
  });
  return { rows, err, acc };
}

/* ── statistiche di webanagrafica: la ricerca parte con get…, il risultato arriva con load… quando è pronto ── */
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
let tsSeq = Date.now();
async function runStat(s, kind, params, maxMs) {
  const games = kind === 'giochi';
  const getP = games ? 'api/conti/getStatisticaAll' : 'api/conti/getStatisticaMovimentiAll';
  const loadP = games ? 'api/conti/loadStatisticaAll' : 'api/conti/loadStatisticaMovimentiAll';
  const ref = games ? 'statisticagiochimultilivello.jsp' : 'statisticamovimenti.jsp';
  const timestamp = String(tsSeq++);
  const base = games
    ? { timestamp, is_num: 0, id_conto: 0, id_conto_pv: -1, piattaforme: '', id_modo_esercizio: 0, v_conti: '', modo_gerarchia: 0 }
    : { timestamp, id_conto: 0, id_conto_pv: -1, piattaforme: '{"depositi":[all],"prelievi":[all]}', v_conti: '', id_modo_esercizio: 0 };
  await s.api(getP, { ...base, ...params }, ref);
  const t0 = Date.now(); let wait = 1500;
  while (Date.now() - t0 < (maxMs || 600000)) {
    await sleep(wait); wait = Math.min(wait + 500, 5000);
    const r = await s.api(loadP, games ? { timestamp, is_num: 0 } : { timestamp }, ref);
    if (Array.isArray(r)) return Array.isArray(r[0]) ? r[0] : r;
  }
  throw new Error('statistica ' + kind + ' ' + params.da_data + '–' + params.a_data + ': nessun risultato entro il tempo massimo');
}
/* statistica conti per padre (registrati, verificati, primi depositi): solo totali, "quale: 2". Le altre varianti contengono dati anagrafici e non si usano. */
async function runConti(s, da, a, padre) {
  const timestamp = String(tsSeq++), ref = 'statisticaconti.jsp';
  await s.api('api/conti/statisticheTelematicoAsync', { da_data: da, a_data: a, id_conto_padre: padre, sigla_promo: '', quale: 2, timestamp, timestampPrecedente: '' }, ref);
  const t0 = Date.now();
  while (Date.now() - t0 < 120000) {
    await sleep(2000);
    const r = await s.api('api/conti/loadStatisticheTelematico', { timestamp }, ref);
    if (Array.isArray(r)) return Array.isArray(r[0]) ? r[0] : r;
  }
  throw new Error('statistica conti ' + da + '–' + a + ': nessun risultato entro il tempo massimo');
}
const ymd = (d) => d.replace(/-/g, '');                 /* 'YYYY-MM-DD' → 'YYYYMMDD' */
const isoOf = (d) => d.slice(0, 4) + '-' + d.slice(4, 6) + '-' + d.slice(6, 8);
const eur = (v) => Math.round(+v || 0) / 100;          /* webanagrafica dà i centesimi */
const r2 = (v) => Math.round(v * 100) / 100;
const isPoker = (p) => /^MICROP/i.test(String(p || '')); /* MICROPC cash, MICROPT tornei (i codici CMICRO… sono casino) */
const isVirtual = (p) => /^PSV/i.test(String(p || ''));
const isSport = (p) => /^PS/i.test(String(p || ''));    /* PSQF, PSIP-…, PSR-…, PSV = scommesse */
function chunks(a, n) { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; }

/* date di riferimento in ora italiana: ieri = ultimo giorno completo */
function romeDates() {
  const fmt = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  const today = fmt(new Date());
  const y = new Date(today + 'T12:00:00Z'); y.setUTCDate(y.getUTCDate() - 1);
  const yesterday = y.toISOString().slice(0, 10);
  return { today, yesterday };
}
function monthBounds(period, upTo) {
  const [Y, M] = period.split('-').map(Number);
  const last = new Date(Date.UTC(Y, M, 0)).getUTCDate();
  const end = upTo && upTo.slice(0, 7) === period ? upTo : period + '-' + String(last).padStart(2, '0');
  return { from: period + '-01', to: end, partialTo: +end.slice(8, 10) < last ? +end.slice(8, 10) : null };
}
function nextPeriod(p) { const [Y, M] = p.split('-').map(Number); const d = new Date(Date.UTC(Y, M, 1)); return d.toISOString().slice(0, 7); }
function prevPeriod(p) { const [Y, M] = p.split('-').map(Number); const d = new Date(Date.UTC(Y, M - 2, 1)); return d.toISOString().slice(0, 7); }

/* giocate per conto e piattaforma, divise in sport e casino (solo i VIP passati in ids) */
async function vipGames(s, ids, from, to, piattaforme) {
  const out = {}; const nick = {}; const reg = {};
  for (const part of chunks(ids, 300)) {
    const rows = await runStat(s, 'giochi', { da_data: ymd(from), a_data: ymd(to), aggregazione: AGG_CONTO_PIATTAFORMA, v_conti: part.join(','), piattaforme: piattaforme || '' });
    rows.forEach((x) => {
      const id = String(x.id_conto); if (!part.includes(id)) return;
      const o = out[id] || (out[id] = { sTurn: 0, sWin: 0, sBon: 0, sGgr: 0, cTurn: 0, cWin: 0, cBon: 0, cGgr: 0, cBuy: 0, pBuy: 0, pGgr: 0, vTurn: 0, vGgr: 0 });
      const k = isSport(x.piattaforma) ? 's' : 'c';
      const bet = eur(x.bet), won = eur(x.won), ref = eur(x.refund);
      /* dettaglio per il MTD report: poker (dentro casino), virtuali (dentro sport), buy-in del casino */
      if (isVirtual(x.piattaforma)) { o.vTurn += bet; o.vGgr += bet - won - ref; }
      else if (isPoker(x.piattaforma)) { o.pBuy += eur(x.BUY_IN); o.pGgr += bet - won - ref; }
      else if (k === 'c') o.cBuy += eur(x.BUY_IN);
      o[k + 'Turn'] += bet; o[k + 'Win'] += won; o[k + 'Bon'] += eur(x.bet_bonus); o[k + 'Ggr'] += bet - won - ref;
      if (x.nick) nick[id] = String(x.nick);
      if (x.data_creazione) reg[id] = isoOf(String(x.data_creazione).slice(0, 8));
    });
  }
  Object.values(out).forEach((o) => Object.keys(o).forEach((k) => { o[k] = r2(o[k]); }));
  return { rows: out, nick, reg };
}

/* depositi (tipo 27) e prelievi (tipo 28) per conto e giorno */
async function vipMoves(s, ids, from, to) {
  const days = {}; /* id → {YYYY-MM-DD: [dep, wd, nDep]} */
  for (const part of chunks(ids, 300)) {
    const rows = await runStat(s, 'movimenti', { da_data: ymd(from), a_data: ymd(to), aggregazione: AGG_MOV_CONTO_DATA, v_conti: part.join(',') });
    rows.forEach((x) => {
      const id = String(x.id_conto); if (!part.includes(id) || !x.giorno) return;
      const d = isoOf(String(x.giorno)); const t = String(x.tipo);
      const v = (days[id] || (days[id] = {}))[d] || (days[id][d] = [0, 0, 0]);
      if (t === '27') { v[0] += eur(x.importo); v[2] += +x.numero || 0; }
      else if (t === '28') v[1] += Math.abs(eur(x.importo));
    });
  }
  return days;
}

/* VIP: mese in corso (fino a ieri), nei primi giorni del mese anche il mese chiuso, lifetime, giorni senza deposito */
/* calcolo comune a VIP e watchlist: lifetime, movimenti, date, mesi (senza salvare) */
async function computeFigures(s, ids, labels, oldMeta, log, what) {
  const { today, yesterday } = romeDates();
  const cur = yesterday.slice(0, 7);
  what = what || 'VIP';

  /* Lifetime delle giocate.
     Casino: somma dei mesi dall'inizio dello storico (una ricerca su tutto il periodo impiega diversi minuti,
     una mensile pochi secondi; per il casino le due somme coincidono).
     Sport: una ricerca su tutto il periodo filtrata sulle scommesse (meno di un minuto), perché le scommesse
     a cavallo di due mesi non compaiono nelle ricerche mensili. */
  const byMonth = {}; const ltG = { rows: {}, nick: {}, reg: {} };
  const z = () => ({ sTurn: 0, sWin: 0, sBon: 0, sGgr: 0, cTurn: 0, cWin: 0, cBon: 0, cGgr: 0 });
  for (let p = LT_GAMES_FROM; p <= cur; p = nextPeriod(p)) {
    const b = monthBounds(p, yesterday);
    const G = await vipGames(s, ids, b.from, b.to); byMonth[p] = G;
    Object.entries(G.rows).forEach(([id, g]) => { const o = ltG.rows[id] || (ltG.rows[id] = z()); ['cTurn', 'cWin', 'cBon', 'cGgr'].forEach((k) => { o[k] = r2(o[k] + (g[k] || 0)); }); });
    Object.assign(ltG.nick, G.nick); Object.entries(G.reg).forEach(([id, d]) => { if (!ltG.reg[id]) ltG.reg[id] = d; });
  }
  const SP = await vipGames(s, ids, '2010-01-01', yesterday, SPORT_PLATFORMS);
  Object.entries(SP.rows).forEach(([id, g]) => { const o = ltG.rows[id] || (ltG.rows[id] = z()); ['sTurn', 'sWin', 'sBon', 'sGgr'].forEach((k) => { o[k] = g[k] || 0; }); });
  Object.entries(SP.nick).forEach(([id, n]) => { if (!ltG.nick[id]) ltG.nick[id] = n; });
  Object.entries(SP.reg).forEach(([id, d]) => { if (!ltG.reg[id]) ltG.reg[id] = d; });
  log.push((what === 'VIP' ? '' : what + ' · ') + 'giocate lifetime (casino ' + Object.keys(byMonth).length + ' mesi, sport intero periodo): ' + Object.keys(ltG.rows).length + ' ' + what);
  /* movimenti giornalieri su tutto lo storico (una ricerca, pochi secondi): totali, date, giorni senza deposito */
  const mv = await vipMoves(s, ids, '2010-01-01', yesterday); log.push((what === 'VIP' ? '' : what + ' · ') + 'movimenti lifetime: ' + Object.keys(mv).length + ' ' + what);
  if (!Object.keys(ltG.rows).length || !Object.keys(mv).length) throw new Error(what + ': webanagrafica non ha restituito dati lifetime, nessun salvataggio');

  const prevNick = (id) => (oldMeta.lt && oldMeta.lt[id] && oldMeta.lt[id].nick) || '';
  const lt = {}; const dep = {}; const info = {}; let since = null;
  const ytd = new Date(yesterday + 'T00:00:00Z');
  ids.forEach((id) => {
    const g = ltG.rows[id] || { sTurn: 0, sWin: 0, sBon: 0, sGgr: 0, cTurn: 0, cWin: 0, cBon: 0, cGgr: 0 };
    const D = mv[id] || {}; const dates = Object.keys(D).sort();
    let dSum = 0, wSum = 0, last = null, fd = null, d7 = 0, d15 = 0, d30 = 0, n30 = 0;
    dates.forEach((d) => {
      const [a, b, n] = D[d]; dSum += a; wSum += b;
      if (a > 0) { last = d; if (!fd) fd = d; const age = Math.round((ytd - new Date(d + 'T00:00:00Z')) / 864e5);
        if (age < 7) d7 += a; if (age < 15) d15 += a; if (age < 30) { d30 += a; n30 += n; } }
      if (!since || d < since) since = d;
    });
    lt[id] = { nick: ltG.nick[id] || prevNick(id), dep: r2(dSum), wd: r2(wSum), cf: r2(dSum - wSum),
      sTurn: g.sTurn, sGgr: g.sGgr, sBon: g.sBon, sNgr: r2(g.sGgr * LT_NGR_FACTOR - g.sBon),
      cTurn: g.cTurn, cGgr: g.cGgr, cBon: g.cBon, cNgr: r2(g.cGgr * LT_NGR_FACTOR - g.cBon) };
    if (last) dep[id] = { last, d7: r2(d7), d15: r2(d15), d30: r2(d30), n30 };
    const old = (oldMeta.info && oldMeta.info[id]) || {};
    const i = { reg: ltG.reg[id] || old.reg || null };
    if (fd) { i.fd = fd; if (fd <= addDays(MOV_HISTORY_FROM, 2)) { i.fdOld = 1; i.fdFrom = MOV_HISTORY_FROM; } }
    else if (old.fd) { i.fd = old.fd; if (old.fdOld) { i.fdOld = 1; i.fdFrom = old.fdFrom; } }
    if (!i.reg) delete i.reg;
    info[id] = i;
  });

  /* un mese: righe (mese per conto) e depositi giornalieri */
  async function snapOf(p) {
    const b = monthBounds(p, yesterday);
    const G = byMonth[p] || await vipGames(s, ids, b.from, b.to);
    const rows = ids.map((id) => {
      const g = G.rows[id] || {}; const D = mv[id] || {};
      let d = 0, w = 0; Object.keys(D).forEach((k) => { if (k >= b.from && k <= b.to) { d += D[k][0]; w += D[k][1]; } });
      const m = { dep: r2(d), wd: r2(w), cf: r2(d - w), sTurn: g.sTurn || 0, sWin: g.sWin || 0, sBon: g.sBon || 0, sGgr: g.sGgr || 0, cTurn: g.cTurn || 0, cWin: g.cWin || 0, cBon: g.cBon || 0, cGgr: g.cGgr || 0 };
      m.sNgr = r2(m.sGgr - m.sBon); m.cNgr = r2(m.cGgr - m.cBon);
      return { id, nick: G.nick[id] || lt[id].nick || '', label: labels[id], m };
    });
    const daily = {};
    ids.forEach((id) => { const D = mv[id] || {}; Object.keys(D).forEach((k) => { if (k >= b.from && k <= b.to && (D[k][0] || D[k][1])) (daily[id] || (daily[id] = {}))[k.slice(8, 10)] = [r2(D[k][0]), r2(D[k][1])]; }); });
    return { snap: { reportDate: today, period: p, partialTo: b.partialTo, source: 'webanagrafica', rows, daily, dailyTo: b.to }, nGames: Object.keys(G.rows).length, partialTo: b.partialTo };
  }
  return { today, yesterday, cur, lt, dep, info, since, byMonth, mv, snapOf };
}

/* ── MTD REPORT (sotto-scheda della sezione VIP) ──
   operatorData/<uid>_vip_mtd = {asOf, ids: JSON [id…], months: {YYYY-MM: JSON {id: [depositi, prelievi, giocato sport, GGR sport, bonus sport,
   buy-in casino, GGR casino, bonus casino, buy-in poker, GGR poker, giocato virtuali, GGR virtuali]}}}
   Sport senza virtuali e casino senza poker; i bonus di virtuali e poker restano in sport e casino.
   Nessuna ricerca in più: usa i mesi e i movimenti già scaricati per il lifetime. Testo JSON per il limite di voci d'indice di Firestore. */
const MTD_MONTHS = 24;
function buildVipMtd(ids, F) {
  const months = {};
  Object.keys(F.byMonth).sort().slice(-MTD_MONTHS).forEach((p) => {
    const b = monthBounds(p, F.yesterday); const out = {};
    ids.forEach((id) => {
      const g = F.byMonth[p].rows[id] || {}; const D = F.mv[id] || {};
      let d = 0, w = 0; Object.keys(D).forEach((k) => { if (k >= b.from && k <= b.to) { d += D[k][0]; w += D[k][1]; } });
      const n = (k) => g[k] || 0;
      const a = [d, w, n('sTurn') - n('vTurn'), n('sGgr') - n('vGgr'), n('sBon'), n('cBuy'), n('cGgr') - n('pGgr'), n('cBon'), n('pBuy'), n('pGgr'), n('vTurn'), n('vGgr')].map(r2);
      if (a.some((v) => v !== 0)) out[id] = a;
    });
    months[p] = JSON.stringify(out);
  });
  return months;
}

/* ── GIOCO RESPONSABILE: giocate giornaliere dei VIP ──
   operatorData/<uid>_rg_day_<YYYY-MM> = {userId, kind:'rg-day', period, days:{DD:{id:[giocato, spesa netta, giocate, giocato casino, n. depositi]}}}
   spesa netta = giocato − vincite − rimborsi (al netto, come nella Convenzione). Solo i conti VIP.
   Ogni giorno: ieri + fino a RG_BACKFILL giorni mancanti degli ultimi RG_DAYS, entro RG_BUDGET_MS. */
const RG_DAYS = 92, RG_BACKFILL = 10, RG_BUDGET_MS = 300000;
async function syncRgDaily(s, uid, ids, log) {
  const t0 = Date.now();
  const { yesterday } = romeDates();
  const col = fs.collection('operatorData');
  const want = []; for (let i = 0; i < RG_DAYS; i++) want.push(addDays(yesterday, -i));
  const docs = {};
  for (const p of [...new Set(want.map((d) => d.slice(0, 7)))]) { const d = await col.doc(uid + '_rg_day_' + p).get(); docs[p] = (d.exists && d.data().days) || {}; }
  const have = (d) => !!docs[d.slice(0, 7)][d.slice(8, 10)];
  const todo = [yesterday].concat(want.slice(1).filter((d) => !have(d)).slice(0, RG_BACKFILL));
  const done = []; const touched = new Set();
  const idSet = new Set(ids);
  const from = todo.slice().sort()[0];
  let mv = {}; try { mv = await vipMoves(s, ids, from, yesterday); } catch (e) { log.push('gioco responsabile, depositi giornalieri: ' + e.message); }
  for (const day of todo) {
    if (Date.now() - t0 > RG_BUDGET_MS) break;
    const out = {};
    for (const part of chunks(ids, 300)) {
      const rows = await runStat(s, 'giochi', { da_data: ymd(day), a_data: ymd(day), aggregazione: AGG_CONTO_PIATTAFORMA, v_conti: part.join(',') });
      rows.forEach((x) => {
        const id = String(x.id_conto); if (!idSet.has(id)) return;
        const o = out[id] || (out[id] = [0, 0, 0, 0, 0]);
        const bet = eur(x.bet);
        o[0] += bet; o[1] += bet - eur(x.won) - eur(x.refund); o[2] += +x.num_ticket || +x.numero || 0;
        if (!isSport(x.piattaforma)) o[3] += bet;
      });
    }
    Object.keys(mv).forEach((id) => { const v = mv[id][day]; if (v && v[2]) { const o = out[id] || (out[id] = [0, 0, 0, 0, 0]); o[4] = v[2]; } });
    Object.values(out).forEach((o) => { o[0] = r2(o[0]); o[1] = r2(o[1]); o[3] = r2(o[3]); });
    docs[day.slice(0, 7)][day.slice(8, 10)] = out; touched.add(day.slice(0, 7)); done.push(day);
  }
  for (const p of touched) await col.doc(uid + '_rg_day_' + p).set({ userId: uid, kind: 'rg-day', period: p, days: docs[p], updatedAt: new Date().toISOString() });
  const missing = want.filter((d) => !have(d)).length;
  log.push('gioco responsabile: ' + done.length + ' giorni di giocate VIP salvati' + (missing ? ' (' + missing + ' giorni dello storico ancora da recuperare)' : ''));
  return { days: done.length, missing };
}

async function syncVipFigures(s, uid, ids, labels, oldMeta, log) {
  const F = await computeFigures(s, ids, labels, oldMeta, log, 'VIP');
  const { yesterday, cur, lt, dep, info, since } = F;
  const periods = [cur]; if (+yesterday.slice(8, 10) <= 5) periods.unshift(prevPeriod(cur));
  const snaps = {};
  for (const p of periods) {
    const r = await F.snapOf(p); snaps[p] = r.snap;
    log.push(p + (r.partialTo ? ' (al ' + r.partialTo + ')' : ' (completo)') + ': ' + r.nGames + ' VIP con giocate');
  }

  /* controlli prima di salvare */
  const ltNgr = Object.values(lt).reduce((a, x) => a + x.sNgr + x.cNgr, 0);
  if (!(ltNgr > 0)) throw new Error('VIP: NGR lifetime totale non positivo, nessun salvataggio');
  /* il giocato e i depositi del mese non possono superare quelli lifetime (tolleranza 1%) */
  for (const p of Object.keys(snaps)) {
    const bad = snaps[p].rows.filter((r) => { const l = lt[r.id];
      return (r.m.sTurn + r.m.cTurn) > (l.sTurn + l.cTurn) * 1.01 + 1 || r.m.dep > l.dep * 1.01 + 1; });
    if (bad.length > ids.length * 0.02) throw new Error('VIP: ' + bad.length + ' VIP con il mese ' + p + ' superiore al lifetime, nessun salvataggio');
  }

  /* salvataggio */
  const col = fs.collection('operatorData');
  for (const p of Object.keys(snaps)) await col.doc(uid + '_vip_' + p).set({ userId: uid, kind: 'vip', period: p, snapshot: snaps[p] });
  const idxRef = col.doc(uid + '_vip_index'); const idx = await idxRef.get();
  const all = new Set(((idx.exists && idx.data().periods) || []).concat(Object.keys(snaps)));
  await idxRef.set({ userId: uid, kind: 'vip-index', periods: [...all].sort(), updatedAt: new Date().toISOString() });
  await col.doc(uid + '_vip_meta').update({ 'meta.asOf': yesterday, 'meta.lt': lt, 'meta.dep': { asOf: yesterday, since: since || MOV_HISTORY_FROM, rows: dep }, 'meta.info': info });
  try { /* un errore qui non deve fermare il resto della sincronizzazione */
    const months = buildVipMtd(ids, F);
    await col.doc(uid + '_vip_mtd').set({ userId: uid, kind: 'vip-mtd', asOf: yesterday, ids: JSON.stringify(ids), months, updatedAt: new Date().toISOString() });
    log.push('MTD report VIP: ' + Object.keys(months).length + ' mesi');
  } catch (e) { log.push('MTD report VIP: ' + e.message); }
  return { periods: Object.keys(snaps), asOf: yesterday };
}
function addDays(d, n) { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }

/* Affiliati: statistica giochi multi-livello per padre e categoria, una ricerca per promoter (come l'export_grid_stat_all) */
function affRow(x, sk) {
  const bet = eur(x.bet), won = eur(x.won);
  let network;
  if (sk.skin === 'mb') network = 'MARATHONBET_SKIN';
  else if (sk.skin === 'tip') network = 'MARATHONBET_TIPSTER';
  else { network = 'ALTRO_PVR'; for (const c of [x.cod_punto, x.cod_punto, x.cod_pv1, x.cod_pv2, x.cod_pv3]) { const k = String(c || '').trim().toUpperCase(); if (AFF_NETWORKS[k]) { network = AFF_NETWORKS[k]; break; } } }
  return { cat: String(x.categoria || '').toLowerCase().trim(), aff: String(x.cod_punto).trim(), padre: String(x.punto_padre || '').trim(), network, skin: sk.skin,
    buyIn: eur(x.BUY_IN), giocato: bet, vinto: won, ggr: r2(bet - won - eur(x.refund)), rake: eur(x.rake), tickets: +x.num_ticket || 0, conti: +x.accounts_attivi || 0, bonus: eur(x.bet_bonus) };
}

/* ── AFFILIATI · STESSI GIORNI ──
   Per confrontare il mese in corso (dal 1 a ieri) con gli stessi giorni dei mesi passati: per ognuno dei 6 mesi
   precedenti e per lo stesso mese dell'anno prima si scaricano i giorni dal 1 al giorno di ieri.
   Un documento per mese: operatorData/<uid>_affsd_<YYYY-MM> {day, rows:[{a,c,n,g,r,gg,k,b}]} + indice _affsd_index. */
async function syncAffSameDays(s, uid, log) {
  const { yesterday } = romeDates();
  const cur = yesterday.slice(0, 7), day = +yesterday.slice(8, 10);
  const months = []; let p = cur; for (let i = 0; i < 6; i++) { p = prevPeriod(p); months.push(p); }
  let yoy = cur; for (let i = 0; i < 12; i++) yoy = prevPeriod(yoy); months.push(yoy);
  const col = fs.collection('operatorData'); const done = [];
  for (const m of months) {
    const last = +monthBounds(m).to.slice(8, 10); const d = Math.min(day, last);
    const to = m + '-' + String(d).padStart(2, '0');
    const out = [];
    for (const sk of AFF_SKINS) {
      const rows = await runStat(s, 'giochi', { da_data: ymd(m + '-01'), a_data: ymd(to), aggregazione: AGG_PADRE_CATEGORIA, id_conto_pv: sk.id });
      rows.filter((x) => x.cod_punto).forEach((x) => { const r = affRow(x, sk); out.push({ a: r.aff, c: r.cat, n: r.network, g: r2(r.giocato), r: r2(r.rake), gg: r.ggr, k: r.conti, b: r2(r.bonus) }); });
    }
    await col.doc(uid + '_affsd_' + m).set({ userId: uid, kind: 'aff-sameday', month: m, day: d, rows: out });
    done.push(m);
  }
  await col.doc(uid + '_affsd_index').set({ userId: uid, kind: 'aff-sameday-index', asOf: yesterday, cur, day, months: done, yoy });
  log.push('affiliati stessi giorni (1–' + day + '): ' + done.length + ' mesi');
  return { day, months: done };
}

async function syncAffiliates(s, uid, log) {
  const { yesterday } = romeDates();
  const cur = yesterday.slice(0, 7);
  const periods = [cur]; if (+yesterday.slice(8, 10) <= 5) periods.unshift(prevPeriod(cur));
  const done = [];
  for (const p of periods) {
    const b = monthBounds(p, yesterday);
    const fresh = {}; /* skin → righe */
    for (const sk of AFF_SKINS) {
      const rows = await runStat(s, 'giochi', { da_data: ymd(b.from), a_data: ymd(b.to), aggregazione: AGG_PADRE_CATEGORIA, id_conto_pv: sk.id });
      fresh[sk.skin] = rows.filter((x) => x.cod_punto).map((x) => affRow(x, sk));
    }
    /* la skin PVR deve esserci sempre: se è vuota qualcosa non va e non si tocca il mese */
    if (!fresh.pvr.length) { log.push('affiliati ' + p + ': skin PVR vuota, mese non aggiornato'); continue; }
    const ref = fs.collection('uploads').doc(uid + '_' + p);
    const old = await ref.get();
    const keep = ((old.exists && old.data().data) || []).filter((r) => !AFF_SKINS.some((k) => k.skin === (r.skin || 'pvr')));
    const data = keep.concat(fresh.pvr, fresh.mb, fresh.tip);
    await ref.set({ userId: uid, monthKey: p, data, partialTo: b.partialTo, source: 'webanagrafica', syncedAt: new Date().toISOString(), updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    const rake = data.reduce((a, r) => a + (+r.rake || 0), 0);
    log.push('affiliati ' + p + (b.partialTo ? ' (al ' + b.partialTo + ')' : '') + ': ' + data.length + ' righe, rake ' + Math.round(rake) + ' €');
    done.push(p);
  }
  return { periods: done, asOf: yesterday };
}

/* ── COPIA CONDIVISA (shared/) ──
   Copia in sola lettura per la dashboard di un collega: solo affiliati aggregati, nessun dato dei giocatori.
   Parte dai mesi già salvati in uploads/<uid>_<mese> (sync e caricamenti manuali), un documento per mese:
     shared/affiliates_<YYYY-MM> {month, partialTo, rows:[{affiliate, parent, network, skin, category,
       turnover, won, ggr, rake, bonus, activeAccounts, tickets}]}
     shared/index {asOf, months, updatedAt}
   Le regole di Firestore danno al collega la sola lettura di shared/; la funzione scrive con l'Admin SDK. */
const SHARED_MONTHS_IT = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
function sharedMonthKey(k) {
  const t = String(k || '').replace(/^undefined\s*/, '').trim();
  if (/^\d{4}-\d{2}$/.test(t)) return t;
  const m = t.match(/^([A-Za-zÀ-ú]+)\s+(\d{4})$/);
  if (m) { const w = m[1].toLowerCase(); const i = SHARED_MONTHS_IT.findIndex((x) => x === w || x.slice(0, 3) === w); if (i >= 0) return m[2] + '-' + String(i + 1).padStart(2, '0'); }
  return null;
}
async function syncShared(uid, log) {
  const { yesterday } = romeDates();
  const snap = await fs.collection('uploads').where('userId', '==', uid).get();
  const months = []; let skipped = 0;
  for (const d of snap.docs) {
    const x = d.data(); const month = sharedMonthKey(x.monthKey);
    if (!month || !Array.isArray(x.data)) { skipped++; continue; }
    const rows = x.data.map((r) => ({
      affiliate: String(r.aff || ''), parent: String(r.padre || ''), network: String(r.network || ''), skin: String(r.skin || 'pvr'),
      category: String(r.cat || ''), turnover: r2(+r.giocato || 0), won: r2(+r.vinto || 0), ggr: r2(+r.ggr || 0), rake: r2(+r.rake || 0),
      bonus: r2(+r.bonus || 0), activeAccounts: +r.conti || 0, tickets: +r.tickets || 0,
    }));
    await fs.collection('shared').doc('affiliates_' + month).set({ month, partialTo: x.partialTo || '', rows, updatedAt: new Date().toISOString() });
    months.push(month);
  }
  if (!months.length) throw new Error('nessun mese affiliati da copiare');
  months.sort();
  await fs.collection('shared').doc('index').set({ asOf: yesterday, months, updatedAt: new Date().toISOString() });
  log.push('copia condivisa: ' + months.length + ' mesi' + (skipped ? ' (' + skipped + ' documenti saltati)' : ''));
  return { months: months.length, skipped };
}

/* Esecuzione completa con una sola sessione (l'utente tecnico non può avere due sessioni aperte).
   Ogni parte ha il suo esito: se una fallisce, le altre vengono comunque salvate. */
/* ── elenco VIP: conti con etichetta VIP in webanagrafica ──
   aggiunge i nuovi, aggiorna le etichette cambiate, toglie chi non ha più un'etichetta VIP
   (i suoi dati storici restano nei mesi già salvati) */
async function fetchLabelRows(s) {
  const ts = String(Date.now());
  await s.api('api/puntivendita/getEtichetteMultiTimer', { timestamp: ts, v_etichette: Object.keys(VIP_LABEL_IDS).concat([EX_VIP_LABEL_ID]).join(','), criterio: 1, id_conto_partner: 0, da_data: '', a_data: '', id_stato_conto: -1, tipo: 'a' });
  const t0 = Date.now(); let rows = null;
  while (Date.now() - t0 < 120000) {
    const r = await s.api('api/puntivendita/loadEtichetteMulti', { timestamp: ts });
    let j = r; if (typeof r === 'string' && r.length > 2) { try { j = JSON.parse(r); } catch (e) { j = null; } }
    if (Array.isArray(j) && j.length) { rows = Array.isArray(j[0]) ? j[0] : j; break; }
    await new Promise((ok) => setTimeout(ok, 2000));
  }
  if (!rows) throw new Error('elenco etichette non ricevuto');
  return rows;
}
async function syncLabels(s, metaRef, labels, log) {
  const rows = await fetchLabelRows(s);
  const next = {}; const exVip = []; const bdays = {};
  rows.forEach((x) => {
    const id = String(x.id_conto || ''); if (!id) return;
    const bd = bdFromRow(x); if (bd) bdays[id] = bd;
    const et = String(x.v_etichette || '').split(',').map((v) => v.trim());
    const cur = labels[id]; const curId = Object.keys(VIP_LABEL_IDS).find((k) => VIP_LABEL_IDS[k] === cur);
    const pick = curId && et.includes(curId) ? curId : VIP_LABEL_ORDER.find((k) => et.includes(k));
    if (pick) next[id] = VIP_LABEL_IDS[pick];
    else if (et.includes(String(EX_VIP_LABEL_ID))) exVip.push(id);
  });
  const n = Object.keys(next).length, old = Object.keys(labels).length;
  /* protezione: se la risposta sembra incompleta non si tocca l'elenco */
  if (n < old * 0.8) throw new Error('solo ' + n + ' VIP con etichetta contro ' + old + ' attuali: elenco non aggiornato');
  const added = Object.keys(next).filter((id) => !labels[id]);
  const removed = Object.keys(labels).filter((id) => !next[id]);
  const changed = Object.keys(next).filter((id) => labels[id] && labels[id] !== next[id]);
  /* registro delle nuove etichette (data in cui la sync le vede): meta.labelLog = {id: {d, to, from}}, ultimi 400 giorni */
  const { today } = romeDates();
  const prevSnap = await metaRef.get(); const pm = (prevSnap.exists && prevSnap.data().meta) || {};
  const logMap = Object.assign({}, pm.labelLog || {});
  added.forEach((id) => { logMap[id] = { d: today, to: next[id], from: '' }; });
  changed.forEach((id) => { logMap[id] = { d: today, to: next[id], from: labels[id] }; });
  removed.forEach((id) => { logMap[id] = { d: today, to: '', from: labels[id] }; });
  const cut = new Date(Date.now() - 400 * 864e5).toISOString().slice(0, 10);
  Object.keys(logMap).forEach((id) => { if (!logMap[id] || (logMap[id].d || '') < cut) delete logMap[id]; });
  const upd = {};
  if (added.length || removed.length || changed.length) { upd['meta.labels'] = next; upd['meta.labelLog'] = logMap; }
  if (!pm.labelLogSince) upd['meta.labelLogSince'] = today;
  if (Object.keys(upd).length) await metaRef.update(upd);
  log.push('etichette: ' + n + ' VIP (+' + added.length + ' nuovi, −' + removed.length + ' tolti, ' + changed.length + ' cambiati)');
  return { labels: next, added, removed, changed, exVip, bdays, rows };
}

/* ── AUTOESCLUSI E CONTI CHIUSI (scheda VIP) ──
   VIP ed EX VIP: stato del conto e autoesclusione dall'elenco etichette. Watchlist: chi risulta chiuso, escluso o
   autoescluso resta in elenco anche dopo l'uscita dalla watchlist (stato riletto ogni giorno dalla scheda conto).
   Documento: operatorData/<uid>_vip_closed, righe in testo JSON (limite delle voci d'indice di Firestore).
   Stati di webanagrafica: 2 attivo, 3 chiuso, 6 sospeso, 9 esclusione. */
const ST_CLOSED = [3, 9];
async function syncClosed(s, uid, labels, labelRows, log) {
  const { today, yesterday } = romeDates(); const col = fs.collection('operatorData');
  const ref = col.doc(uid + '_vip_closed'); const pd = await ref.get(); const prev = {};
  if (pd.exists) JSON.parse(pd.data().rows || '[]').forEach((r) => { prev[r.id] = r; });
  const metaD = await col.doc(uid + '_vip_meta').get(); const vipCons = ((((metaD.exists && metaD.data().meta) || {}).cons || {}).rows) || {};
  const watchD = await col.doc(uid + '_vip_watch').get(); const wRows = (watchD.exists && watchD.data().rows) || [];
  const isSe = (c) => !!(c && (c.tr || (c.se && c.se.length)));
  const cand = {};
  labelRows.forEach((x) => { const id = String(x.id_conto || ''); if (!id) return;
    const ex = !labels[id]; if (ex && !String(x.v_etichette || '').split(',').map((v) => v.trim()).includes(String(EX_VIP_LABEL_ID))) return;
    cand[id] = { id, nick: String(x.nick || ''), src: ex ? 'EX VIP' : 'VIP', lab: ex ? '' : labels[id], st: +x.id_stato_conto || 0, tr: +x.is_autoescluso_trasversale || 0, se: (vipCons[id] && vipCons[id].se) || [] }; });
  /* scheda conto: EX VIP (autoesclusione per prodotto) e conti della watchlist da ricontrollare */
  const wIds = wRows.filter((r) => /^(CHIUSO|ESCLUSIONE)$/.test(r.stato || '') || isSe(r.cons)).map((r) => String(r.id)).concat(Object.keys(prev).filter((id) => prev[id].src === 'WATCH')).filter((id) => !cand[id]);
  const read = Array.from(new Set(Object.keys(cand).filter((id) => cand[id].src === 'EX VIP').concat(wIds)));
  const C = read.length ? await fetchConsents(s, read, log) : { rows: {}, acc: {}, err: 0 };
  read.forEach((id) => { const c = C.rows[id], a = C.acc[id];
    if (!c) { if (!cand[id] && prev[id]) cand[id] = { ...prev[id] }; return; } /* scheda non letta: resta il dato di ieri */
    if (cand[id]) { cand[id].se = c.se || []; cand[id].tr = c.tr || cand[id].tr; }
    else cand[id] = { id, nick: a.nick, src: 'WATCH', lab: '', st: a.st, tr: c.tr, se: c.se || [] }; });
  const rows = Object.values(cand).filter((r) => ST_CLOSED.includes(r.st) || isSe(r)); const ids = rows.map((r) => r.id);
  /* date dell'autoesclusione e movimenti (ultimo deposito, totali) */
  let dates = {}; let mv = {};
  const seIds = rows.filter(isSe).map((r) => r.id);
  if (seIds.length) { try { dates = (await fetchSelfExclDates(s, seIds, log)).rows; } catch (e) { log.push('conti chiusi, date: ' + e.message); } }
  if (ids.length) { try { mv = await vipMoves(s, ids, '2010-01-01', yesterday); } catch (e) { log.push('conti chiusi, movimenti: ' + e.message); mv = null; } }
  const kind = (r) => (ST_CLOSED.includes(r.st) ? String(r.st) : (r.tr ? 'tr' : 'se'));
  rows.forEach((r) => { const p = prev[r.id], d = dates[r.id] || (p && isSe(r) ? { da: p.da, a: p.a } : {});
    r.da = d.da || ''; r.a = d.a || '';
    if (mv) { const days = Object.entries(mv[r.id] || {}); r.dep = r2(days.reduce((t, [, v]) => t + v[0], 0)); r.wd = r2(days.reduce((t, [, v]) => t + v[1], 0)); r.last = days.filter(([, v]) => v[0] > 0).map(([k]) => k).sort().pop() || ''; }
    else if (p) { r.dep = p.dep; r.wd = p.wd; r.last = p.last; }
    /* primo giorno in cui la sync vede questo stato; vuoto per chi c'era già alla prima lettura */
    r.since = !pd.exists ? '' : (p && kind(p) === kind(r) ? p.since || '' : today); });
  await ref.set({ userId: uid, kind: 'vip-closed', asOf: today, first: pd.exists ? pd.data().first : today, n: rows.length, rows: JSON.stringify(rows, (k, v) => (typeof v === 'string' ? v.replace(/["”\\]/g, '') : v)), updatedAt: new Date().toISOString() });
  const n = (f) => rows.filter(f).length;
  log.push('autoesclusi e conti chiusi: ' + rows.length + ' (' + n((r) => r.st === 3) + ' chiusi, ' + n((r) => r.st === 9) + ' esclusi, ' + n(isSe) + ' autoesclusi)' + (C.err ? ', ' + C.err + ' schede non lette' : ''));
  return { n: rows.length };
}

/* ── WATCHLIST: conti NON etichettati VIP (né EX VIP), esclusa la rete PVR, che ieri hanno depositato almeno 300 €
   oppure hanno una media giornaliera di depositi nel mese (dal 1 a ieri) di almeno 150 € ── */
async function syncWatchlist(s, uid, labels, exVip, log) {
  const { yesterday } = romeDates();
  const month = yesterday.slice(0, 7), from = month + '-01', days = +yesterday.slice(8, 10);
  const skip = new Set(Object.keys(labels).concat(exVip || []));
  const agg = (rows) => { const o = {}; rows.forEach((x) => {
    const id = String(x.id_conto || ''); if (!id || skip.has(id)) return;
    const a = o[id] || (o[id] = { dep: 0, wd: 0, n: 0, nick: '', skin: '', padre: '', reg: '', stato: '' });
    const t = String(x.tipo);
    if (t === '27') { a.dep += eur(x.importo); a.n += +x.numero || 0; } else if (t === '28') a.wd += Math.abs(eur(x.importo));
    if (x.nick) a.nick = String(x.nick); if (x.skin) a.skin = String(x.skin); if (x.punto_padre) a.padre = String(x.punto_padre);
    if (x.data_creazione) a.reg = isoOf(String(x.data_creazione).slice(0, 8)); if (x.stato_conto) a.stato = String(x.stato_conto);
  }); return o; };
  const mtd = agg(await runStat(s, 'movimenti', { da_data: ymd(from), a_data: ymd(yesterday), aggregazione: AGG_MOV_CONTO }, 300000));
  const yd = agg(await runStat(s, 'movimenti', { da_data: ymd(yesterday), a_data: ymd(yesterday), aggregazione: AGG_MOV_CONTO }, 180000));
  /* esclusi i conti della rete PVR (skin marathonbet_pvr-skin) */
  const isPvr = (id) => /pvr/i.test((mtd[id] && mtd[id].skin) || (yd[id] && yd[id].skin) || '');
  const entry = (id) => (yd[id] && yd[id].dep >= WATCH.dep1) || (mtd[id] && mtd[id].dep / days >= WATCH.avg);
  /* conti tolti a mano dalla watchlist (scheda Watchlist del Tracker): non rientrano più */
  const col = fs.collection('operatorData');
  const exclDoc = await col.doc(uid + '_vip_watch_excl').get(); const excl = (exclDoc.exists && exclDoc.data().ids) || {};
  /* chi era già in lista resta finché il GGR medio al giorno (sport + casino, dal 1 a ieri) è almeno 50 €.
     Nei primi 6 giorni del mese il periodo è troppo corto: si usano gli ultimi 30 giorni. */
  const prevDoc = await col.doc(uid + '_vip_watch').get(); const prevRows = (prevDoc.exists && prevDoc.data().rows) || [];
  const prevIds = prevRows.map((r) => String(r.id)).filter((id) => !skip.has(id));
  let keepFrom = from, keepDays = days;
  if (days < 7) { const d30 = new Date(yesterday + 'T12:00:00Z'); d30.setUTCDate(d30.getUTCDate() - 29); keepFrom = d30.toISOString().slice(0, 10); keepDays = 30; }
  /* se la ricerca fallisce si interrompe qui: l'elenco di ieri resta com'è, nessuno esce per errore */
  const kg = prevIds.length ? (await vipGames(s, prevIds, keepFrom, yesterday)).rows : {};
  const ggrDay = (id) => (kg[id] ? ((kg[id].sGgr || 0) + (kg[id].cGgr || 0)) / keepDays : 0);
  const kept = prevIds.filter((id) => !entry(id) && ggrDay(id) >= WATCH.keepGgr);
  const prevById = {}; prevRows.forEach((r) => { prevById[String(r.id)] = r; });
  kept.forEach((id) => { if (!mtd[id]) { const p = prevById[id] || {}; mtd[id] = { dep: 0, wd: 0, n: 0, nick: p.nick || '', skin: p.skin || '', padre: p.padre || '', reg: p.reg || '', stato: p.stato || '' }; } });
  const dropped = prevIds.filter((id) => !entry(id) && ggrDay(id) < WATCH.keepGgr).length;
  const ids = Array.from(new Set(Object.keys(mtd).filter((id) => entry(id)).concat(kept))).filter((id) => !isPvr(id) && !excl[id] && !skip.has(id));
  /* giocate del mese e consensi/autoesclusioni solo per i conti in watchlist */
  let games = { rows: {} }; let cons = { rows: {} };
  if (ids.length) {
    try { games = await vipGames(s, ids, from, yesterday); } catch (e) { log.push('watchlist giocate: ' + e.message); }
    if (ids.length <= 1000) { try { cons = await fetchConsents(s, ids, log); } catch (e) { log.push('watchlist consensi: ' + e.message); } }
  }
  /* GGR negli ultimi 7, 30 e 90 giorni (filtro GGR della Watchlist) */
  const gw = {};
  for (const n of [7, 30, 90]) {
    if (!ids.length) break;
    const f = new Date(yesterday + 'T12:00:00Z'); f.setUTCDate(f.getUTCDate() - (n - 1));
    try { const G = await vipGames(s, ids, f.toISOString().slice(0, 10), yesterday); Object.entries(G.rows).forEach(([id, g]) => { (gw[id] || (gw[id] = {}))['g' + n] = r2((g.sGgr || 0) + (g.cGgr || 0)); }); }
    catch (e) { log.push('watchlist GGR ' + n + ' giorni: ' + e.message); }
  }
  /* da quando è in watchlist: si conserva dal documento precedente */
  const ref = fs.collection('operatorData').doc(uid + '_vip_watch');
  const prev = await ref.get(); const since = {};
  ((prev.exists && prev.data().rows) || []).forEach((r) => { if (r.since) since[r.id] = r.since; });
  const rows = ids.map((id) => {
    const m = mtd[id], d = yd[id] || { dep: 0, wd: 0 }, g = games.rows[id] || {};
    const why = []; if (d.dep >= WATCH.dep1) why.push('ieri'); if (m.dep / days >= WATCH.avg) why.push('media'); if (!why.length) why.push('resta');
    const r = { id, nick: m.nick, skin: m.skin, padre: m.padre, reg: m.reg, stato: m.stato, why,
      dep1: r2(d.dep), wd1: r2(d.wd), depM: r2(m.dep), wdM: r2(m.wd), nDepM: m.n, avg: r2(m.dep / days),
      sGgr: g.sGgr || 0, cGgr: g.cGgr || 0, sBon: g.sBon || 0, cBon: g.cBon || 0, since: since[id] || yesterday,
      g7: (gw[id] && gw[id].g7) || 0, g30: (gw[id] && gw[id].g30) || 0, g90: (gw[id] && gw[id].g90) || 0 };
    if (cons.rows[id]) r.cons = cons.rows[id];
    return r;
  }).sort((a, b) => b.depM - a.depM);
  await ref.set({ userId: uid, kind: 'vip-watch', asOf: yesterday, month, days, rules: WATCH, scanned: Object.keys(mtd).length, rows });
  log.push('watchlist: ' + rows.length + ' conti (' + kept.length + ' restano con GGR medio ≥ ' + WATCH.keepGgr + ' €/g, ' + dropped + ' usciti sotto ' + WATCH.keepGgr + ' €/g, ' + Object.keys(excl).length + ' tolti a mano)');

  /* stessi dati dei VIP: mesi (ultimi 12 + mese in corso), lifetime, depositi giornalieri, date, limiti, consensi.
     Documenti separati (_vipw_…) letti dalla scheda Watchlist del Tracker. */
  if (ids.length) {
    const wl = {}; rows.forEach((r) => { wl[r.id] = r.why.length > 1 ? `Ieri ≥ ${WATCH.dep1} € + media ≥ ${WATCH.avg} €` : (r.why[0] === 'ieri' ? `Ieri ≥ ${WATCH.dep1} €` : (r.why[0] === 'media' ? `Media ≥ ${WATCH.avg} €/giorno` : `In lista (GGR medio ≥ ${WATCH.keepGgr} €/giorno)`)); });
    const oldW = await col.doc(uid + '_vipw_meta').get(); const oldMeta = (oldW.exists && oldW.data().meta) || {};
    const F = await computeFigures(s, ids, wl, oldMeta, log, 'watchlist');
    let start = F.cur; for (let i = 0; i < 12; i++) start = prevPeriod(start);
    const periods = []; for (let p = start; p <= F.cur; p = nextPeriod(p)) periods.push(p);
    for (const p of periods) { const r = await F.snapOf(p); await col.doc(uid + '_vipw_' + p).set({ userId: uid, kind: 'vipw', period: p, snapshot: r.snap }); }
    await col.doc(uid + '_vipw_index').set({ userId: uid, kind: 'vipw-index', periods, updatedAt: new Date().toISOString() });
    let lim = { rows: {} }; try { lim = await fetchLimits(s, ids); } catch (e) { log.push('watchlist limiti: ' + e.message); }
    const sinceMap = {}; rows.forEach((r) => { sinceMap[r.id] = r.since; });
    let seW = { rows: {} };
    try { const seIds = ids.filter((id) => cons.rows[id] && (cons.rows[id].tr || (cons.rows[id].se && cons.rows[id].se.length) || cons.rows[id].ae)); if (seIds.length) seW = await fetchSelfExclDates(s, seIds, log); } catch (e) { log.push('watchlist date autoesclusione: ' + e.message); }
    await col.doc(uid + '_vipw_meta').set({ userId: uid, kind: 'vipw-meta', meta: {
      asOf: yesterday, labels: wl, lt: F.lt, dep: { asOf: yesterday, since: F.since || MOV_HISTORY_FROM, rows: F.dep }, info: F.info,
      lim: { asOf: yesterday, rows: lim.rows }, cons: { asOf: yesterday, rows: cons.rows }, watch: { rules: WATCH, days, since: sinceMap }, seDates: seW } });
    log.push('watchlist: dati completi per ' + ids.length + ' conti (' + periods.length + ' mesi)');
  }
  return { asOf: yesterday, n: rows.length };
}

/* ── DATE DI INIZIO E FINE AUTOESCLUSIONE ──
   I campi "data inizio/fine autoesclusione" del conto sono vuoti per le autoesclusioni trasversali: le date sono nel
   dettaglio delle autoesclusioni della scheda conto. La funzione cerca, nel codice JavaScript della scheda conto,
   gli endpoint di sola lettura sulle autoesclusioni e li interroga per i conti autoesclusi; dalle risposte prende le
   date (campi con "inizio/da" e "fine/scadenza/a"). Se webanagrafica non le espone, lo segnala nello stato. */
function seDate(v) {
  const t = String(v == null ? '' : v).trim(); let m;
  if ((m = t.match(/^(\d{4})[-\/]?(\d{2})[-\/]?(\d{2})/))) return m[1] + '-' + m[2] + '-' + m[3];
  if ((m = t.match(/^(\d{2})\/(\d{2})\/(\d{4})/))) return m[3] + '-' + m[2] + '-' + m[1];
  return null;
}
function seDatesFrom(obj) {
  const out = []; const walk = (o) => {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (!o || typeof o !== 'object') return;
    let da = null, a = null, act = null, tipo = '';
    Object.keys(o).forEach((k) => {
      const v = o[k]; if (v && typeof v === 'object') { walk(v); return; }
      const kl = k.toLowerCase(); const d = seDate(v);
      if (d && /(fine|scad|end|a_data|data_a\b|dataa\b|fino)/.test(kl)) a = d;
      else if (d && /(inizio|start|da_data|data_da|attivaz|inserim)/.test(kl)) da = da || d;
      if (/attiv|valid|is_active/.test(kl)) act = String(v);
      if (/tipo|descr|prodott/.test(kl) && typeof v === 'string' && v.length < 60) tipo = tipo || v;
    });
    if (da || a) out.push({ da, a, act, tipo });
  }; walk(obj); return out;
}
async function discoverSelfExclApi(s) {
  const html = await s.getText('conti.jsp');
  const srcs = Array.from(html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)).map((m) => m[1]).filter((u) => !/jquery|dx\.|devextreme|cldr|globalize|heic|libheif|photoviewer|json2|base64|hashtable/i.test(u));
  let code = html;
  for (const u of srcs.slice(0, 25)) { try { code += '\n' + await s.getText(u.replace(/^\.?\//, '').replace(/^\/webanagrafica\//, '')); } catch (e) { /* ignore */ } }
  return Array.from(new Set((code.match(/api\/[a-z]+\/[A-Za-z0-9_]+/g) || []).filter((a) => SELF_EXCL_READ.test(a))));
}
async function fetchSelfExclDates(s, ids, log) {
  const apis = await discoverSelfExclApi(s);
  const rows = {}; let hit = 0;
  if (apis.length) {
    await pool(ids, 3, async (id) => {
      const found = [];
      for (const a of apis) { try { found.push(...seDatesFrom(await s.api(a, { id_conto: +id }))); } catch (e) { /* endpoint non adatto */ } }
      if (!found.length) return;
      /* l'autoesclusione in corso: quella attiva o con la fine più lontana */
      found.sort((x, y) => String(y.a || '9999').localeCompare(String(x.a || '9999')));
      const cur = found.find((f) => f.act === '1' || f.act === 'true') || found[0];
      rows[id] = { da: cur.da || null, a: cur.a || null, tipo: cur.tipo || '' }; hit++;
    });
  }
  log.push('date autoesclusione: ' + hit + ' su ' + ids.length + ' autoesclusi' + (apis.length ? '' : ' (nessun endpoint di dettaglio trovato in webanagrafica)'));
  return { asOf: new Date().toISOString().slice(0, 10), apis, rows };
}

/* ── REPORT KPI (scheda 📈 KPI): vedi kpi.js ── */
const KPI = require('./kpi').makeKpi({ fs, runStat, ymd, eur, r2, AFF_SKINS, AGG_PADRE_CATEGORIA, AFF_NETWORKS, romeDates });

/* ── UTENTI DIRETTI (scheda 🎯): vedi direct.js ── */
const DIRECT = require('./direct').makeDirect({ fs, runStat, runConti, ymd, romeDates, monthBounds, nextPeriod, prevPeriod });

async function runSync(trigger) {
  const uid = ADMIN_UID.value();
  const statusRef = fs.collection('operatorData').doc(uid + '_wa_status');
  const log = []; const t0 = Date.now(); let s = null;
  const parts = {}; const errors = [];
  let ids = [], selfEx = null;
  try {
    const metaRef = fs.collection('operatorData').doc(uid + '_vip_meta');
    const snap = await metaRef.get();
    const meta = (snap.exists && snap.data().meta) || {};
    let labels = meta.labels || {}; let exVip = []; let labBd = {}; let labRows = null;
    ids = Object.keys(labels);
    if (!ids.length) throw new Error('Nessun VIP in vipMeta.labels');
    s = await login(log);

    /* 0. elenco VIP dalle etichette di webanagrafica (prima di tutto, così i nuovi VIP hanno subito i dati) */
    try {
      const lab = await syncLabels(s, metaRef, labels, log);
      labels = lab.labels; ids = Object.keys(labels); meta.labels = labels; exVip = lab.exVip || []; labBd = lab.bdays || {}; labRows = lab.rows;
      parts.etichette = { ok: true, added: lab.added, removed: lab.removed, changed: lab.changed };
    } catch (e) { parts.etichette = { ok: false, error: String(e.message || e) }; errors.push('etichette: ' + parts.etichette.error); }

    /* 1. limiti, consensi, autoesclusioni */
    try {
      const lim = await fetchLimits(s, ids); log.push('limiti: ' + Object.keys(lim.rows).length + ' (errori ' + lim.err + ')');
      const cons = await fetchConsents(s, ids, log); log.push('consensi: ' + Object.keys(cons.rows).length + ' (errori ' + cons.err + ')');
      /* compleanni (giorno e mese): dalla scheda conto, altrimenti dall'elenco etichette */
      Object.keys(cons.rows).forEach((id) => { if (!cons.rows[id].bd && labBd[id]) cons.rows[id].bd = labBd[id]; });
      log.push('compleanni: ' + Object.values(cons.rows).filter((r) => r.bd).length + ' su ' + Object.keys(cons.rows).length + ' VIP');
      /* si salva solo se almeno il 90% dei VIP è stato letto */
      if (Object.keys(lim.rows).length < ids.length * 0.9 || Object.keys(cons.rows).length < ids.length * 0.9) throw new Error('limiti/consensi incompleti, non salvati');
      const asOf = new Date().toISOString().slice(0, 10);
      await metaRef.update({ 'meta.lim': { asOf, rows: lim.rows }, 'meta.cons': { asOf, rows: cons.rows } });
      selfEx = Object.values(cons.rows).filter((r) => r.tr || (r.se && r.se.length)).length;
      parts.anagrafica = { ok: true };
      /* date di inizio e fine delle autoesclusioni (solo conti autoesclusi) */
      try {
        const seIds = Object.keys(cons.rows).filter((id) => cons.rows[id].tr || (cons.rows[id].se && cons.rows[id].se.length) || cons.rows[id].ae);
        if (seIds.length) await metaRef.update({ 'meta.seDates': await fetchSelfExclDates(s, seIds, log) });
      } catch (e) { log.push('date autoesclusione: ' + e.message); }
    } catch (e) { parts.anagrafica = { ok: false, error: String(e.message || e) }; errors.push('limiti/consensi: ' + parts.anagrafica.error); }

    /* 1b. Autoesclusi e conti chiusi (serve l'elenco etichette) */
    if (labRows) {
      try { parts.closed = { ok: true, ...(await syncClosed(s, uid, labels, labRows, log)) }; }
      catch (e) { logger.error('closed accounts', e); parts.closed = { ok: false, error: String(e.message || e) }; errors.push('autoesclusi e conti chiusi: ' + parts.closed.error); }
    }

    /* 2. VIP: mese, lifetime, movimenti giornalieri */
    try { parts.vip = { ok: true, ...(await syncVipFigures(s, uid, ids, labels, meta, log)) }; }
    catch (e) { logger.error('vip figures', e); parts.vip = { ok: false, error: String(e.message || e) }; errors.push('VIP: ' + parts.vip.error); }

    /* 2b. Gioco responsabile: giocate giornaliere dei VIP (spesa netta, giocate, depositi) */
    try { parts.rg = { ok: true, ...(await syncRgDaily(s, uid, ids, log)) }; }
    catch (e) { logger.error('rg daily', e); parts.rg = { ok: false, error: String(e.message || e) }; errors.push('gioco responsabile: ' + parts.rg.error); }

    /* 4. Watchlist (conti non VIP con depositi rilevanti) */
    try { parts.watch = { ok: true, ...(await syncWatchlist(s, uid, labels, exVip, log)) }; }
    catch (e) { logger.error('watchlist', e); parts.watch = { ok: false, error: String(e.message || e) }; errors.push('watchlist: ' + parts.watch.error); }

    /* 5. Affiliati: stessi giorni dei mesi passati (per il confronto del mese in corso) */
    try { parts.affsd = { ok: true, ...(await syncAffSameDays(s, uid, log)) }; }
    catch (e) { logger.error('aff same days', e); parts.affsd = { ok: false, error: String(e.message || e) }; errors.push('affiliati stessi giorni: ' + parts.affsd.error); }

    /* 3. Affiliati */
    try { parts.aff = { ok: true, ...(await syncAffiliates(s, uid, log)) }; }
    catch (e) { logger.error('affiliates', e); parts.aff = { ok: false, error: String(e.message || e) }; errors.push('affiliati: ' + parts.aff.error); }

    /* 7. Affiliati: risultati di ieri (scheda Categorie) */
    try { parts.affieri = { ok: true, ...(await syncAffYesterday(s, uid, log)) }; }
    catch (e) { logger.error('aff yesterday', e); parts.affieri = { ok: false, error: String(e.message || e) }; errors.push('affiliati ieri: ' + parts.affieri.error); }

    /* 6. Copia condivisa per la dashboard del collega (shared/): solo affiliati aggregati */
    try { parts.shared = { ok: true, ...(await syncShared(uid, log)) }; }
    catch (e) { logger.error('shared copy', e); parts.shared = { ok: false, error: String(e.message || e) }; errors.push('copia condivisa: ' + parts.shared.error); }

    /* 9. Utenti diretti: coorti per mese di primo deposito (prima dei KPI, che usano il tempo che resta) */
    try { parts.direct = { ok: true, ...(await DIRECT.syncDirect(s, uid, log)) }; }
    catch (e) { logger.error('direct', e); parts.direct = { ok: false, error: String(e.message || e) }; errors.push('utenti diretti: ' + parts.direct.error); }

    /* 8. Report KPI: ieri, più qualche giorno mancante dello storico finché c'è tempo (si ferma prima del limite dei 30 minuti) */
    try { parts.kpi = { ok: true, ...(await KPI.syncKpi(s, uid, labels, log, { max: 6, budgetMs: Math.max(0, 1500000 - (Date.now() - t0)) })) }; }
    catch (e) { logger.error('kpi', e); parts.kpi = { ok: false, error: String(e.message || e) }; errors.push('KPI: ' + parts.kpi.error); }

    const ok = !errors.length;
    const res = { userId: uid, kind: 'wa-status', ok, trigger, at: new Date().toISOString(), ms: Date.now() - t0, vip: ids.length, selfEx, parts, log };
    if (!ok) res.error = errors.join(' · ');
    await statusRef.set(res, { merge: false });
    return { ok, vip: ids.length, selfEx, parts, error: res.error, log };
  } catch (e) {
    logger.error('webanagrafica sync', e);
    await statusRef.set({ userId: uid, kind: 'wa-status', ok: false, trigger, at: new Date().toISOString(), error: String(e.message || e), parts, log }, { merge: false });
    return { ok: false, error: String(e.message || e), log };
  } finally {
    if (s) { try { await s.api('api/operatori/logout', {}); } catch (e) { /* ignore */ } }
  }
}

/* ogni giorno alle 5:00 (ora italiana): anagrafica VIP, cifre VIP del mese e lifetime, affiliati */
exports.waDailySync = onSchedule({ ...OPTS, timeoutSeconds: 1800, memory: '1GiB', schedule: '0 5 * * *', timeZone: 'Europe/Rome' }, async () => { await runSync('schedule'); });

/* pulsante "Aggiorna ora" nel Tracker: solo l'amministratore */
exports.waSyncNow = onCall({ ...OPTS, timeoutSeconds: 1800, memory: '1GiB' }, async (req) => {
  if (!req.auth || req.auth.uid !== ADMIN_UID.value()) throw new HttpsError('permission-denied', 'Solo l\'amministratore');
  return runSync('manual');
});

/* prova del solo login (nessun dato letto) */
exports.waTestLogin = onCall(OPTS, async (req) => {
  if (!req.auth || req.auth.uid !== ADMIN_UID.value()) throw new HttpsError('permission-denied', 'Solo l\'amministratore');
  const log = []; let s = null; let ip = null;
  try { ip = await egressIp(); } catch (e) { ip = null; }
  log.push('IP di uscita: ' + (ip || 'non rilevato') + (ip ? (ip === EGRESS_IP ? ' (statico, corretto)' : ' (atteso ' + EGRESS_IP + ')') : ''));
  try { s = await login(log); return { ok: true, ip, ipOk: ip === EGRESS_IP, log }; }
  catch (e) { return { ok: false, error: String(e.message || e), ip, ipOk: ip === EGRESS_IP, log }; }
  finally { if (s) { try { await s.api('api/operatori/logout', {}); } catch (e) { /* ignore */ } } }
});

/* Utenti diretti: aggiornamento della sola scheda, senza rifare tutta la sincronizzazione. Solo l'amministratore. */
exports.waDirectSync = onCall({ ...OPTS, timeoutSeconds: 900 }, async (req) => {
  if (!req.auth || req.auth.uid !== ADMIN_UID.value()) throw new HttpsError('permission-denied', 'Solo l\'amministratore');
  const log = []; let s = null;
  try { s = await login(log); return { ok: true, ...(await DIRECT.syncDirect(s, ADMIN_UID.value(), log, { budgetMs: 450000, funnelMs: 330000 })), log }; }
  catch (e) { logger.error('direct', e); return { ok: false, error: String(e.message || e), log }; }
  finally { if (s) { try { await s.api('api/operatori/logout', {}); } catch (e) { /* ignore */ } } }
});

/* Autoesclusi e conti chiusi: aggiornamento del solo elenco. Solo l'amministratore. */
exports.waClosedSync = onCall({ ...OPTS, timeoutSeconds: 540 }, async (req) => {
  if (!req.auth || req.auth.uid !== ADMIN_UID.value()) throw new HttpsError('permission-denied', 'Solo l\'amministratore');
  const uid = ADMIN_UID.value(); const log = []; let s = null;
  try {
    const meta = await fs.collection('operatorData').doc(uid + '_vip_meta').get();
    const labels = (meta.exists && meta.data().meta && meta.data().meta.labels) || {};
    s = await login(log);
    return { ok: true, ...(await syncClosed(s, uid, labels, await fetchLabelRows(s), log)), log };
  } catch (e) { logger.error('closed accounts', e); return { ok: false, error: String(e.message || e), log }; }
  finally { if (s) { try { await s.api('api/operatori/logout', {}); } catch (e) { /* ignore */ } } }
});

/* Report KPI: recupero dello storico (giorni mancanti, dal più recente), lanciato dalla scheda KPI. Solo l'amministratore. */
exports.waKpiBackfill = onCall({ ...OPTS, timeoutSeconds: 1800, memory: '1GiB' }, async (req) => {
  if (!req.auth || req.auth.uid !== ADMIN_UID.value()) throw new HttpsError('permission-denied', 'Solo l\'amministratore');
  const uid = ADMIN_UID.value(); const log = []; let s = null;
  try {
    const meta = await fs.collection('operatorData').doc(uid + '_vip_meta').get();
    const labels = (meta.exists && meta.data().meta && meta.data().meta.labels) || {};
    s = await login(log);
    const r = await KPI.syncKpi(s, uid, labels, log, { max: 60, budgetMs: 1500000 });
    return { ok: true, ...r, log };
  } catch (e) { logger.error('kpi backfill', e); return { ok: false, error: String(e.message || e), log }; }
  finally { if (s) { try { await s.api('api/operatori/logout', {}); } catch (e) { /* ignore */ } } }
});

/* ── AFFILIATI · CONFRONTO TRA PERIODI LIBERI (dal–al) ──
   Il Tracker chiede uno o più intervalli; per ognuno si scarica la statistica giochi per padre e categoria
   sulle tre skin (come la sync). Cache: operatorData/<ADMIN_UID>_affrng_<from>_<to> {rows:[{a,p,c,n,g,r,gg,k,b}]}.
   Un intervallo che arriva fino a ieri si riscarica se la cache è di un giorno precedente. */
/* righe affiliati (padre + categoria, tre skin) di un intervallo dal–al */
async function fetchAffRange(s, from, to) {
  const rows = [];
  for (const sk of AFF_SKINS) {
    const res = await runStat(s, 'giochi', { da_data: ymd(from), a_data: ymd(to), aggregazione: AGG_PADRE_CATEGORIA, id_conto_pv: sk.id });
    res.filter((x) => x.cod_punto).forEach((x) => { const a = affRow(x, sk); rows.push({ a: a.aff, p: a.padre, c: a.cat, n: a.network, g: r2(a.giocato), r: r2(a.rake), gg: a.ggr, k: a.conti, b: r2(a.bonus) }); });
  }
  return rows;
}
/* sync delle 5:00: risultati di ieri già pronti per la scheda Categorie (si apre su "Ieri") */
async function syncAffYesterday(s, uid, log) {
  const { today, yesterday } = romeDates();
  const rows = await fetchAffRange(s, yesterday, yesterday);
  if (!rows.length) throw new Error('nessuna riga per ' + yesterday);
  await fs.collection('operatorData').doc(uid + '_affrng_' + yesterday + '_' + yesterday).set({ userId: uid, kind: 'aff-range', from: yesterday, to: yesterday, asOf: today, rows });
  log.push('affiliati ieri: ' + rows.length + ' righe');
  return { day: yesterday, rows: rows.length };
}

async function affRangeAllowed(uid) {
  if (uid === ADMIN_UID.value()) return true;
  const d = await fs.collection('userPermissions').doc(uid).get();
  if (!d.exists) return false; const p = d.data();
  return p.ownerUid === ADMIN_UID.value() && (!Array.isArray(p.allowedTabs) || !p.allowedTabs.length || p.allowedTabs.includes('affiliati'));
}
exports.waAffRange = onCall({ ...OPTS, timeoutSeconds: 900, memory: '512MiB' }, async (req) => {
  if (!req.auth || !(await affRangeAllowed(req.auth.uid))) throw new HttpsError('permission-denied', 'Accesso non consentito');
  const { today, yesterday } = romeDates();
  const re = /^\d{4}-\d{2}-\d{2}$/;
  const list = ((req.data && req.data.ranges) || []).slice(0, 8).map((x) => ({ from: String(x.from || ''), to: String(x.to || '') }))
    .filter((x) => re.test(x.from) && re.test(x.to) && x.from >= '2020-01-01')
    .map((x) => { let { from, to } = x; if (from > to) [from, to] = [to, from]; if (to > yesterday) to = yesterday; return { from, to }; })
    .filter((x) => x.from <= x.to);
  if (!list.length) throw new HttpsError('invalid-argument', 'Nessun periodo valido (le date devono essere fino a ieri)');
  const uid = ADMIN_UID.value(); const col = fs.collection('operatorData');
  const out = {}; const todo = []; const log = [];
  for (const r of list) {
    const key = r.from + '_' + r.to; if (out[key] || todo.find((t) => t.key === key)) continue;
    const d = await col.doc(uid + '_affrng_' + key).get();
    if (d.exists && !(r.to >= yesterday && (d.data().asOf || '') < today)) { out[key] = { from: r.from, to: r.to, rows: d.data().rows || [], cached: true }; continue; }
    todo.push({ ...r, key });
  }
  let s = null;
  try {
    if (todo.length) s = await login(log);
    for (const r of todo) {
      const rows = await fetchAffRange(s, r.from, r.to);
      await col.doc(uid + '_affrng_' + r.key).set({ userId: uid, kind: 'aff-range', from: r.from, to: r.to, asOf: today, rows });
      out[r.key] = { from: r.from, to: r.to, rows, cached: false };
    }
    return { ok: true, yesterday, ranges: out };
  } catch (e) {
    logger.error('aff range', e);
    return { ok: false, error: String(e.message || e), yesterday, ranges: out };
  } finally {
    if (s) { try { await s.api('api/operatori/logout', {}); } catch (e) { /* ignore */ } }
  }
});

/* diagnostica temporanea: dove compare BONUS_PTLF (pagine e api di webanagrafica) */
exports.waProbe = onCall({ ...OPTS, timeoutSeconds: 540 }, async (req) => {
  if (!req.auth || req.auth.uid !== ADMIN_UID.value()) throw new HttpsError('permission-denied', 'Solo l\'amministratore');
  const log = []; let s = null; const out = { ok: true };
  const d = req.data || {};
  try {
    s = await login(log);
    if (d.grep) { /* contesto nel codice di una pagina (solo lettura dell'HTML e degli script) */
      const html = await s.getText(d.page || 'conti.jsp');
      const srcs = Array.from(html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)).map((m) => m[1]).filter((u) => !/jquery|dx\.|devextreme|cldr|globalize|heic|libheif|photoviewer|json2|base64|hashtable/i.test(u));
      let code = html; for (const u of srcs.slice(0, 25)) { try { code += '\n' + await s.getText(u.replace(/^\.?\//, '').replace(/^\/webanagrafica\//, '')); } catch (e) { /* ignore */ } }
      if (d.keysOnly) { /* solo i nomi dei parametri (identificatori seguiti da ':') e i campi letti dal form vicino alla chiamata */
        out.keys = []; let i = -1;
        while ((i = code.indexOf(d.grep, i + 1)) >= 0 && out.keys.length < 4) {
          const w = code.slice(Math.max(0, i - 3000), i + 600);
          out.keys.push({ params: Array.from(new Set((w.match(/[A-Za-z_][A-Za-z0-9_]*\s*:/g) || []).map((x) => x.replace(/\s*:$/, '')))),
            fields: Array.from(new Set((w.match(/#[A-Za-z_][A-Za-z0-9_\-]*/g) || []))) });
        }
        return out;
      }
      out.ctx = []; let i = -1; while ((i = code.indexOf(d.grep, i + 1)) >= 0 && out.ctx.length < 4) out.ctx.push(code.slice(Math.max(0, i - 2500), i + 1200));
      return out;
    }
    if (Array.isArray(d.seq)) { /* più chiamate nella stessa sessione, con attesa e ripetizione del load */
      out.steps = [];
      for (const st of d.seq) {
        let r = null, err = null; const t0 = Date.now();
        for (let k = 0; k < (st.repeat || 1); k++) {
          if (st.wait) await sleep(st.wait);
          try { r = await s.api(st.api, st.params || {}, st.ref || 'promozionirend.jsp'); err = null; } catch (e) { err = String(e.message || e); }
          if (Array.isArray(r) && r.length) break;
        }
        const txt = JSON.stringify(r); out.steps.push({ api: st.api, err, ms: Date.now() - t0, type: Array.isArray(r) ? 'array' : typeof r, len: txt ? txt.length : 0,
          first: Array.isArray(r) ? (Array.isArray(r[0]) ? r[0].slice(0, 2) : r.slice(0, 2)) : (txt || '').slice(0, 1500), raw: (txt || '').slice(0, 1500) });
      }
      return out;
    }
    if (d.api) { /* chiamata diretta a un endpoint */
      const r = await s.api(d.api, d.params || {}, d.ref || 'conti.jsp');
      const txt = JSON.stringify(r); out.len = txt.length; out.sample = txt.slice(0, Math.min(+d.max || 6000, 60000));
      const i = txt.toUpperCase().indexOf('PTLF'); out.ptlfAt = i; if (i >= 0) out.ptlfCtx = txt.slice(Math.max(0, i - 1500), i + 1500);
      return out;
    }
    const pages = d.pages || ['conti.jsp', 'index.jsp', 'movimenticonto.jsp', 'bonus.jsp', 'statisticamovimenti.jsp'];
    out.pages = {};
    for (const pg of pages) {
      try {
        const html = await s.getText(pg);
        const srcs = Array.from(html.matchAll(/<script[^>]+src=["']([^"']+)["']/g)).map((m) => m[1]).filter((u) => !/jquery|dx\.|devextreme|cldr|globalize|heic|libheif|photoviewer|json2|base64|hashtable/i.test(u));
        let code = html; for (const u of srcs.slice(0, 25)) { try { code += '\n' + await s.getText(u.replace(/^\.?\//, '').replace(/^\/webanagrafica\//, '')); } catch (e) { /* ignore */ } }
        out.pages[pg] = { len: html.length, apis: Array.from(new Set(code.match(/api\/[a-z]+\/[A-Za-z0-9_]+/g) || [])), jsp: Array.from(new Set(code.match(/[a-z_]+\.jsp/g) || [])).slice(0, 80), ptlf: code.toUpperCase().includes('PTLF') };
      } catch (e) { out.pages[pg] = { error: String(e.message || e) }; }
    }
    return out;
  } catch (e) { return { ok: false, error: String(e.message || e), log, ...out }; }
  finally { if (s) { try { await s.api('api/operatori/logout', {}); } catch (e) { /* ignore */ } } }
});

/* solo per le prove locali (node), mai in produzione */
if (process.env.WA_LOCAL_TEST === '1') module.exports._test = { buildVipMtd, vipGames, syncVipFigures, syncAffiliates, runStat, syncClosed, syncLabels, fetchLabelRows };
