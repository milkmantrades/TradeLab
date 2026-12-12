// Resolve SPX cash-index price at the minute a trade was opened or closed.
//
// Inputs are wall-clock CT strings like "2026-05-08 09:30:00" or
// "2026-05-08T09:30:00" — the format the importer writes to trades.entry_dt /
// trades.exit_dt. We convert to UTC epoch, look up the matching 1m candle in
// the chartData cache (fetching if absent), and return a price.
//
// For an entry-side lookup we use the candle's CLOSE (price by end of the
// minute the trade occurred in). For an exit-side lookup we use the next
// minute's OPEN — a slight conservative bias acknowledging that the trade
// happened somewhere inside that uncertain intra-minute window. The 5/10-pt
// distance buckets the Strikes dashboard cares about are wider than typical
// intra-minute SPX drift (<1 pt), so this approximation is safe.

import { getCandles } from './chartData.js';

// CT wall-clock string -> UTC epoch seconds. Robust across DST by trying both
// offsets and picking the one that round-trips through the CT formatter.
export function ctWallClockToEpochSec(s) {
  if (!s) return null;
  const iso = String(s).replace(' ', 'T').replace(/Z$/, '');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso)) return null;
  const padded = iso.length === 16 ? iso + ':00' : iso;
  for (const offMin of [300, 360]) { // CDT (-5h), CST (-6h)
    const guessMs = Date.parse(padded + 'Z') + offMin * 60 * 1000;
    if (Number.isNaN(guessMs)) continue;
    const d = new Date(guessMs);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Chicago', hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit'
    }).formatToParts(d).reduce((a, p) => (a[p.type] = p.value, a), {});
    if (parts.hour === '24') parts.hour = '00';
    const back = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
    if (back === padded) return Math.floor(guessMs / 1000);
  }
  // Fall back to CDT — covers nearly all trading sessions; only ambiguous
  // during the spring-forward gap-hour, which the market is closed for anyway.
  return Math.floor((Date.parse(padded + 'Z') + 300 * 60 * 1000) / 1000);
}

// Trading-session date (ET) for the candle cache filename.
function etDateFromEpochSec(epochSec) {
  const d = new Date(epochSec * 1000);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(d).reduce((a, p) => (a[p.type] = p.value, a), {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// Binary search for the candle whose minute bucket contains epochSec, falling
// back to the nearest preceding minute (gap/halt). Candle rows are minute-
// aligned UTC unix-seconds.
function findCandle(rows, epochSec) {
  if (!rows || !rows.length) return null;
  let lo = 0, hi = rows.length - 1, ans = null;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (rows[m].time <= epochSec) { ans = rows[m]; lo = m + 1; }
    else hi = m - 1;
  }
  return ans;
}

// Cache the resolved intraday array per ET-date for the duration of a single
// resolve-many call so we don't read the same file from disk for every trade.
function makeDateCache() {
  const m = new Map();
  return async (dateISO) => {
    if (m.has(dateISO)) return m.get(dateISO);
    let candles = null;
    try {
      const { intraday } = await getCandles(dateISO);
      candles = intraday || [];
    } catch {
      candles = null; // Massive miss / no key / future date — leave NULL on row
    }
    m.set(dateISO, candles);
    return candles;
  };
}

// Resolve a single (dt, side) pair. side ∈ {'entry','exit'}.
// Returns the SPX price, or null if the candle is unavailable.
export async function resolveSpxAt(dtString, side, candleLoader = null) {
  const epoch = ctWallClockToEpochSec(dtString);
  if (epoch == null) return null;
  const etDate = etDateFromEpochSec(epoch);
  const load = candleLoader || makeDateCache();
  const rows = await load(etDate);
  if (!rows || !rows.length) return null;
  const candle = findCandle(rows, epoch);
  if (!candle) return null;
  if (side === 'exit') {
    // Prefer the NEXT minute's open if it exists; otherwise this minute's close.
    const i = rows.indexOf(candle);
    const next = i >= 0 && i + 1 < rows.length ? rows[i + 1] : null;
    return next ? next.open : candle.close;
  }
  return candle.close;
}

// Resolve a batch of trades. Returns Map<tradeId, {spx_at_entry, spx_at_exit}>.
// Trades sharing the same ET-date share a single candle-file read.
export async function resolveSpxForTrades(trades) {
  const load = makeDateCache();
  const out = new Map();
  for (const t of trades) {
    const entry = t.entry_dt ? await resolveSpxAt(t.entry_dt, 'entry', load) : null;
    const exit  = t.exit_dt  ? await resolveSpxAt(t.exit_dt,  'exit',  load) : null;
    out.set(t.id, { spx_at_entry: entry, spx_at_exit: exit });
  }
  return out;
}
