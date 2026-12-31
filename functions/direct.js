/* ════════════════════════════════════════════════════════════════════
   UTENTI DIRETTI (scheda 🎯 Utenti diretti del Tracker)
   Coorti per mese di primo deposito dei conti diretti: skin MARATHONBET, punto MARATHONBET, padre marathonbet.it.
   Fonte: statistica giochi multi-livello per conto e piattaforma (sola lettura), una ricerca per mese.
   Documento operatorData/<uid>_direct:
     {v, asOf, months:[…], m:{<mese>: {to, c:{<mese FTD>: CELLA}, pre:CELLA, tot:CELLA}}}
     CELLA = [conti attivi, rake, ggr, bonus, giocato]
       attivi = conti presenti in statistica nel mese; rake = voce Rake di webanagrafica (il GGR del P&L);
       ggr = giocato − vinto − rimborsi; pre = conti senza primo deposito, o con primo deposito in un mese successivo.
   In questi documenti solo totali per coorte: nessun nickname o dato anagrafico viene salvato.
   Documento operatorData/<uid>_direct_ext (testo JSON, per non superare i limiti degli indici di Firestore):
     prodJ {<mese>: {<mese FTD>: {S|C|M: CELLA}}}  coorti divise per prodotto giocato nel mese del primo deposito:
       S solo scommesse (virtuali compresi), C solo casinò e altri giochi, M entrambi;
     funJ {<mese di registrazione>: {to, reg, ver, d0, dep, sec, depOk, secOk}}  imbuto dei conti registrati nel mese:
       reg registrati, ver verificati nel mese (statistica conti), d0 primo deposito il giorno della registrazione, dep primo deposito entro 30 giorni,
       sec secondo deposito entro 30 giorni dal primo; depOk/secOk = i 30 giorni sono passati per tutti.
   Documento operatorData/<uid>_direct_types: id conto → S/C/M (serve a seguire i conti nei mesi dopo; nessun dato anagrafico).
   Ogni giorno: mese in corso (fino a ieri) e mese precedente (scommesse refertate dopo), più i mesi mancanti.
   ════════════════════════════════════════════════════════════════════ */
const DIRECT_SKIN = 37966;              /* MARATHONBET-SKIN */
const DIRECT_FROM = '2025-03';          /* inizio dello storico di webanagrafica */
const AGG_CONTO_PIATTAFORMA = 21;
const VER = 1;
const EXT_VER = 1;
const FUN_FROM = '2025-04';             /* primo mese con tutti i movimenti (lo storico parte dal 24/03/2025) */
const AGG_MOV_CONTO = 1, AGG_MOV_CONTO_DATA = 3;
const DAYS = 30;

const isDirect = (x) => /^MARATHONBET$/i.test(String(x.cod_punto || '').trim()) && /^marathonbet\.it$/i.test(String(x.punto_padre || '').trim());

/* righe della statistica → celle per coorte (funzione pura, provata a parte) */
function cohortCells(rows, month) {
  const acc = {}; const mk = () => ({ ids: new Set(), v: [0, 0, 0, 0] });
  const tot = mk(), pre = mk(); let seen = 0;
  rows.forEach((x) => {
    const id = String(x.id_conto || ''); if (!id || !isDirect(x)) return;
    seen++;
    const t = String(x.first_deposit || '').trim();
    const fd = /^\d{6}/.test(t) ? t.slice(0, 4) + '-' + t.slice(4, 6) : '';
    const bet = +x.bet || 0;
    const v = [+x.rake || 0, bet - (+x.won || 0) - (+x.refund || 0), +x.bet_bonus || 0, bet]; /* centesimi */
    const cell = fd && fd <= month ? (acc[fd] || (acc[fd] = mk())) : pre;
    [cell, tot].forEach((c) => { c.ids.add(id); v.forEach((n, i) => { c.v[i] += n; }); });
  });
  const out = (c) => [c.ids.size].concat(c.v.map((n) => Math.round(n) / 100));
  const c = {}; Object.keys(acc).sort().forEach((k) => { c[k] = out(acc[k]); });
  return { seen, c, pre: out(pre), tot: out(tot) };
}

/* righe → un conto per riga ridotta: {id, fd, s, c, v} (s/c = ha giocato scommesse / altri giochi) */
function slimRows(rows) {
  const o = {};
  rows.forEach((x) => {
    const id = String(x.id_conto || ''); if (!id || !isDirect(x)) return;
    const t = String(x.first_deposit || '').trim(); const a = o[id] || (o[id] = { id, fd: '', s: 0, c: 0, s0: 0, c0: 0, v: [0, 0, 0, 0] });
    if (/^\d{6}/.test(t)) a.fd = t.slice(0, 4) + '-' + t.slice(4, 6);
    const bet = +x.bet || 0, bon = +x.bet_bonus || 0; const k = /^PS/i.test(String(x.piattaforma || '')) ? 's' : 'c';
    if (bet > 0 || bon > 0) a[k] = 1; a[k + '0'] = 1;
    [+x.rake || 0, bet - (+x.won || 0) - (+x.refund || 0), bon, bet].forEach((n, i) => { a.v[i] += n; });
  });
  return Object.values(o);
}
/* prodotto di partenza dei conti con primo deposito nel mese */
function startTypes(slim, month) {
  const out = {};
  slim.forEach((a) => { if (a.fd !== month) return; const s = a.s || a.c ? a.s : a.s0, c = a.s || a.c ? a.c : a.c0; out[a.id] = s && c ? 'M' : s ? 'S' : 'C'; });
  return out;
}
/* celle del mese per coorte e prodotto di partenza */
function productCells(slim, month, types) {
  const acc = {};
  slim.forEach((a) => { if (!a.fd || a.fd > month || a.fd < DIRECT_FROM) return; const t = types[a.id]; if (!t) return;
    const g = acc[a.fd] || (acc[a.fd] = {}); const c = g[t] || (g[t] = [0, 0, 0, 0, 0]); c[0]++; a.v.forEach((n, i) => { c[i + 1] += n; }); });
  Object.values(acc).forEach((g) => Object.values(g).forEach((c) => { for (let i = 1; i < 5; i++) c[i] = Math.round(c[i]) / 100; }));
  return acc;
}
const isoDay = (v) => { const t = String(v || '').trim(); return /^\d{8}/.test(t) ? t.slice(0, 4) + '-' + t.slice(4, 6) + '-' + t.slice(6, 8) : ''; };
const plusDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
/* movimenti per conto e giorno dei registrati nel mese → conteggi dell'imbuto */
function funnelCounts(rows, month) {
  const by = {};
  rows.forEach((x) => {
    if (String(x.tipo) !== '27' || !isDirect(x)) return; const reg = isoDay(x.data_creazione), day = isoDay(x.giorno), n = +x.numero || 0;
    if (!reg || reg.slice(0, 7) !== month || !day || n <= 0) return;
    const a = by[x.id_conto] || (by[x.id_conto] = { reg, d: {} }); a.d[day] = (a.d[day] || 0) + n;
  });
  const out = { d0: 0, dep: 0, sec: 0 };
  Object.values(by).forEach((a) => {
    const ds = Object.keys(a.d).sort(), first = ds[0]; if (first > plusDays(a.reg, DAYS)) return;
    out.dep++; if (first <= a.reg) out.d0++;
    const lim = plusDays(first, DAYS); if (ds.reduce((t, d) => t + (d <= lim ? a.d[d] : 0), 0) >= 2) out.sec++;
  });
  return out;
}

function makeDirect({ fs, runStat, runConti, ymd, romeDates, monthBounds, nextPeriod, prevPeriod }) {
  async function syncDirect(s, uid, log, opt) {
    const t0 = Date.now(); const budget = (opt && opt.budgetMs) || 300000;
    const { yesterday } = romeDates();
    const cur = yesterday.slice(0, 7), prev = prevPeriod(cur);
    const ref = fs.collection('operatorData').doc(uid + '_direct');
    const snap = await ref.get(); const old = snap.exists && snap.data().v === VER ? snap.data() : {};
    const m = { ...(old.m || {}) };
    /* prodotto del primo mese: se manca lo storico si rileggono tutti i mesi, altrimenti solo gli ultimi due */
    const extRef = fs.collection('operatorData').doc(uid + '_direct_ext'), typRef = fs.collection('operatorData').doc(uid + '_direct_types');
    const exS = await extRef.get(), ext = exS.exists && exS.data().v === EXT_VER ? exS.data() : {};
    const tyS = await typRef.get(); let prod = null, types = null;
    try { if (ext.prodJ && tyS.exists && tyS.data().v === EXT_VER) { prod = JSON.parse(ext.prodJ); types = JSON.parse(tyS.data().tJ); } } catch (e) { prod = types = null; }
    if (prod) for (let p = DIRECT_FROM; p < prev; p = nextPeriod(p)) if (!prod[p]) { prod = types = null; break; }
    const slim = {};
    const todo = [cur, prev]; const missing = [];
    for (let p = DIRECT_FROM; p < prev; p = nextPeriod(p)) if (!m[p] || !prod) missing.unshift(p); /* dal più recente */
    const done = [], fail = [];
    for (const p of todo.concat(missing)) {
      if (!todo.includes(p) && Date.now() - t0 > budget) break;
      try {
        const b = monthBounds(p, yesterday);
        const rows = await runStat(s, 'giochi', { da_data: ymd(b.from), a_data: ymd(b.to), aggregazione: AGG_CONTO_PIATTAFORMA, id_conto_pv: DIRECT_SKIN }, 120000);
        const r = cohortCells(rows, p); slim[p] = slimRows(rows);
        if (!r.seen) throw new Error('nessun conto diretto');
        m[p] = { to: b.to, c: r.c, pre: r.pre, tot: r.tot }; done.push(p);
      } catch (e) { fail.push(p + ': ' + (e.message || e)); }
    }
    if (!done.includes(cur)) throw new Error('mese in corso non letto, nessun salvataggio (' + fail.join('; ') + ')');
    await ref.set({ userId: uid, kind: 'direct-cohorts', v: VER, asOf: yesterday, updatedAt: new Date().toISOString(), months: Object.keys(m).sort(), m });
    log.push('utenti diretti: ' + done.length + ' mesi, ' + cur + ' ' + m[cur].tot[0] + ' attivi, rake ' + Math.round(m[cur].tot[1]) + ' €' + (fail.length ? ', errori: ' + fail.join('; ') : ''));
    /* prodotto */
    const out = { asOf: yesterday, months: done, failed: fail, prod: false };
    const need = todo.concat(prod ? [] : missing);
    if (need.every((p) => slim[p])) {
      types = types || {}; prod = prod || {};
      need.slice().sort().forEach((p) => { Object.assign(types, startTypes(slim[p], p)); });
      need.forEach((p) => { prod[p] = productCells(slim[p], p, types); });
      await typRef.set({ userId: uid, kind: 'direct-types', v: EXT_VER, updatedAt: new Date().toISOString(), tJ: JSON.stringify(types) });
      await extRef.set({ userId: uid, kind: 'direct-ext', v: EXT_VER, asOf: yesterday, updatedAt: new Date().toISOString(), prodJ: JSON.stringify(prod) }, { merge: true });
      out.prod = true; log.push('utenti diretti, prodotto del primo mese: ' + need.length + ' mesi, ' + Object.keys(types).length + ' conti');
    } else out.failed = fail.concat(['prodotto: storico non completo, si riprova al prossimo aggiornamento']);
    /* imbuto */
    try { Object.assign(out, await syncFunnel(s, uid, log, extRef, yesterday, (opt && opt.funnelMs) || 240000)); }
    catch (e) { out.failed = out.failed.concat(['imbuto: ' + (e.message || e)]); }
    return out;
  }

  /* imbuto registrazione → primo deposito → secondo deposito: mesi ancora aperti ogni giorno, poi quelli mancanti; salva mese per mese */
  async function syncFunnel(s, uid, log, extRef, yesterday, budget) {
    const t0 = Date.now(); const snap = await extRef.get(); let fun = {};
    try { if (snap.exists && snap.data().v === EXT_VER && snap.data().funJ) fun = JSON.parse(snap.data().funJ); } catch (e) { fun = {}; }
    const cur = yesterday.slice(0, 7), all = []; for (let p = FUN_FROM; p <= cur; p = nextPeriod(p)) all.unshift(p);
    const todo = all.filter((p) => !fun[p] || !fun[p].secOk); let done = 0; const errs = [];
    for (const p of todo) {
      if (Date.now() - t0 > budget) break;
      try {
        const b = monthBounds(p), min = (d) => (d < yesterday ? d : yesterday); const from = p + '-01', to = min(b.to);
        const st = (await runConti(s, ymd(from), ymd(to), DIRECT_SKIN)).find((x) => /^marathonbet\.it \(MARATHONBET\)$/i.test(String(x.ragione_sociale || '').trim()));
        if (!st) throw new Error('registrazioni non trovate');
        /* registrati nel mese che hanno depositato, poi il dettaglio per giorno solo per loro */
        const mv = await runStat(s, 'movimenti', { da_data: ymd(from), a_data: ymd(min(plusDays(b.to, DAYS))), aggregazione: AGG_MOV_CONTO, id_conto_pv: DIRECT_SKIN }, 180000);
        const ids = Array.from(new Set(mv.filter((x) => String(x.tipo) === '27' && isDirect(x) && isoDay(x.data_creazione).slice(0, 7) === p).map((x) => String(x.id_conto))));
        let rows = [];
        for (let i = 0; i < ids.length; i += 300) rows = rows.concat(await runStat(s, 'movimenti', { da_data: ymd(from), a_data: ymd(min(plusDays(b.to, 2 * DAYS))), aggregazione: AGG_MOV_CONTO_DATA, v_conti: ids.slice(i, i + 300).join(',') }, 180000));
        fun[p] = { to, reg: +st.registrati_aams || 0, ver: +st.verificati || 0, ...funnelCounts(rows, p), depOk: yesterday >= plusDays(b.to, DAYS), secOk: yesterday >= plusDays(b.to, 2 * DAYS) };
        await extRef.set({ userId: uid, kind: 'direct-ext', v: EXT_VER, funAsOf: yesterday, funJ: JSON.stringify(fun) }, { merge: true }); done++;
      } catch (e) { errs.push('imbuto ' + p + ': ' + (e.message || e)); if (errs.length > 2) break; }
    }
    const left = all.filter((p) => !fun[p]).length;
    log.push('utenti diretti, imbuto: ' + done + ' mesi' + (left ? ', ' + left + ' da leggere' : '') + (errs.length ? ', errori: ' + errs.join('; ') : ''));
    return { funnel: done, funnelLeft: left, funnelErrors: errs };
  }
  return { syncDirect };
}

module.exports = { makeDirect, cohortCells, slimRows, startTypes, productCells, funnelCounts };
