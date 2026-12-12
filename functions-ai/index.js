/* ════════════════════════════════════════════════════════════════════
   Claude per il Performance Tracker (analisi AI di VIP, Affiliati,
   Operatori e P&L, chat del P&L).

   La chiave API Anthropic sta SOLO in Secret Manager (ANTHROPIC_API_KEY):
   non passa mai dal browser, non è nel repository né su Firestore.

   Chi può chiamarla: l'amministratore (ADMIN_UID) e gli utenti del Tracker
   creati da lui (userPermissions/<uid>.ownerUid === ADMIN_UID).
   Limite: AI_DAILY_LIMIT richieste al giorno per utente (aiUsage/<uid>_<data>).
   ════════════════════════════════════════════════════════════════════ */
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret, defineString, defineInt } = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const admin = require('firebase-admin');

admin.initializeApp();
const fs = admin.firestore();

const ANTHROPIC_API_KEY = defineSecret('ANTHROPIC_API_KEY');
const ADMIN_UID = defineString('ADMIN_UID', { default: 'KOxarDHfU2QCRLFWu8C4CAmHTiA3' });
const AI_DAILY_LIMIT = defineInt('AI_DAILY_LIMIT', { default: 200 });

const MAX_TOKENS = 4000;
const MAX_MESSAGES = 60;
const MAX_CHARS = 800000; /* testo totale inviato (prompt + dati del P&L) */

async function allowed(uid) {
  if (uid === ADMIN_UID.value()) return true;
  const d = await fs.collection('userPermissions').doc(uid).get();
  return d.exists && d.data().ownerUid === ADMIN_UID.value();
}

/* conteggio giornaliero per utente (ora italiana) */
async function countUse(uid) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
  const ref = fs.collection('aiUsage').doc(uid + '_' + day);
  const n = await fs.runTransaction(async (t) => {
    const s = await t.get(ref);
    const c = (s.exists ? s.data().n : 0) + 1;
    t.set(ref, { uid, day, n: c, at: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
    return c;
  });
  if (n > AI_DAILY_LIMIT.value()) throw new HttpsError('resource-exhausted', 'Limite giornaliero di richieste a Claude raggiunto');
}

function bad(msg) { throw new HttpsError('invalid-argument', msg); }

/* accetta solo i campi che il Tracker usa, con limiti */
function cleanBody(d) {
  if (!d || typeof d !== 'object') bad('Richiesta vuota');
  const model = String(d.model || '');
  if (!/^claude-[a-z0-9.-]{1,60}$/.test(model)) bad('Modello non valido');
  const max_tokens = Math.min(Math.max(parseInt(d.max_tokens, 10) || 1024, 1), MAX_TOKENS);
  if (!Array.isArray(d.messages) || !d.messages.length || d.messages.length > MAX_MESSAGES) bad('Messaggi non validi');
  let chars = 0;
  const messages = d.messages.map((m) => {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') bad('Messaggio non valido');
    chars += m.content.length;
    return { role: m.role, content: m.content };
  });
  const body = { model, max_tokens, messages };
  if (typeof d.system === 'string') { chars += d.system.length; body.system = d.system; }
  else if (Array.isArray(d.system)) {
    body.system = d.system.slice(0, 4).map((b) => {
      if (!b || b.type !== 'text' || typeof b.text !== 'string') bad('System non valido');
      chars += b.text.length;
      const o = { type: 'text', text: b.text };
      if (b.cache_control && b.cache_control.type === 'ephemeral') o.cache_control = { type: 'ephemeral' };
      return o;
    });
  }
  if (d.thinking && typeof d.thinking === 'object' && typeof d.thinking.type === 'string') body.thinking = { type: d.thinking.type };
  if (chars > MAX_CHARS) bad('Testo troppo lungo');
  return body;
}

exports.claudeAsk = onCall({ region: 'europe-west8', secrets: [ANTHROPIC_API_KEY], timeoutSeconds: 300, memory: '256MiB', maxInstances: 5 }, async (req) => {
  if (!req.auth || !(await allowed(req.auth.uid))) throw new HttpsError('permission-denied', 'Accesso non consentito');
  const body = cleanBody(req.data);
  await countUse(req.auth.uid);
  let resp, j;
  try {
    resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY.value(), 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
    });
    j = await resp.json();
  } catch (e) {
    logger.error('anthropic fetch', e);
    throw new HttpsError('unavailable', 'API Claude non raggiungibile');
  }
  if (!resp.ok) {
    const msg = (j && j.error && j.error.message) || ('HTTP ' + resp.status);
    logger.warn('anthropic error', resp.status, msg);
    throw new HttpsError('internal', 'Errore dall\'API Claude: ' + msg);
  }
  return { content: (j.content || []).filter((c) => c.type === 'text').map((c) => ({ type: 'text', text: c.text })), stop_reason: j.stop_reason || null };
});

/* ════════════════════════════════════════════════════════════════════
   Cronologia accessi al Tracker (collezione accessLog, scritta solo da qui:
   gli utenti non possono crearla, modificarla o leggerla dal browser).
   op 'start'  → nuova sessione (login o sessione ripresa), restituisce sid
   op 'tab'    → scheda aperta nella sessione
   op 'ping'   → ultima attività
   op 'end'    → uscita (logout o inattività)
   op 'list'   → solo l'amministratore: sessioni degli ultimi N giorni
   ════════════════════════════════════════════════════════════════════ */
function clip(v, n) { return String(v == null ? '' : v).slice(0, n); }
const ACC_TABS = ['overview', 'kpi', 'affiliati', 'categorie', 'operatori', 'pnl', 'investimenti', 'vip', 'rg', 'upload'];

exports.accessLog = onCall({ region: 'europe-west8', timeoutSeconds: 30, memory: '256MiB', maxInstances: 5 }, async (req) => {
  const uid = req.auth && req.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Accesso richiesto');
  const d = req.data || {};
  const isAdm = uid === ADMIN_UID.value();
  const col = fs.collection('accessLog');
  const now = admin.firestore.FieldValue.serverTimestamp();

  if (d.op === 'list') {
    if (!isAdm) throw new HttpsError('permission-denied', 'Solo l\'amministratore');
    const days = Math.min(Math.max(parseInt(d.days, 10) || 30, 1), 366);
    const from = admin.firestore.Timestamp.fromMillis(Date.now() - days * 864e5);
    const snap = await col.where('start', '>=', from).orderBy('start', 'desc').limit(3000).get();
    const iso = (t) => (t && t.toDate ? t.toDate().toISOString() : null);
    return {
      rows: snap.docs.map((x) => {
        const v = x.data();
        return { sid: x.id, uid: v.uid, username: v.username || '', email: v.email || '', how: v.how || '', start: iso(v.start), last: iso(v.last), end: iso(v.end), endWhy: v.endWhy || null, tabs: v.tabs || [], ip: v.ip || '', ua: v.ua || '' };
      }),
    };
  }

  if (!(await allowed(uid))) throw new HttpsError('permission-denied', 'Accesso non consentito');

  if (d.op === 'start') {
    const raw = req.rawRequest || {};
    const h = raw.headers || {};
    const ip = clip(String(h['x-forwarded-for'] || '').split(',')[0].trim() || raw.ip, 64);
    let username = 'admin';
    if (!isAdm) {
      const p = await fs.collection('userPermissions').doc(uid).get();
      username = clip((p.exists && p.data().username) || '', 80);
    }
    const ref = col.doc();
    await ref.set({ uid, username, email: clip(req.auth.token && req.auth.token.email, 120), how: d.how === 'login' ? 'login' : 'resume', start: now, last: now, end: null, endWhy: null, tabs: [], ip, ua: clip(h['user-agent'], 300) });
    return { sid: ref.id };
  }

  if (d.op === 'tab' || d.op === 'ping' || d.op === 'end') {
    const sid = clip(d.sid, 40);
    if (!/^[A-Za-z0-9]{10,40}$/.test(sid)) return { ok: false };
    const ref = col.doc(sid);
    const s = await ref.get();
    if (!s.exists || s.data().uid !== uid || s.data().end) return { ok: false };
    const up = { last: now };
    if (d.op === 'tab' && ACC_TABS.includes(d.tab)) up.tabs = admin.firestore.FieldValue.arrayUnion(d.tab);
    if (d.op === 'end') { up.end = now; up.endWhy = d.why === 'idle' ? 'idle' : 'logout'; }
    await ref.update(up);
    return { ok: true };
  }
  bad('Operazione non valida');
});
