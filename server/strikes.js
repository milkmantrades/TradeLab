// Strikes Analysis aggregator. Builds the payload consumed by
// public/strikes/index.html.
//
// Scope: SPX-cash-comparable options only — SPXW, SPX (full-size monthly),
// and XSP (strike ×10 normalized to SPX). Equities (SPY, AVGO), futures
// (MES), and anything else are excluded with a counter so the dashboard can
// surface "N trades excluded (non-SPX root)".
//
// Distance metric is normalized so positive = OTM regardless of put/call:
//   call:  distance = strike - spx
//   put:   distance = spx - strike
// Distance is in SPX points. A "5 points OTM" call and a "5 points OTM" put
// land in the same bucket.

import { db } from './db.js';
import { enrichTrades } from './pnl.js';
import { resolveSpxForTrades } from './spxLookup.js';

const SPX_ROOTS = new Set(['SPXW', 'SPX']);
const XSP_ROOTS = new Set(['XSP']);

// Bucket boundaries in SPX points. Negative = ITM at entry, 0 = ATM.
// Tweakable; the page legend reads from BUCKETS so they stay in sync.
const BUCKETS = [
  { key: 'itm5+',   label: 'ITM ≥5',    lo: -Infinity, hi: -5 },
  { key: 'itm0_5',  label: 'ITM 0-5',   lo: -5,        hi: 0 },
  { key: 'atm0_2',  label: 'OTM 0-2',   lo: 0,         hi: 2 },
  { key: 'otm2_5',  label: 'OTM 2-5',   lo: 2,         hi: 5 },
  { key: 'otm5_10', label: 'OTM 5-10',  lo: 5,         hi: 10 },
  { key: 'otm10_20',label: 'OTM 10-20', lo: 10,        hi: 20 },
  { key: 'otm20+',  label: 'OTM ≥20',   lo: 20,        hi: Infinity },
];
function bucketFor(distance) {
  for (const b of BUCKETS) if (distance >= b.lo && distance < b.hi) return b;
  return BUCKETS[BUCKETS.length - 1];
}

function r2(n) { return n == null ? null : Math.round(n * 100) / 100; }

function normalizeStrike(root, strike) {
  if (!strike) return null;
  if (XSP_ROOTS.has(root)) return strike * 10; // XSP = SPX / 10
  return strike;
}
function inScope(root) {
  return SPX_ROOTS.has(root) || XSP_ROOTS.has(root);
}

// distance = how many SPX points OTM the strike was. Positive = OTM, negative = ITM.
function entryDistance(t) {
  if (t.spx_at_entry == null || t.strike == null || !t.right) return null;
  const k = normalizeStrike(t.root, t.strike);
  return t.right === 'C' ? k - t.spx_at_entry : t.spx_at_entry - k;
}
function exitDistance(t) {
  if (t.spx_at_exit == null || t.strike == null || !t.right) return null;
  const k = normalizeStrike(t.root, t.strike);
  return t.right === 'C' ? k - t.spx_at_exit : t.spx_at_exit - k;
}

function summarizeGroup(list) {
  if (!list.length) {
    return { count: 0, net: 0, wins: 0, losses: 0, win_rate: 0, avg_pnl: 0, stdev: 0 };
  }
  const pnls = list.map(t => t.net_pnl || 0);
  const net = pnls.reduce((s, x) => s + x, 0);
  const wins = pnls.filter(x => x > 0.005).length;
  const losses = pnls.filter(x => x < -0.005).length;
  const closed = wins + losses;
  const avg = net / list.length;
  const variance = pnls.reduce((s, x) => s + (x - avg) ** 2, 0) / list.length;
  return {
    count: list.length,
    net: r2(net),
    wins, losses,
    win_rate: closed ? wins / closed : 0,
    avg_pnl: r2(avg),
    stdev: r2(Math.sqrt(variance))
  };
}

// Lazy backfill: any SPX-root trade in the window without spx_at_entry gets
// resolved + persisted in the DB before aggregation. Self-healing for trades
// imported via the flat/executions paths (which skip SPX resolution) and for
// pre-PM2-restart inserts.
async function lazyBackfill(trades) {
  const need = trades.filter(t =>
    inScope(t.root) && (
      t.spx_at_entry == null ||
      (t.exit_dt && t.spx_at_exit == null)
    )
  );
  if (!need.length) return 0;
  const resolved = await resolveSpxForTrades(need);
  const upd = db.prepare(`UPDATE trades SET spx_at_entry = COALESCE(?, spx_at_entry), spx_at_exit = COALESCE(?, spx_at_exit) WHERE id = ?`);
  const tx = db.transaction((items) => {
    for (const t of items) {
      const r = resolved.get(t.id) || {};
      if (r.spx_at_entry == null && r.spx_at_exit == null) continue;
      upd.run(r.spx_at_entry ?? null, r.spx_at_exit ?? null, t.id);
      // Mutate in-place so this call's payload reflects the new values.
      if (r.spx_at_entry != null) t.spx_at_entry = r.spx_at_entry;
      if (r.spx_at_exit != null)  t.spx_at_exit  = r.spx_at_exit;
    }
  });
  tx(need);
  return need.length;
}

export async function buildStrikesPayload({ start, end } = {}) {
  const where = ['exit_dt IS NOT NULL'];
  const params = [];
  if (start) { where.push('substr(entry_dt,1,10) >= ?'); params.push(start); }
  if (end)   { where.push('substr(entry_dt,1,10) <= ?'); params.push(end); }
  const whereStr = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT * FROM trades ${whereStr} ORDER BY entry_dt`).all(...params);

  // Enrich for net_pnl etc.
  const execs = db.prepare(`SELECT * FROM executions ORDER BY dt`).all();
  const execByTrade = new Map();
  for (const e of execs) {
    if (!execByTrade.has(e.trade_id)) execByTrade.set(e.trade_id, []);
    execByTrade.get(e.trade_id).push(e);
  }
  const filteredExecs = new Map();
  for (const t of rows) filteredExecs.set(t.id, execByTrade.get(t.id) || []);
  const enriched = enrichTrades(rows, filteredExecs);
  // enrichTrades returns objects without spx_at_entry/exit — copy from raw rows.
  const rawById = new Map(rows.map(r => [r.id, r]));
  for (const t of enriched) {
    const raw = rawById.get(t.id);
    if (raw) {
      t.spx_at_entry = raw.spx_at_entry;
      t.spx_at_exit = raw.spx_at_exit;
    }
  }

  // Lazy fill any rows whose SPX is still null.
  let backfilled = 0;
  try { backfilled = await lazyBackfill(enriched); } catch { /* ignore */ }

  const inScopeTrades = enriched.filter(t => inScope(t.root));
  const outOfScopeCount = enriched.length - inScopeTrades.length;
  const missingSpxCount = inScopeTrades.filter(t => t.spx_at_entry == null).length;

  // Build per-trade analysis rows + scatter points.
  const tradeRows = [];
  const flowPairs = [];
  const scatterEntry = [];
  const scatterExit  = [];

  for (const t of inScopeTrades) {
    const dEntry = entryDistance(t);
    const dExit  = exitDistance(t);
    if (dEntry == null) continue;
    const row = {
      id: t.id,
      symbol: t.symbol,
      root: t.root,
      right: t.right,
      strike: t.strike,
      entry_dt: t.entry_dt,
      exit_dt: t.exit_dt,
      entry_price: t.entry_price,
      exit_price: t.exit_price,
      spx_at_entry: r2(t.spx_at_entry),
      spx_at_exit:  r2(t.spx_at_exit),
      entry_distance: r2(dEntry),
      exit_distance:  dExit == null ? null : r2(dExit),
      net_pnl: t.net_pnl,
      duration_min: t.duration_min,
      bucket_entry: bucketFor(dEntry).key,
      bucket_exit:  dExit == null ? null : bucketFor(dExit).key,
      crossed_itm:  dExit != null ? (dEntry >= 0 && dExit < 0) : null,
      drifted_more_otm: dExit != null ? (dEntry >= 0 && dExit > dEntry) : null
    };
    tradeRows.push(row);
    scatterEntry.push({ x: r2(dEntry), y: r2(t.net_pnl || 0), right: t.right, id: t.id });
    if (dExit != null) {
      scatterExit.push({ x: r2(dExit), y: r2(t.net_pnl || 0), right: t.right, id: t.id });
      flowPairs.push({ from: r2(dEntry), to: r2(dExit), pnl: r2(t.net_pnl || 0), right: t.right, id: t.id });
    }
  }

  // Distance-band aggregation (entry-bucketed)
  const buckets = BUCKETS.map(b => ({ ...b, hi: b.hi === Infinity ? null : b.hi, lo: b.lo === -Infinity ? null : b.lo, trades: [] }));
  const bucketByKey = new Map(buckets.map(b => [b.key, b]));
  for (const r of tradeRows) {
    bucketByKey.get(r.bucket_entry).trades.push(r);
  }
  const bucketStats = buckets.map(b => ({
    key: b.key, label: b.label, lo: b.lo, hi: b.hi,
    ...summarizeGroup(b.trades)
  }));

  // Crossed-ITM cohorts: each (state × outcome) combo
  // States: stayed_otm, crossed_itm, started_itm
  const cohorts = {
    stayed_otm:   { wins: [], losses: [] },
    crossed_itm:  { wins: [], losses: [] }, // started OTM, ended ITM
    drifted_otm:  { wins: [], losses: [] }, // started OTM, ended more OTM (didn't help)
    started_itm:  { wins: [], losses: [] }
  };
  for (const r of tradeRows) {
    if (r.exit_distance == null) continue;
    let state;
    if (r.entry_distance < 0) state = 'started_itm';
    else if (r.exit_distance < 0) state = 'crossed_itm';
    else if (r.exit_distance > r.entry_distance) state = 'drifted_otm';
    else state = 'stayed_otm';
    (r.net_pnl > 0.005 ? cohorts[state].wins : cohorts[state].losses).push(r);
  }
  const cohortStats = Object.entries(cohorts).map(([k, v]) => ({
    key: k,
    label: ({
      stayed_otm:  'Stayed OTM (or moved closer to ATM)',
      crossed_itm: 'Started OTM → finished ITM',
      drifted_otm: 'Started OTM → drifted further OTM',
      started_itm: 'Already ITM at entry'
    })[k],
    wins: v.wins.length,
    losses: v.losses.length,
    net_wins: r2(v.wins.reduce((s, x) => s + (x.net_pnl || 0), 0)),
    net_losses: r2(v.losses.reduce((s, x) => s + (x.net_pnl || 0), 0)),
    avg_win: v.wins.length ? r2(v.wins.reduce((s, x) => s + (x.net_pnl || 0), 0) / v.wins.length) : 0,
    avg_loss: v.losses.length ? r2(v.losses.reduce((s, x) => s + (x.net_pnl || 0), 0) / v.losses.length) : 0,
    win_rate: (v.wins.length + v.losses.length) ? v.wins.length / (v.wins.length + v.losses.length) : 0
  }));

  // Summary tiles
  const allPnl = tradeRows.map(t => t.net_pnl || 0);
  const allDist = tradeRows.map(t => t.entry_distance).filter(x => x != null);
  const summary = {
    in_scope: tradeRows.length,
    out_of_scope: outOfScopeCount,
    missing_spx: missingSpxCount,
    backfilled_this_request: backfilled,
    net_pnl: r2(allPnl.reduce((s, x) => s + x, 0)),
    avg_entry_distance: allDist.length ? r2(allDist.reduce((s, x) => s + x, 0) / allDist.length) : null,
    median_entry_distance: allDist.length ? r2([...allDist].sort((a, b) => a - b)[Math.floor(allDist.length / 2)]) : null,
    crossed_itm_count: tradeRows.filter(r => r.crossed_itm).length,
    crossed_itm_pct: tradeRows.length ? tradeRows.filter(r => r.crossed_itm).length / tradeRows.length : 0
  };

  // Available date range (so the page's pickers can clamp to actual data)
  const minMax = db.prepare(`SELECT MIN(substr(entry_dt,1,10)) AS mn, MAX(substr(entry_dt,1,10)) AS mx FROM trades WHERE exit_dt IS NOT NULL`).get();

  return {
    range: { start: start || null, end: end || null, available: minMax || null },
    buckets: bucketStats,
    cohorts: cohortStats,
    scatter_entry: scatterEntry,
    scatter_exit:  scatterExit,
    flow: flowPairs,
    trades: tradeRows,
    summary
  };
}
