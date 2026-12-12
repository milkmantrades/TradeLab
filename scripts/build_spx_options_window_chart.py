#!/usr/bin/env python3
"""Build the SPX 1m + selected SPXW option-strike line chart payload/page."""
import json
import sqlite3
from datetime import datetime
from pathlib import Path

DB = Path('/root/tradelab/data/massive_spx_0dte_minute_bars_20260529_1100_1200_ct.sqlite')
PUBLIC = Path('/root/tradelab-v2/public')
OUT_DATA = PUBLIC / 'data' / 'spx-options-window' / '2026-05-29_1100-1200_ct.json'
OUT_PAGE = PUBLIC / 'charts' / 'spx-options-window' / 'index.html'
START_CT = '2026-05-29T11:00:00-05:00'
END_CT = '2026-05-29T12:00:00-05:00'
STRIKES = [7570, 7575, 7580, 7585, 7590, 7595, 7600, 7605, 7610]

HTML = r'''<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SPX 1m + SPXW Strike Lines — 2026-05-29</title>
  <script src="https://unpkg.com/lightweight-charts@4.2.3/dist/lightweight-charts.standalone.production.js"></script>
  <style>
    :root { color-scheme: dark; --bg:#05070d; --panel:#0b1020; --ink:#e5edf7; --muted:#93a4b8; --grid:#1d2940; --accent:#38bdf8; }
    * { box-sizing: border-box; }
    body { margin:0; background:linear-gradient(180deg,#05070d,#090d18); color:var(--ink); font-family: Inter, ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif; }
    .wrap { max-width: 1500px; margin:0 auto; padding:10px; }
    header { display:flex; gap:10px; align-items:flex-end; justify-content:space-between; flex-wrap:wrap; margin-bottom:8px; }
    h1 { margin:0; font-size: clamp(18px, 3vw, 32px); letter-spacing:-0.03em; }
    .sub { color:var(--muted); margin-top:4px; font-size:13px; }
    .controls { display:flex; flex-wrap:wrap; align-items:center; gap:8px; background:rgba(11,16,32,.75); padding:8px 10px; border:1px solid #1f2a44; border-radius:14px; }
    button { cursor:pointer; color:#dbeafe; background:#111827; border:1px solid #334155; padding:7px 10px; border-radius:999px; font-weight:800; }
    button.active { background:#0e7490; border-color:#67e8f9; color:#fff; }
    input[type="time"] { color:#e5edf7; background:#111827; border:1px solid #334155; border-radius:10px; padding:7px 8px; font-weight:800; }
    .hint { color:var(--muted); font-size:12px; }
    .grid { display:grid; grid-template-rows: minmax(440px, 56vh) minmax(360px, 40vh); gap:10px; }
    .card { background:rgba(11,16,32,.92); border:1px solid #1f2a44; border-radius:18px; padding:10px; box-shadow: 0 20px 70px rgba(0,0,0,.35); min-height:0; }
    .card-title { display:flex; justify-content:space-between; gap:8px; align-items:baseline; margin:0 0 8px; color:#cbd5e1; font-size:14px; font-weight:800; }
    .chart { width:100%; height:calc(100% - 34px); min-height:260px; touch-action:none; overscroll-behavior:contain; }
    #legend { display:flex; flex-wrap:wrap; gap:7px; align-items:center; font-size:12px; touch-action:manipulation; }
    .chip { display:inline-flex; align-items:center; gap:5px; white-space:nowrap; color:#cbd5e1; padding:3px 6px; border:1px solid #24324f; border-radius:999px; background:#0f172a; cursor:pointer; user-select:none; }
    .chip input { margin:0; accent-color:#38bdf8; }
    .chip.off { opacity:.38; text-decoration:line-through; }
    .swatch { width:14px; height:3px; border-radius:3px; display:inline-block; }
    .status { color:#94a3b8; font-size:12px; }
    @media (max-width: 700px) {
      .wrap { padding:6px; }
      header { gap:6px; margin-bottom:6px; }
      h1 { font-size:18px; }
      .sub { font-size:11px; }
      .controls { width:100%; gap:6px; padding:6px; }
      button { padding:6px 8px; font-size:12px; }
      .grid { grid-template-rows: calc((100vh - 152px) * .54) calc((100vh - 152px) * .46); gap:6px; min-height:760px; }
      .card { padding:7px; border-radius:12px; }
      .card-title { font-size:12px; margin-bottom:5px; flex-wrap:wrap; }
      .chart { height:calc(100% - 28px); min-height:280px; }
      #legend { gap:4px; font-size:11px; }
      .chip { padding:2px 5px; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>SPX 1-minute candles + SPXW strike prices</h1>
        <div class="sub" id="subtitle">Loading…</div>
      </div>
      <div class="controls">
        <span class="hint">Option pane:</span>
        <button id="rawBtn" data-mode="raw">Raw $</button>
        <button id="indexedBtn" data-mode="indexed">Indexed</button>
        <span class="hint">Index from:</span>
        <input id="entryTime" type="time" min="11:00" max="12:00" step="60" value="11:00" />
        <button id="entryBtn">Apply</button>
        <span class="status" id="status"></span>
      </div>
    </header>
    <div class="grid">
      <section class="card">
        <div class="card-title"><span>SPX cash-index candles — 1m</span><span>I:SPX · CT</span></div>
        <div id="priceChart" class="chart"></div>
      </section>
      <section class="card">
        <div class="card-title"><span id="lineTitle">SPXW 0DTE call strikes — raw option prices</span><div id="legend"></div></div>
        <div id="optionChart" class="chart"></div>
      </section>
    </div>
  </div>
<script>
const DATA_URL = '/data/spx-options-window/2026-05-29_1100-1200_ct.json';
const qs = new URLSearchParams(location.search);
let mode = qs.get('mode') === 'indexed' ? 'indexed' : 'raw';
let entryTime = /^\d{2}:\d{2}$/.test(qs.get('entry') || '') ? qs.get('entry') : '11:00';
const hidden = new Set((qs.get('hide') || '').split(',').filter(Boolean));
const colors = ['#22c55e', '#84cc16', '#38bdf8', '#06b6d4', '#a78bfa', '#f59e0b', '#fb7185', '#f43f5e', '#facc15'];
let payload, priceChart, optionChart, candleSeries, optionSeries = [];
window.__chartState = { ready:false, rows:0, spxBars:0, options:0, visibleOptions:0, mode, entryTime, errors:[] };
window.addEventListener('error', e => window.__chartState.errors.push(String(e.message || e.error || e)));

function toUnixSeconds(iso) { return Math.floor(new Date(iso).getTime() / 1000); }
function fmt(v, digits=2) { return Number.isFinite(v) ? v.toFixed(digits) : '—'; }
function rowHHMM(row) { return ctTimeLabel(toUnixSeconds(row.timestamp_ct)); }
function getBaseRow(opt) {
  let base = opt.rows.find(r => rowHHMM(r) === entryTime);
  if (!base) {
    base = opt.rows.find(r => rowHHMM(r) > entryTime) || opt.rows[0];
  }
  return base;
}
function updateUrl() {
  const p = new URLSearchParams();
  p.set('mode', mode);
  p.set('entry', entryTime);
  if (hidden.size) p.set('hide', Array.from(hidden).sort().join(','));
  history.replaceState(null, '', '?' + p.toString());
}
function setActive() {
  rawBtn.classList.toggle('active', mode === 'raw');
  indexedBtn.classList.toggle('active', mode === 'indexed');
  entryTimeEl.value = entryTime;
  const visible = payload ? payload.options.filter(o => !hidden.has(o.label)).length : 0;
  status.textContent = mode === 'indexed'
    ? `${visible} visible · each strike = 100 at ${entryTime} CT`
    : `${visible} visible · premiums shown in dollars`;
  lineTitle.textContent = mode === 'indexed'
    ? `SPXW 0DTE call strikes — indexed to ${entryTime} CT`
    : 'SPXW 0DTE call strikes — raw option prices';
}
function chartOpts(height) {
  return {
    height,
    layout: { background: { color: '#0b1020' }, textColor: '#cbd5e1', fontSize: 12 },
    grid: { vertLines: { color: '#1d2940' }, horzLines: { color: '#1d2940' } },
    rightPriceScale: { borderColor: '#334155', scaleMargins: { top: 0.06, bottom: 0.10 } },
    timeScale: {
      borderColor: '#334155', timeVisible: true, secondsVisible: false, rightOffset: 2, barSpacing: 12,
      tickMarkFormatter: (time) => ctTimeLabel(time)
    },
    localization: { timeFormatter: (time) => ctTimeLabel(time) + ' CT' },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
    handleScale: { axisPressedMouseMove: false, mouseWheel: false, pinch: true },
    kineticScroll: { mouse: true, touch: true }
  };
}
function ctTimeLabel(time) {
  const sec = typeof time === 'number' ? time : (time.timestamp || 0);
  return new Intl.DateTimeFormat('en-US', { timeZone:'America/Chicago', hour:'2-digit', minute:'2-digit', hour12:false }).format(new Date(sec * 1000));
}
function renderLegend() {
  legend.innerHTML = '';
  payload.options.forEach((opt, i) => {
    const label = document.createElement('label');
    label.className = 'chip' + (hidden.has(opt.label) ? ' off' : '');
    label.innerHTML = `<input type="checkbox" ${hidden.has(opt.label) ? '' : 'checked'} data-label="${opt.label}"><span class="swatch" style="background:${colors[i % colors.length]}"></span>${opt.label}`;
    label.querySelector('input').onchange = (e) => {
      if (e.target.checked) hidden.delete(opt.label); else hidden.add(opt.label);
      updateUrl(); renderOptions({preserveRange:true}); renderLegend(); setActive();
    };
    legend.appendChild(label);
  });
}
function renderOptions({preserveRange=false} = {}) {
  const previousRange = preserveRange ? optionChart.timeScale().getVisibleRange() : null;
  optionSeries.forEach(s => optionChart.removeSeries(s));
  optionSeries = [];
  payload.options.forEach((opt, i) => {
    if (hidden.has(opt.label)) return;
    const s = optionChart.addLineSeries({ color: colors[i % colors.length], lineWidth: 2, priceLineVisible:false, lastValueVisible:true, title: opt.label });
    const baseRow = getBaseRow(opt);
    const base = baseRow ? baseRow.close : null;
    const data = opt.rows.map(r => {
      const time = toUnixSeconds(r.timestamp_ct);
      if (mode === 'indexed' && rowHHMM(r) < entryTime) return { time };
      const value = mode === 'indexed' ? (r.close / base) * 100 : r.close;
      return Number.isFinite(value) ? { time, value } : { time };
    });
    s.setData(data);
    optionSeries.push(s);
  });
  optionChart.priceScale('right').applyOptions({ autoScale: true, mode: LightweightCharts.PriceScaleMode.Normal });
  if (previousRange) optionChart.timeScale().setVisibleRange(previousRange);
  if (window.__chartState) window.__chartState.visibleOptions = optionSeries.length;
}
function renderAll() {
  const priceEl = document.getElementById('priceChart');
  const optEl = document.getElementById('optionChart');
  priceChart = LightweightCharts.createChart(priceEl, chartOpts(priceEl.clientHeight));
  optionChart = LightweightCharts.createChart(optEl, chartOpts(optEl.clientHeight));
  candleSeries = priceChart.addCandlestickSeries({ upColor:'#22c55e', downColor:'#ef4444', wickUpColor:'#86efac', wickDownColor:'#fca5a5', borderVisible:false });
  candleSeries.setData(payload.spx_1m.map(r => ({ time: toUnixSeconds(r.timestamp_ct), open:r.open, high:r.high, low:r.low, close:r.close })));
  priceChart.timeScale().fitContent();
  renderOptions();
  optionChart.timeScale().fitContent();
  renderLegend();
  subtitle.textContent = `${payload.date} · ${payload.window_ct} · SPX source ${payload.data_symbol} · ${payload.spx_1m.length} 1m SPX candles · ${payload.options.length} call strikes`;
  setActive();
  let syncing = false;
  let pendingSync = null;
  function rangesEqual(a, b) {
    return !!a && !!b && Math.abs(a.from - b.from) < 0.001 && Math.abs(a.to - b.to) < 0.001;
  }
  const sync = (source, target) => source.timeScale().subscribeVisibleTimeRangeChange(r => {
    if (!r || syncing) return;
    cancelAnimationFrame(pendingSync);
    pendingSync = requestAnimationFrame(() => {
      const current = target.timeScale().getVisibleRange();
      if (rangesEqual(current, r)) return;
      syncing = true;
      try { target.timeScale().setVisibleRange(r); } finally { requestAnimationFrame(() => { syncing = false; }); }
    });
  });
  sync(priceChart, optionChart); sync(optionChart, priceChart);
  const resize = () => {
    priceChart.applyOptions({ width: priceEl.clientWidth, height: priceEl.clientHeight });
    optionChart.applyOptions({ width: optEl.clientWidth, height: optEl.clientHeight });
  };
  window.addEventListener('resize', resize); resize();
  window.__chartState = { ready:true, rows: payload.minute_rows_total, spxBars: payload.spx_1m.length, options: payload.options.length, visibleOptions: optionSeries.length, mode, entryTime, errors:[] };
  window.__tradelabTest = {
    getState: () => window.__chartState,
    setIndexed: (t='11:30') => { mode='indexed'; entryTime=t; updateUrl(); setActive(); renderOptions({preserveRange:true}); return window.__chartState = {...window.__chartState, mode, entryTime, visibleOptions: optionSeries.length}; },
    hideStrike: (label) => { hidden.add(label); updateUrl(); renderOptions({preserveRange:true}); renderLegend(); setActive(); return optionSeries.length; }
  };
}
const entryTimeEl = document.getElementById('entryTime');
entryTimeEl.value = entryTime;
rawBtn.onclick = () => { mode='raw'; updateUrl(); setActive(); renderOptions({preserveRange:true}); window.__chartState.mode = mode; };
indexedBtn.onclick = () => { mode='indexed'; entryTime = entryTimeEl.value || '11:00'; updateUrl(); setActive(); renderOptions({preserveRange:true}); window.__chartState.mode = mode; window.__chartState.entryTime = entryTime; };
entryBtn.onclick = () => { entryTime = entryTimeEl.value || '11:00'; mode='indexed'; updateUrl(); setActive(); renderOptions({preserveRange:true}); window.__chartState.mode = mode; window.__chartState.entryTime = entryTime; };
entryTimeEl.onchange = () => { entryTime = entryTimeEl.value || '11:00'; if (mode === 'indexed') { updateUrl(); setActive(); renderOptions({preserveRange:true}); window.__chartState.entryTime = entryTime; } };
fetch(DATA_URL, { cache:'no-store' }).then(r => r.json()).then(j => { payload = j; renderAll(); }).catch(e => { document.body.insertAdjacentHTML('afterbegin', `<pre>${String(e)}</pre>`); throw e; });
</script>
</body>
</html>
'''


def main():
    if not DB.exists():
        raise SystemExit(f'Missing DB: {DB}')
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    rows = [dict(r) for r in con.execute("""
        SELECT source_ticker, symbol, instrument_type, strike, option_type,
               timestamp_ct, timestamp_utc, open, high, low, close, volume, vwap, transactions
        FROM minute_bars
        WHERE timestamp_ct >= ? AND timestamp_ct <= ?
        ORDER BY source_ticker, epoch_ms
    """, (START_CT, END_CT))]
    spx_rows = [r for r in rows if r['source_ticker'] == 'I:SPX']
    spx_1m = [{
        'timestamp_ct': r['timestamp_ct'],
        'timestamp_utc': r['timestamp_utc'],
        'open': r['open'], 'high': r['high'], 'low': r['low'], 'close': r['close'],
    } for r in spx_rows]
    option_tickers = [f'O:SPXW260529C{strike * 1000:08d}' for strike in STRIKES]
    options = []
    for ticker in option_tickers:
        opt_rows = [r for r in rows if r['source_ticker'] == ticker]
        if not opt_rows:
            raise SystemExit(f'Missing option rows for {ticker}')
        strike = int(opt_rows[0]['strike'])
        options.append({
            'ticker': ticker,
            'label': f'{strike}C',
            'strike': strike,
            'option_type': 'call',
            'rows': [{
                'timestamp_ct': r['timestamp_ct'],
                'timestamp_utc': r['timestamp_utc'],
                'open': r['open'], 'high': r['high'], 'low': r['low'], 'close': r['close'],
                'volume': r['volume'], 'vwap': r['vwap'], 'transactions': r['transactions'],
            } for r in opt_rows],
            'raw_start': opt_rows[0]['close'],
            'raw_end': opt_rows[-1]['close'],
            'indexed_end': round((opt_rows[-1]['close'] / opt_rows[0]['close']) * 100, 4),
        })
    payload = {
        'title': 'SPX 1-minute candles + selected SPXW strike lines',
        'date': '2026-05-29',
        'window_ct': '11:00–12:00 America/Chicago',
        'data_symbol': 'I:SPX',
        'source_note': 'True SPX cash-index candles from Massive I:SPX; SPXW option premiums from Massive 1-minute option aggregates.',
        'spx_1m': spx_1m,
        'options': options,
        'minute_rows_total': len(rows),
        'notes': [
            'SPX candles use 1-minute I:SPX rows from 11:00 through 12:00 CT.',
            'Option strike lines use 1-minute close values from 11:00 through 12:00 CT.',
            'Indexed mode normalizes each visible strike to 100 at the selected entry time; rows before that entry time are hidden in indexed mode.'
        ],
    }
    OUT_DATA.parent.mkdir(parents=True, exist_ok=True)
    OUT_PAGE.parent.mkdir(parents=True, exist_ok=True)
    OUT_DATA.write_text(json.dumps(payload, indent=2))
    OUT_PAGE.write_text(HTML)
    print(json.dumps({
        'page': str(OUT_PAGE),
        'data': str(OUT_DATA),
        'spx_1m_bars': len(spx_1m),
        'options': [{'ticker': o['ticker'], 'rows': len(o['rows']), 'start': o['raw_start'], 'end': o['raw_end'], 'indexed_end': o['indexed_end']} for o in options],
    }, indent=2))

if __name__ == '__main__':
    main()
