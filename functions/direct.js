/* ════════════════════════════════════════════════════════════════════
   UTENTI DIRETTI (scheda 🎯 Utenti diretti del Tracker)
   Coorti per mese di primo deposito dei conti diretti: skin MARATHONBET, punto MARATHONBET, padre marathonbet.it.
   Fonte: statistica giochi multi-livello per conto e piattaforma (sola lettura), una ricerca per mese.
   Documento operatorData/<uid>_direct:
     {v, asOf, months:[…], m:{<mese>: {to, c:{<mese FTD>: CELLA}, pre:CELLA, tot:CELLA}}}
     CELLA = [conti attivi, rake, ggr, bonus, giocato]
       attivi = conti presenti in statistica nel mese; rake = voce Rake di webanagrafica (il GGR del P&L);
       ggr = giocato − vinto − rimborsi; pre = conti senza primo deposito, o con primo deposito in un mese successivo.
   Solo totali per coorte: nessun id, nickname o dato anagrafico viene salvato.
   Ogni giorno: mese in corso (fino a ieri) e mese precedente (scommesse refertate dopo), più i mesi mancanti.
   ════════════════════════════════════════════════════════════════════ */
const DIRECT_SKIN = 37966;              /* MARATHONBET-SKIN */
const DIRECT_FROM = '2025-03';          /* inizio dello storico di webanagrafica */
const AGG_CONTO_PIATTAFORMA = 21;
const VER = 1;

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

function makeDirect({ fs, runStat, ymd, romeDates, monthBounds, nextPeriod, prevPeriod }) {
  async function syncDirect(s, uid, log, opt) {
    const t0 = Date.now(); const budget = (opt && opt.budgetMs) || 300000;
    const { yesterday } = romeDates();
    const cur = yesterday.slice(0, 7), prev = prevPeriod(cur);
    const ref = fs.collection('operatorData').doc(uid + '_direct');
    const snap = await ref.get(); const old = snap.exists && snap.data().v === VER ? snap.data() : {};
    const m = { ...(old.m || {}) };
    const todo = [cur, prev]; const missing = [];
    for (let p = DIRECT_FROM; p < prev; p = nextPeriod(p)) if (!m[p]) missing.unshift(p); /* dal più recente */
    const done = [], fail = [];
    for (const p of todo.concat(missing)) {
      if (!todo.includes(p) && Date.now() - t0 > budget) break;
      try {
        const b = monthBounds(p, yesterday);
        const rows = await runStat(s, 'giochi', { da_data: ymd(b.from), a_data: ymd(b.to), aggregazione: AGG_CONTO_PIATTAFORMA, id_conto_pv: DIRECT_SKIN }, 120000);
        const r = cohortCells(rows, p);
        if (!r.seen) throw new Error('nessun conto diretto');
        m[p] = { to: b.to, c: r.c, pre: r.pre, tot: r.tot }; done.push(p);
      } catch (e) { fail.push(p + ': ' + (e.message || e)); }
    }
    if (!done.includes(cur)) throw new Error('mese in corso non letto, nessun salvataggio (' + fail.join('; ') + ')');
    await ref.set({ userId: uid, kind: 'direct-cohorts', v: VER, asOf: yesterday, updatedAt: new Date().toISOString(), months: Object.keys(m).sort(), m });
    log.push('utenti diretti: ' + done.length + ' mesi, ' + cur + ' ' + m[cur].tot[0] + ' attivi, rake ' + Math.round(m[cur].tot[1]) + ' €' + (fail.length ? ', errori: ' + fail.join('; ') : ''));
    return { asOf: yesterday, months: done, failed: fail };
  }
  return { syncDirect };
}

module.exports = { makeDirect, cohortCells };
