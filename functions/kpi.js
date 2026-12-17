/* ════════════════════════════════════════════════════════════════════
   REPORT KPI (scheda 📈 KPI del Tracker)
   Ogni giorno, dalla statistica giochi e dalla statistica movimenti di webanagrafica (sola lettura):
     · ricavi per categoria (padre + categoria, tre skin, come Affiliati/Categorie)
     · conti attivi unici, registrazioni e FTD tra i conti attivi o che hanno depositato, per canale
     · depositi e prelievi (totali, numero, conti)
     · accumulo mensile per conto (solo id, nickname e importi) per top giocatori, concentrazione e coorti FTD
   Reti sempre escluse (ricavi, conti, registrazioni/FTD, depositi e prelievi, top giocatori): TANGO_PVR_NETWORK e SuperNetbreath.
   Documenti (collezione operatorData):
     <uid>_kpi_m_<YYYY-MM>          {month, asOf, days:{YYYY-MM-DD: riepilogo}, top, conc, coh, tot}   ← letto dal Tracker
     <uid>_kpi_acc2_<YYYY-MM>_<0..3> {accJ: JSON di {id:[turn, rake, bonus, dep, sTurn, fdMonth, nick]}} ← solo la funzione
     <uid>_kpi_acc2_<YYYY-MM>_idx    {days:[…]}  giorni già sommati (così ogni giorno si somma una volta sola)
     <uid>_kpi_index                {v:2, months, days, asOf}  (v1 = dati con le reti escluse: ignorati)
   Nessun dato anagrafico esce da qui: solo id conto, nickname e importi.
   ════════════════════════════════════════════════════════════════════ */

const SHARDS = 4;
/* imposte stimate sul rake positivo: come il fattore NGR del lifetime VIP (GGR × 0,73) */
const TAX_RATE = 0.27;
/* reti sempre escluse dal report KPI (nomi come in AFF_NETWORKS) */
const EXCLUDED_NETWORKS = new Set(['TANGO_PVR_NETWORK', 'SuperNetbreath']);
/* versione dei dati: 2 = senza le reti escluse. I giorni e gli accumuli salvati prima (v1) non si usano più e si ricalcolano */
const VER = 2;

function makeKpi(deps) {
  const { fs, runStat, ymd, eur, r2, AFF_SKINS, AGG_PADRE_CATEGORIA, AFF_NETWORKS, romeDates } = deps;
  const AGG_CONTO_PIATTAFORMA = 21, AGG_MOV_CONTO = 1;
  const col = () => fs.collection('operatorData');
  const dayOf = (v) => { const t = String(v || '').trim(); return /^\d{8}/.test(t) ? t.slice(0, 4) + '-' + t.slice(4, 6) + '-' + t.slice(6, 8) : ''; };
  const isSportPlat = (p) => /^PS/i.test(String(p || '')) && !/^PSV/i.test(String(p || ''));
  const skinOf = (id) => { const s = AFF_SKINS.find((k) => String(k.id) === String(id)); return s ? s.skin : ''; };

  /* canale di acquisizione del conto: come le reti degli Affiliati */
  function channelOf(x) {
    const sk = skinOf(x.id_conto_skin) || (/tipster/i.test(x.skin) ? 'tip' : /pvr/i.test(x.skin) ? 'pvr' : 'mb');
    if (sk === 'tip') return 'Tipster';
    if (sk === 'mb') return /^MARATHONBET$/i.test(String(x.cod_punto || '').trim()) ? 'Marathonbet (diretto)' : 'Affiliati web';
    for (const c of [x.cod_punto, x.cod_pv1, x.cod_pv2, x.cod_pv3]) { const k = String(c || '').trim().toUpperCase(); if (AFF_NETWORKS[k]) return AFF_NETWORKS[k]; }
    return 'Altri PVR';
  }
  /* rete PVR di una riga della statistica per padre e categoria (skin PVR) */
  function pvrNetworkOf(x) {
    for (const c of [x.cod_punto, x.cod_pv1, x.cod_pv2, x.cod_pv3]) { const k = String(c || '').trim().toUpperCase(); if (AFF_NETWORKS[k]) return AFF_NETWORKS[k]; }
    return '';
  }

  /* ── un giorno ── */
  async function fetchDay(s, day) {
    /* 1. ricavi per categoria (padre + categoria) sulle tre skin */
    const prod = {};
    for (const sk of AFF_SKINS) {
      const rows = await runStat(s, 'giochi', { da_data: ymd(day), a_data: ymd(day), aggregazione: AGG_PADRE_CATEGORIA, id_conto_pv: sk.id });
      rows.filter((x) => x.cod_punto && !(sk.skin === 'pvr' && EXCLUDED_NETWORKS.has(pvrNetworkOf(x)))).forEach((x) => {
        const c = String(x.categoria || '').toLowerCase().trim() || 'altro';
        const o = prod[c] || (prod[c] = [0, 0, 0, 0, 0, 0]); /* turnover, vinto, rake, bonus, conti, giocate */
        o[0] += eur(x.bet); o[1] += eur(x.won); o[2] += eur(x.rake); o[3] += eur(x.bet_bonus); o[4] += +x.accounts_attivi || 0; o[5] += +x.num_ticket || 0;
      });
    }
    Object.values(prod).forEach((o) => { for (let i = 0; i < 4; i++) o[i] = r2(o[i]); });

    /* 2. conti attivi (conto + piattaforma, tutte le skin) */
    const games = await runStat(s, 'giochi', { da_data: ymd(day), a_data: ymd(day), aggregazione: AGG_CONTO_PIATTAFORMA });
    const acc = {}; /* id → [turn, rake, bonus, dep, sTurn, fdMonth, nick] */
    const info = {}; /* id → {reg, ftd, ch} */
    const excl = new Set(); /* conti delle reti escluse */
    games.forEach((x) => {
      const id = String(x.id_conto || ''); if (!id) return;
      if (excl.has(id)) return;
      const chx = channelOf(x); if (EXCLUDED_NETWORKS.has(chx)) { excl.add(id); delete acc[id]; delete info[id]; return; }
      const a = acc[id] || (acc[id] = [0, 0, 0, 0, 0, '', '']);
      const bet = eur(x.bet), rake = eur(x.rake);
      a[0] += bet; a[1] += rake; a[2] += eur(x.bet_bonus); if (isSportPlat(x.piattaforma)) a[4] += bet;
      const fd = dayOf(x.first_deposit); if (fd) a[5] = fd.slice(0, 7);
      if (x.nick) a[6] = String(x.nick).slice(0, 40);
      if (!info[id]) info[id] = { reg: dayOf(x.data_creazione) === day, ftd: fd === day, ch: chx };
    });

    /* 3. depositi (27) e prelievi (28) per conto */
    const moves = await runStat(s, 'movimenti', { da_data: ymd(day), a_data: ymd(day), aggregazione: AGG_MOV_CONTO });
    let dep = 0, nDep = 0, wd = 0, nWd = 0; const depIds = new Set(), wdIds = new Set(); const depBy = {};
    moves.forEach((x) => {
      const id = String(x.id_conto || ''); const t = String(x.tipo); const v = eur(x.importo);
      if (excl.has(id)) return;
      const chx = channelOf(x); if (EXCLUDED_NETWORKS.has(chx)) { excl.add(id); return; }
      if (t === '27') { dep += v; nDep += +x.numero || 0; depIds.add(id); depBy[id] = (depBy[id] || 0) + v; }
      else if (t === '28') { wd += Math.abs(v); nWd += +x.numero || 0; wdIds.add(id); }
      if (id && !info[id]) info[id] = { reg: dayOf(x.data_creazione) === day, ftd: false, ch: chx };
    });
    Object.keys(depBy).forEach((id) => { const a = acc[id] || (acc[id] = [0, 0, 0, 0, 0, '', '']); a[3] += depBy[id]; });
    Object.values(acc).forEach((a) => { for (let i = 0; i < 5; i++) a[i] = r2(a[i]); });

    /* registrazioni e FTD per canale (tra i conti che hanno giocato o depositato nel giorno) */
    const ch = {}; let reg = 0, ftd = 0, ftdAmt = 0, ftdReg = 0; /* ftdReg: registrati nel giorno che hanno anche depositato per la prima volta */
    Object.keys(info).forEach((id) => {
      const f = info[id]; if (!f.reg && !f.ftd) return;
      const c = ch[f.ch] || (ch[f.ch] = [0, 0, 0]);
      if (f.reg) { reg++; c[0]++; }
      if (f.ftd) { ftd++; c[1]++; ftdAmt += depBy[id] || 0; }
      if (f.reg && f.ftd) { ftdReg++; c[2]++; }
    });
    const totRake = Object.values(prod).reduce((s, o) => s + o[2], 0);
    if (!games.length || !(Object.keys(prod).length)) throw new Error('KPI ' + day + ': statistica giochi vuota');
    const summary = {
      p: prod, u: Object.keys(acc).filter((id) => acc[id][0] > 0 || acc[id][1] !== 0).length,
      reg, ftd, ftdReg, ftdAmt: r2(ftdAmt), ch,
      dep: [r2(dep), nDep, depIds.size], wd: [r2(wd), nWd, wdIds.size],
      rake: r2(totRake), v: VER,
    };
    return { summary, acc };
  }

  /* Accumulo salvato come testo JSON (accJ): con la mappa (acc, formato iniziale, ancora letto) Firestore crea una voce
     d'indice per ogni valore e oltre circa 2.800 conti rifiuta il documento ("too many index entries") */
  const readAcc = (snap) => { const d = snap.exists ? snap.data() : {}; return d.accJ ? JSON.parse(d.accJ) : d.acc || {}; };

  /* ── somma del giorno nell'accumulo del mese (una volta sola per giorno) ── */
  async function addToMonth(uid, day, acc) {
    const m = day.slice(0, 7);
    const idxRef = col().doc(uid + '_kpi_acc' + VER + '_' + m + '_idx');
    const idx = await idxRef.get();
    const days = (idx.exists && idx.data().days) || [];
    if (days.includes(day)) return false;
    const refs = Array.from({ length: SHARDS }, (_, i) => col().doc(uid + '_kpi_acc' + VER + '_' + m + '_' + i));
    const snaps = await Promise.all(refs.map((r) => r.get()));
    const sh = snaps.map(readAcc);
    Object.keys(acc).forEach((id) => {
      const a = acc[id]; const t = sh[(+id || 0) % SHARDS]; const o = t[id] || (t[id] = [0, 0, 0, 0, 0, '', '']);
      for (let i = 0; i < 5; i++) o[i] = r2(o[i] + a[i]);
      if (a[5] && (!o[5] || a[5] < o[5])) o[5] = a[5];
      if (a[6]) o[6] = a[6];
    });
    const b = fs.batch();
    refs.forEach((r, i) => b.set(r, { userId: uid, kind: 'kpi-acc', month: m, accJ: JSON.stringify(sh[i]) }));
    b.set(idxRef, { userId: uid, kind: 'kpi-acc-idx', month: m, days: days.concat(day).sort() });
    await b.commit();
    return true;
  }

  /* ── riepilogo del mese dall'accumulo: top 25, concentrazione, coorti FTD ── */
  async function monthSummary(uid, m, labels) {
    const snaps = await Promise.all(Array.from({ length: SHARDS }, (_, i) => col().doc(uid + '_kpi_acc' + VER + '_' + m + '_' + i).get()));
    const all = []; snaps.forEach((s) => { const a = readAcc(s); Object.keys(a).forEach((id) => all.push([id, a[id]])); });
    let rake = 0, bonus = 0, act = 0; const coh = {};
    all.forEach(([, a]) => {
      rake += a[1]; bonus += a[2]; if (a[0] > 0) act++;
      if (a[5] && a[0] > 0) { const c = coh[a[5]] || (coh[a[5]] = [0, 0]); c[0]++; c[1] += a[1] * (1 - (a[1] > 0 ? TAX_RATE : 0)) - a[2]; }
    });
    Object.values(coh).forEach((c) => { c[1] = r2(c[1]); });
    const top = all.filter(([, a]) => a[0] > 0).sort((x, y) => y[1][1] - x[1][1]).slice(0, 25).map(([id, a]) => ({
      id, nick: a[6] || '', lab: (labels && labels[id]) || '', main: a[4] >= a[0] / 2 ? 'Sport' : 'Casinò e altri',
      turn: a[0], rake: a[1], bonus: a[2], dep: r2(a[3]),
    }));
    const t = top.reduce((s, x) => s + x.rake, 0);
    return { top, conc: rake > 0 ? r2(t / rake * 100) : null, coh, tot: { rake: r2(rake), bonus: r2(bonus), uniq: act } };
  }

  async function saveDay(uid, day, summary, labels) {
    const m = day.slice(0, 7);
    const ms = await monthSummary(uid, m, labels);
    const ref = col().doc(uid + '_kpi_m_' + m);
    await ref.set({ userId: uid, kind: 'kpi-month', month: m, asOf: new Date().toISOString(), days: { [day]: summary }, ...ms, v: VER }, { mergeFields: ['userId', 'kind', 'month', 'asOf', 'days.' + day, 'top', 'conc', 'coh', 'tot', 'v'] });
    const ixRef = col().doc(uid + '_kpi_index');
    const ix = await ixRef.get(); const d = ix.exists && ix.data().v === VER ? ix.data() : {}; /* indice v1: si riparte da zero */
    const months = Array.from(new Set((d.months || []).concat(m))).sort();
    const daysDone = Array.from(new Set((d.days || []).concat(day))).sort();
    await ixRef.set({ userId: uid, kind: 'kpi-index', v: VER, excluded: [...EXCLUDED_NETWORKS], months, days: daysDone, asOf: daysDone[daysDone.length - 1], updatedAt: new Date().toISOString() });
  }

  async function runDay(s, uid, day, labels) {
    const { summary, acc } = await fetchDay(s, day);
    await addToMonth(uid, day, acc);
    await saveDay(uid, day, summary, labels);
    return summary;
  }

  /* giorni mancanti: da ieri all'indietro fino a `floor`, al massimo `max`, entro `budgetMs` */
  async function syncKpi(s, uid, labels, log, opt) {
    const o = opt || {}; const t0 = Date.now();
    const { yesterday } = romeDates();
    const ix = await col().doc(uid + '_kpi_index').get();
    const done = new Set((ix.exists && ix.data().v === VER && ix.data().days) || []);
    const floor = o.floor || defaultFloor(yesterday);
    const todo = [];
    for (let d = yesterday; d >= floor && todo.length < (o.max || 5); d = addDays(d, -1)) if (d === yesterday || !done.has(d)) todo.push(d);
    const ok = [], fail = [];
    for (const d of todo) {
      if (d !== yesterday && o.budgetMs != null && Date.now() - t0 > o.budgetMs) break;
      try { await runDay(s, uid, d, labels); ok.push(d); }
      catch (e) { fail.push(d + ': ' + (e.message || e)); if (d === yesterday) throw e; }
    }
    let left = 0; for (let d = yesterday; d >= floor; d = addDays(d, -1)) if (!done.has(d) && !ok.includes(d)) left++;
    if (log) log.push('KPI: ' + ok.length + ' giorni (' + (ok[0] || '—') + (ok.length > 1 ? ' … ' + ok[ok.length - 1] : '') + ')' + (left ? ', ' + left + ' ancora da recuperare' : '') + (fail.length ? ', errori: ' + fail.join('; ') : ''));
    return { days: ok, left, failed: fail };
  }
  function addDays(d, n) { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
  /* storico per le coorti: dal 1° del sesto mese precedente */
  function defaultFloor(yesterday) { const [Y, M] = yesterday.split('-').map(Number); return new Date(Date.UTC(Y, M - 7, 1)).toISOString().slice(0, 10); }

  return { syncKpi, runDay };
}

module.exports = { makeKpi };
