// server/sessionReview.js
//
// Session Review — evaluates the EXECUTION QUALITY of a single trading DAY or a
// single WEEK, as opposed to doctor.js which grades long-run *decision* quality
// over 60+ days of history. The two are complementary:
//
//   Trade Doctor    → "Is my edge real and durable over time?"  (needs months)
//   Session Review  → "How well did I trade THIS day/week, vs my own normal?"
//
// Session Review intentionally drops the letter-grade / Sharpe / annualized
// machinery (meaningless on one session) and instead surfaces execution facts:
// give-back vs the session peak, behavioral flags (revenge sizing, overtrading,
// streaks), account-relative risk discipline, an intraday equity curve, and a
// "vs your trailing baseline" context strip computed from the FULL dataset
// (not the slice) so a single day still has something to be measured against.
//
// Pure functions; no DB / Express. Caller passes enriched trades in the pnl.js
// shape: { net_pnl, gross_pnl, entry_dt:'YYYY-MM-DDTHH:MM:SS', exit_dt,
// entry_cost, duration_min, symbol, commission }. Datetime convention matches
// the rest of the app: entry_dt/exit_dt are wall-clock in the user's local TZ
// (treated as CT for time-of-day bucketing); date portion via slice(0,10).

// ----------------------------------------------------------------------------
// CONFIG
// ----------------------------------------------------------------------------

const BASELINE_TRADING_DAYS = 20;   // "your normal" = trailing ~1 month of sessions
const MIN_BASELINE_TRADES   = 15;   // below this, the baseline strip is suppressed
const MIN_BASELINE_DAYS     = 3;
const OUTLIER_R_MULT        = 50;   // |net/R| above this = bad data, excluded
const PER_TRADE_GUARDRAIL_PCT = 0.05; // single-trade loss guardrail: 5% of account
const PER_DAY_GUARDRAIL_PCT   = 0.10; // daily net-loss guardrail: 10% of account
const REVENGE_SIZE_RATIO    = 1.25; // a post-loss trade ≥25% bigger = "sized up"
const OVERTRADE_RATIO       = 1.40; // trading ≥40% above baseline pace = flag
const GIVEBACK_WARN_PCT     = 0.30; // handing back ≥30% of session peak = flag
const BUCKET_TZ_LABEL       = 'CT';

// ----------------------------------------------------------------------------
// Small stats / date helpers (self-contained; doctor.js stays untouched)
// ----------------------------------------------------------------------------

const sum  = (a) => a.reduce((s, x) => s + x, 0);
const mean = (a) => (a.length ? sum(a) / a.length : null);

function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function profitFactor(pnls) {
  let gp = 0, gl = 0;
  for (const p of pnls) { if (p > 0) gp += p; else if (p < 0) gl += -p; }
  if (gl === 0) return gp > 0 ? Infinity : null;
  return gp / gl;
}

const dayKey = (t) => (t.entry_dt || '').slice(0, 10);

// Monday of the ISO week containing dateStr (returns 'YYYY-MM-DD').
function weekStartMonday(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();               // 0=Sun..6=Sat
  const offset = dow === 0 ? -6 : 1 - dow;  // shift back to Monday
  dt.setUTCDate(dt.getUTCDate() + offset);
  return dt.toISOString().slice(0, 10);
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function weekdayName(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return WEEKDAY[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

// Chronological sort key: realized PnL is banked at exit, so the intraday
// equity curve and streaks are ordered by exit_dt (falling back to entry_dt).
const realizedKey = (t) => (t.exit_dt || t.entry_dt || '');

// ----------------------------------------------------------------------------
// Aggregate stats for an arbitrary set of trades (used for focus + baseline)
// ----------------------------------------------------------------------------

function tradeStats(trades, rValue) {
  const pnls = trades.map(t => Number(t.net_pnl)).filter(Number.isFinite);
  const wins = pnls.filter(p => p > 0);
  const losses = pnls.filter(p => p < 0);
  const sizes = trades.map(t => Number(t.entry_cost)).filter(v => Number.isFinite(v) && v > 0);
  const days = new Set(trades.map(dayKey).filter(Boolean));
  const n = pnls.length;
  return {
    trades: n,
    days: days.size,
    net: sum(pnls),
    net_r: sum(pnls) / rValue,
    win_rate: n ? wins.length / n : null,
    winners: wins.length,
    losers: losses.length,
    avg_win: wins.length ? mean(wins) : null,
    avg_loss: losses.length ? mean(losses) : null,           // negative
    largest_win: wins.length ? Math.max(...wins) : null,
    largest_loss: losses.length ? Math.min(...losses) : null, // negative
    profit_factor: profitFactor(pnls),
    expectancy_r: n ? mean(pnls.map(p => p / rValue)) : null,
    avg_size: sizes.length ? mean(sizes) : null,
    max_size: sizes.length ? Math.max(...sizes) : null,
    trades_per_day: days.size ? n / days.size : null,
    fees: sum(trades.map(t => Math.abs(Number(t.commission) || 0)).filter(Number.isFinite)),
  };
}

// ----------------------------------------------------------------------------
// Intraday / intra-week realized-equity curve + give-back
// ----------------------------------------------------------------------------

// Day curve: one point per closed trade, ordered by realization (exit) time.
function buildDayCurve(focus) {
  const sorted = [...focus].sort((a, b) => realizedKey(a).localeCompare(realizedKey(b)));
  let cum = 0, peak = 0, peakT = null, maxAdverse = 0, maxGiveFromPeak = 0;
  const points = [];
  for (const t of sorted) {
    const pnl = Number(t.net_pnl) || 0;
    cum += pnl;
    if (cum > peak) { peak = cum; peakT = (t.exit_dt || '').slice(11, 16); }
    if (cum < maxAdverse) maxAdverse = cum;
    if (peak - cum > maxGiveFromPeak) maxGiveFromPeak = peak - cum;
    points.push({ t: (t.exit_dt || '').slice(11, 16), cum, pnl, symbol: t.symbol });
  }
  const close = cum;
  // Give-back % is only meaningful when you built a real gain and surrendered a
  // FRACTION of it (close still green). If the session peaked green then reversed
  // into the red it's a "round-trip", not a percentage give-back — flag it so the
  // note can say "peaked +$X then reversed to -$Y" instead of a nonsense >100%.
  const greenClose = close > 0 && peak > 0;
  return {
    mode: 'day',
    points,
    peak, peak_t: peakT, close,
    giveback_abs: peak - close,
    giveback_pct: greenClose ? (peak - close) / peak : null,
    round_tripped: peak > 0 && close <= 0,
    max_adverse: maxAdverse,
    max_give_from_peak: maxGiveFromPeak,
  };
}

// Week curve: one point per trading day (running cumulative across the week).
function buildWeekCurve(focus) {
  const byDay = new Map();
  for (const t of focus) {
    const d = dayKey(t);
    if (!d) continue;
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(t);
  }
  const dates = [...byDay.keys()].sort();
  let cum = 0, peak = 0, peakDate = null;
  const day_bars = [];
  for (const d of dates) {
    const dayTrades = byDay.get(d);
    const net = sum(dayTrades.map(t => Number(t.net_pnl) || 0));
    cum += net;
    if (cum > peak) { peak = cum; peakDate = d; }
    const wins = dayTrades.filter(t => Number(t.net_pnl) > 0).length;
    day_bars.push({
      date: d, weekday: weekdayName(d), net, cum,
      trades: dayTrades.length,
      win_rate: dayTrades.length ? wins / dayTrades.length : null,
    });
  }
  const close = cum;
  const greens = day_bars.filter(b => b.net > 0);
  const reds = day_bars.filter(b => b.net < 0);
  const best = day_bars.length ? day_bars.reduce((a, b) => b.net > a.net ? b : a) : null;
  const worst = day_bars.length ? day_bars.reduce((a, b) => b.net < a.net ? b : a) : null;
  const greenClose = close > 0 && peak > 0;
  return {
    mode: 'week',
    day_bars,
    peak, peak_date: peakDate, close,
    giveback_abs: peak - close,
    giveback_pct: greenClose ? (peak - close) / peak : null,
    round_tripped: peak > 0 && close <= 0,
    green_days: greens.length, red_days: reds.length,
    best_day: best, worst_day: worst,
  };
}

// ----------------------------------------------------------------------------
// Behavior / discipline
// ----------------------------------------------------------------------------

function buildBehavior(focus, baselineStats) {
  const sorted = [...focus].sort((a, b) => realizedKey(a).localeCompare(realizedKey(b)));

  // Streaks (chronological by realization).
  let winStreak = 0, lossStreak = 0, curW = 0, curL = 0;
  for (const t of sorted) {
    const p = Number(t.net_pnl) || 0;
    if (p > 0) { curW++; curL = 0; if (curW > winStreak) winStreak = curW; }
    else if (p < 0) { curL++; curW = 0; if (curL > lossStreak) lossStreak = curL; }
    else { curW = 0; curL = 0; }
  }

  // Revenge sizing — a trade entered right after a loss, sized materially bigger.
  let afterLoss = 0, sizedUp = 0;
  const sizeRatios = [];
  for (let i = 1; i < sorted.length; i++) {
    const prev = Number(sorted[i - 1].net_pnl) || 0;
    if (prev >= 0) continue;
    const prevSize = Number(sorted[i - 1].entry_cost);
    const size = Number(sorted[i].entry_cost);
    if (!(prevSize > 0) || !(size > 0)) continue;
    afterLoss++;
    const ratio = size / prevSize;
    sizeRatios.push(ratio);
    if (ratio >= REVENGE_SIZE_RATIO) sizedUp++;
  }
  // Did the biggest losers tend to follow a loss? (top-3 losers immediately after a loser)
  const lossersIdx = sorted
    .map((t, i) => ({ i, net: Number(t.net_pnl) || 0 }))
    .filter(x => x.net < 0)
    .sort((a, b) => a.net - b.net)
    .slice(0, 3);
  let bigLossAfterLoss = 0;
  for (const { i } of lossersIdx) {
    if (i > 0 && (Number(sorted[i - 1].net_pnl) || 0) < 0) bigLossAfterLoss++;
  }

  const revenge = {
    after_loss: afterLoss,
    sized_up: sizedUp,
    sized_up_pct: afterLoss ? sizedUp / afterLoss : null,
    avg_size_ratio_after_loss: sizeRatios.length ? mean(sizeRatios) : null,
    big_loss_after_loss: bigLossAfterLoss,
    flag: afterLoss >= 3 && (sizedUp / afterLoss) >= 0.5,
  };

  // Overtrading — pace vs your trailing baseline pace.
  const focusStats = tradeStats(focus, 1);
  const pace = focusStats.trades_per_day;
  const basePace = baselineStats?.available ? baselineStats.stats.trades_per_day : null;
  const overtrading = {
    pace, baseline_pace: basePace,
    ratio: (pace != null && basePace) ? pace / basePace : null,
    flag: (pace != null && basePace) ? (pace / basePace) >= OVERTRADE_RATIO : false,
  };

  return { win_streak: winStreak, loss_streak: lossStreak, revenge, overtrading };
}

// ----------------------------------------------------------------------------
// Account-relative risk discipline
// ----------------------------------------------------------------------------

function buildRisk(focus, rValue, accountSize) {
  const pnls = focus.map(t => Number(t.net_pnl)).filter(Number.isFinite);
  const losses = pnls.filter(p => p < 0);
  const wins = pnls.filter(p => p > 0);
  const sizes = focus.map(t => Number(t.entry_cost)).filter(v => Number.isFinite(v) && v > 0);

  const avgLoss = losses.length ? mean(losses) : null;       // negative
  const maxLoss = losses.length ? Math.min(...losses) : null; // negative
  const avgWin  = wins.length ? mean(wins) : null;

  // Worst single loser, for the callout.
  let worst = null;
  for (const t of focus) {
    const p = Number(t.net_pnl);
    if (!Number.isFinite(p) || p >= 0) continue;
    if (!worst || p < worst.net) {
      worst = {
        symbol: t.symbol, net: p,
        r: p / rValue,
        pct: accountSize ? p / accountSize : null,
        entry_t: (t.entry_dt || '').slice(11, 16),
        exit_t: (t.exit_dt || '').slice(11, 16),
      };
    }
  }

  const perTradeOver = accountSize
    ? losses.filter(p => Math.abs(p) / accountSize > PER_TRADE_GUARDRAIL_PCT).length
    : 0;

  // Per-day net loss vs the 10% daily guardrail. Group focus trades by trading
  // day; a "breach" is a day that CLOSED down more than 10% of account. (Close-
  // based, matching how a daily loss limit is judged after the fact.)
  const byDay = new Map();
  for (const t of focus) {
    const d = dayKey(t);
    if (!d) continue;
    const p = Number(t.net_pnl);
    if (!Number.isFinite(p)) continue;
    byDay.set(d, (byDay.get(d) || 0) + p);
  }
  const dayNets = [...byDay].map(([date, net]) => ({ date, net, pct: accountSize ? net / accountSize : null }));
  const worstDay = dayNets.length ? dayNets.reduce((a, b) => b.net < a.net ? b : a) : null;
  const perDayBreaches = accountSize
    ? dayNets.filter(d => d.net < 0 && Math.abs(d.net) / accountSize > PER_DAY_GUARDRAIL_PCT)
             .sort((a, b) => a.net - b.net)
    : [];

  return {
    account_size: accountSize || null,
    per_trade_guardrail_pct: PER_TRADE_GUARDRAIL_PCT,
    per_day_guardrail_pct: PER_DAY_GUARDRAIL_PCT,
    avg_loss_abs: avgLoss,
    max_loss_abs: maxLoss,
    avg_loss_r: avgLoss != null ? avgLoss / rValue : null,
    max_loss_r: maxLoss != null ? maxLoss / rValue : null,
    avg_loss_pct: (accountSize && avgLoss != null) ? avgLoss / accountSize : null,
    max_loss_pct: (accountSize && maxLoss != null) ? maxLoss / accountSize : null,
    avg_size_abs: sizes.length ? mean(sizes) : null,
    max_size_abs: sizes.length ? Math.max(...sizes) : null,
    avg_size_pct: (accountSize && sizes.length) ? mean(sizes) / accountSize : null,
    max_size_pct: (accountSize && sizes.length) ? Math.max(...sizes) / accountSize : null,
    largest_loss_vs_avg_win: (maxLoss != null && avgWin) ? Math.abs(maxLoss) / avgWin : null,
    per_trade_over_count: perTradeOver,
    per_day_breaches: perDayBreaches,
    worst_day: worstDay,
    worst_loss: worst,
    available_account: !!accountSize,
  };
}

// ----------------------------------------------------------------------------
// Time-of-day distribution + best/worst trade
// ----------------------------------------------------------------------------

function buildTiming(focus, rValue) {
  const buckets = new Map();
  const TS_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
  for (const t of focus) {
    if (!t.entry_dt || !TS_RE.test(t.entry_dt)) continue;
    const pnl = Number(t.net_pnl);
    if (!Number.isFinite(pnl)) continue;
    const hh = parseInt(t.entry_dt.slice(11, 13), 10);
    const mm = parseInt(t.entry_dt.slice(14, 16), 10);
    if (Number.isNaN(hh) || Number.isNaN(mm)) continue;
    const key = `${String(hh).padStart(2, '0')}:${mm < 30 ? '00' : '30'}`;
    const cur = buckets.get(key) || { net: 0, count: 0 };
    cur.net += pnl; cur.count += 1;
    buckets.set(key, cur);
  }
  const cells = [...buckets].sort((a, b) => a[0].localeCompare(b[0]))
    .map(([time, v]) => ({ time, net: v.net, count: v.count }));

  const mk = (t) => t ? {
    symbol: t.symbol, net: Number(t.net_pnl), r: Number(t.net_pnl) / rValue,
    entry_t: (t.entry_dt || '').slice(11, 16), exit_t: (t.exit_dt || '').slice(11, 16),
    duration_min: t.duration_min ?? null,
  } : null;
  const withPnl = focus.filter(t => Number.isFinite(Number(t.net_pnl)));
  const best  = withPnl.length ? withPnl.reduce((a, b) => Number(b.net_pnl) > Number(a.net_pnl) ? b : a) : null;
  const worst = withPnl.length ? withPnl.reduce((a, b) => Number(b.net_pnl) < Number(a.net_pnl) ? b : a) : null;

  return { cells: cells.length ? cells : null, tz_label: BUCKET_TZ_LABEL, best_trade: mk(best), worst_trade: mk(worst) };
}

// ----------------------------------------------------------------------------
// vs-baseline comparison strip
// ----------------------------------------------------------------------------

function buildVsBaseline(focusStats, baseline) {
  if (!baseline.available) {
    return { available: false, reason: baseline.reason, baseline_label: baseline.label, metrics: [] };
  }
  const b = baseline.stats;
  const f = focusStats;
  const rows = [
    { key: 'profit_factor', label: 'Profit factor',   period: f.profit_factor, baseline: b.profit_factor, better: 'high', fmt: 'pf' },
    { key: 'expectancy_r',  label: 'Expectancy / trade', period: f.expectancy_r, baseline: b.expectancy_r, better: 'high', fmt: 'r' },
    { key: 'win_rate',      label: 'Win rate',        period: f.win_rate,      baseline: b.win_rate,      better: 'high', fmt: 'pct' },
    { key: 'trades_per_day',label: 'Trades / day',    period: f.trades_per_day,baseline: b.trades_per_day,better: 'neutral', fmt: 'num1' },
    { key: 'avg_win',       label: 'Avg win',         period: f.avg_win,       baseline: b.avg_win,       better: 'high', fmt: 'money' },
    { key: 'avg_loss',      label: 'Avg loss',        period: f.avg_loss,      baseline: b.avg_loss,      better: 'high', fmt: 'money' }, // less-negative is better → 'high'
    { key: 'avg_size',      label: 'Avg position $',  period: f.avg_size,      baseline: b.avg_size,      better: 'neutral', fmt: 'money' },
  ];
  for (const row of rows) {
    const p = row.period, base = row.baseline;
    row.delta = (p != null && base != null && Number.isFinite(p) && Number.isFinite(base)) ? p - base : null;
    if (row.delta == null || row.better === 'neutral') { row.dir = 'flat'; }
    else if (Math.abs(row.delta) < 1e-9) { row.dir = 'flat'; }
    else { const up = row.delta > 0; row.dir = (row.better === 'high') === up ? 'good' : 'bad'; }
  }
  return { available: true, baseline_label: baseline.label, metrics: rows };
}

// ----------------------------------------------------------------------------
// Plain-language execution notes
// ----------------------------------------------------------------------------

function buildNotes({ scope, curve, behavior, risk, summary, rValue }) {
  const notes = [];
  const periodWord = scope === 'week' ? 'week' : 'day';

  const peakAt = curve.peak_t ? ` (~${curve.peak_t})` : (curve.peak_date ? ` (${curve.peak_date})` : '');
  if (curve.round_tripped && curve.peak >= rValue) {
    notes.push({ type: 'bad', text:
      `Round-trip: the ${periodWord} peaked at +$${Math.round(curve.peak).toLocaleString()}${peakAt} `
      + `then reversed all the way to $${Math.round(curve.close).toLocaleString()}. A green ${periodWord} turned red — `
      + `the discipline gap is not stopping once the gain evaporated.` });
  } else if (curve.giveback_pct != null && curve.giveback_pct >= GIVEBACK_WARN_PCT && curve.peak > 0) {
    notes.push({ type: 'warn', text:
      `You handed back ${Math.round(curve.giveback_pct * 100)}% of the ${periodWord}'s peak — `
      + `peaked at $${Math.round(curve.peak).toLocaleString()}${peakAt} `
      + `and closed at $${Math.round(curve.close).toLocaleString()}. Consider locking in / sizing down after the first run-up.` });
  }

  if (behavior.revenge.flag) {
    notes.push({ type: 'bad', text:
      `Possible revenge sizing: ${behavior.revenge.sized_up} of ${behavior.revenge.after_loss} trades taken right after a loss `
      + `were ≥25% bigger than the trade that just lost (avg ${behavior.revenge.avg_size_ratio_after_loss.toFixed(2)}×). `
      + `Size shouldn't increase because you're down.` });
  }

  if (behavior.overtrading.flag) {
    notes.push({ type: 'warn', text:
      `Overtrading: ${behavior.overtrading.pace.toFixed(1)} trades/day this ${periodWord} vs your `
      + `${behavior.overtrading.baseline_pace.toFixed(1)}/day norm (${Math.round(behavior.overtrading.ratio * 100)}% of pace).` });
  }

  // Daily guardrail breach is the more serious flag — surface it first.
  if (risk.available_account && risk.per_day_breaches.length) {
    const pdg = Math.round(risk.per_day_guardrail_pct * 100);
    if (scope === 'day') {
      const b = risk.per_day_breaches[0];
      notes.push({ type: 'bad', text:
        `Daily loss limit blown: the day closed down ${(Math.abs(b.pct) * 100).toFixed(1)}% of account, past your ${pdg}%-per-day guardrail. `
        + `This is the day to have walked away from.` });
    } else {
      const days = risk.per_day_breaches.map(b => `${b.date} (${(Math.abs(b.pct) * 100).toFixed(1)}%)`).join(', ');
      notes.push({ type: 'bad', text:
        `${risk.per_day_breaches.length} day${risk.per_day_breaches.length === 1 ? '' : 's'} blew past your ${pdg}%-per-day loss guardrail: ${days}.` });
    }
  }

  if (risk.available_account && risk.per_trade_over_count > 0) {
    notes.push({ type: 'bad', text:
      `${risk.per_trade_over_count} loss${risk.per_trade_over_count === 1 ? '' : 'es'} exceeded your ${Math.round(risk.per_trade_guardrail_pct * 100)}%-of-account per-trade guardrail`
      + `${risk.max_loss_pct != null ? ` (worst was ${(Math.abs(risk.max_loss_pct) * 100).toFixed(1)}% of account)` : ''}.` });
  } else if (risk.max_loss_r != null && risk.max_loss_r < -3) {
    notes.push({ type: 'warn', text:
      `Your worst loss was ${risk.max_loss_r.toFixed(1)}R — larger than a single planned risk unit. Check the stop on that trade.` });
  }

  // Positive note when the session was clean.
  const clean = (curve.giveback_pct == null || curve.giveback_pct < 0.15)
    && !behavior.revenge.flag && !behavior.overtrading.flag
    && (!risk.available_account || (risk.per_trade_over_count === 0 && risk.per_day_breaches.length === 0));
  if (clean && summary.net > 0) {
    notes.push({ type: 'good', text:
      `Clean ${periodWord}: green, minimal give-back, sizing and pace in line with your norm. This is the pattern to repeat.` });
  } else if (clean && summary.net <= 0) {
    notes.push({ type: 'info', text:
      `Disciplined ${periodWord} despite the red — give-back, sizing, and pace were all controlled. A losing ${periodWord} traded well is still a good ${periodWord}.` });
  }

  return notes;
}

// ----------------------------------------------------------------------------
// Public entry point
// ----------------------------------------------------------------------------

export function computeSessionReview(trades, { rValue, accountSize, scope, date } = {}) {
  if (!Number.isFinite(rValue) || rValue <= 0) return { error: 'rValue must be a positive number' };
  scope = scope === 'week' ? 'week' : 'day';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return { error: 'date must be YYYY-MM-DD' };

  // Closed round-trips only; same invariant as the legacy dashboards + doctor.
  let closed = trades.filter(t => t.net_pnl != null && t.exit_dt);

  // Outlier hygiene (mirror doctor.js): exclude implausible single trades.
  const excluded = [];
  closed = closed.filter(t => {
    const r = Math.abs(Number(t.net_pnl) / rValue);
    if (Number.isFinite(r) && r > OUTLIER_R_MULT) {
      excluded.push({ id: t.id, symbol: t.symbol, entry_dt: t.entry_dt, net_pnl: Number(t.net_pnl), r_multiple: Number(t.net_pnl) / rValue });
      return false;
    }
    return true;
  });

  // Resolve the focus window.
  let periodStart, periodEnd, periodLabel;
  if (scope === 'day') {
    periodStart = periodEnd = date;
    periodLabel = `${weekdayName(date)} ${date}`;
  } else {
    periodStart = weekStartMonday(date);
    periodEnd = addDays(periodStart, 6);
    periodLabel = `Week of ${periodStart}`;
  }

  const focus = closed.filter(t => {
    const k = dayKey(t);
    return k && k >= periodStart && k <= periodEnd;
  });

  // Baseline = trailing N trading days strictly BEFORE the focus window, drawn
  // from the full dataset (NOT the slice) so a single day still has a "normal"
  // to be measured against.
  const priorDates = [...new Set(closed.map(dayKey).filter(d => d && d < periodStart))].sort();
  const baselineDates = new Set(priorDates.slice(-BASELINE_TRADING_DAYS));
  const baselineTrades = closed.filter(t => baselineDates.has(dayKey(t)));
  const baselineAvailable = baselineTrades.length >= MIN_BASELINE_TRADES && baselineDates.size >= MIN_BASELINE_DAYS;
  const bDatesSorted = [...baselineDates].sort();
  const baseline = {
    available: baselineAvailable,
    reason: baselineAvailable ? null
      : `Only ${baselineTrades.length} trade${baselineTrades.length === 1 ? '' : 's'} across ${baselineDates.size} prior day${baselineDates.size === 1 ? '' : 's'} — need ≥${MIN_BASELINE_TRADES} trades / ${MIN_BASELINE_DAYS} days for a baseline`,
    label: baselineAvailable ? `trailing ${baselineDates.size} sessions (${bDatesSorted[0]} → ${bDatesSorted[bDatesSorted.length - 1]})` : 'no baseline yet',
    stats: baselineAvailable ? tradeStats(baselineTrades, rValue) : null,
  };

  const inputs = { rValue, accountSize: accountSize || null, scope, date };

  if (!focus.length) {
    return {
      inputs, empty: true,
      period: { scope, start: periodStart, end: periodEnd, label: periodLabel, trading_days: 0 },
      baseline: { available: baseline.available, label: baseline.label, reason: baseline.reason },
      excluded_outliers: excluded,
    };
  }

  const focusStats = tradeStats(focus, rValue);
  const curve = scope === 'day' ? buildDayCurve(focus) : buildWeekCurve(focus);
  const behavior = buildBehavior(focus, baseline);
  const risk = buildRisk(focus, rValue, accountSize);
  const timing = buildTiming(focus, rValue);
  const vs_baseline = buildVsBaseline(focusStats, baseline);

  const tradingDays = new Set(focus.map(dayKey)).size;
  const summary = {
    ...focusStats,
    scope,
    trading_days: tradingDays,
    gross: sum(focus.map(t => Number(t.gross_pnl) || 0)),
    median_hold_min: median(focus.map(t => t.duration_min).filter(v => Number.isFinite(v))),
  };

  const notes = buildNotes({ scope, curve, behavior, risk, summary, rValue });

  return {
    inputs,
    empty: false,
    period: {
      scope, start: periodStart, end: periodEnd, label: periodLabel,
      trading_days: tradingDays,
      first_trade_date: [...new Set(focus.map(dayKey))].sort()[0],
    },
    baseline: { available: baseline.available, label: baseline.label, reason: baseline.reason },
    summary,
    curve,
    behavior,
    risk,
    vs_baseline,
    timing,
    notes,
    excluded_outliers: excluded,
  };
}
