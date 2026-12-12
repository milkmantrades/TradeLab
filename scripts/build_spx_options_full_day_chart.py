#!/usr/bin/env python3
"""Build full-day SPX 1m + SPXW call/put strike dashboard."""
import json
import sqlite3
from pathlib import Path

DB = Path('/root/tradelab/data/massive_spxw_full_day_20260529_7560_7610_cp.sqlite')
PUBLIC = Path('/root/tradelab-v2/public')
OUT_DATA = PUBLIC / 'data' / 'spx-options-full-day' / '2026-05-29_full-rth_7560-7610_cp.json'
OUT_PAGE = PUBLIC / 'charts' / 'spx-options-full-day' / 'index.html'
START_CT = '2026-05-29T08:30:00-05:00'
END_CT = '2026-05-29T15:00:00-05:00'
STRIKES = list(range(7560, 7611, 5))

HTML = r'''<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>SPXW Full-Day 1m Option Prices — 2026-05-29</title>
  <script src="https://unpkg.com/lightweight-charts@4.2.3/dist/lightweight-charts.standalone.production.js"></script>
  <style>
    :root { color-scheme: dark; --bg:#05070d; --panel:#0b1020; --ink:#e5edf7; --muted:#93a4b8; --grid:#1d2940; --accent:#38bdf8; }
    * { box-sizing: border-box; }
    body { margin:0; background:linear-gradient(180deg,#05070d,#090d18); color:var(--ink); font-family: Inter, ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif; }
    .wrap { max-width:1600px; margin:0 auto; padding:10px; }
    header { display:flex; gap:10px; align-items:flex-end; justify-content:space-between; flex-wrap:wrap; margin-bottom:8px; }
    h1 { margin:0; font-size:clamp(18px, 3vw, 32px); letter-spacing:-0.03em; }
    .sub { color:var(--muted); margin-top:4px; font-size:13px; }
    .controls { display:flex; flex-wrap:wrap; align-items:center; gap:8px; background:rgba(11,16,32,.75); padding:8px 10px; border:1px solid #1f2a44; border-radius:14px; }
    button { cursor:pointer; color:#dbeafe; background:#111827; border:1px solid #334155; padding:7px 10px; border-radius:999px; font-weight:800; }
    button.active { background:#0e7490; border-color:#67e8f9; color:#fff; }
    input[type="time"] { color:#e5edf7; background:#111827; border:1px solid #334155; border-radius:10px; padding:7px 8px; font-weight:800; }
    .hint,.status { color:var(--muted); font-size:12px; }
    .grid { display:grid; grid-template-rows:minmax(410px, 51vh) minmax(410px, 43vh); gap:10px; }
    .card { background:rgba(11,16,32,.92); border:1px solid #1f2a44; border-radius:18px; padding:10px; box-shadow:0 20px 70px rgba(0,0,0,.35); min-height:0; }
    .card-title { display:flex; justify-content:space-between; gap:8px; align-items:baseline; margin:0 0 8px; color:#cbd5e1; font-size:14px; font-weight:800; }
    .chart { width:100%; height:calc(100% - 34px); min-height:280px; touch-action:none; overscroll-behavior:contain; }
    #legend { color:#94a3b8; font-size:12px; font-weight:700; white-space:nowrap; }
    #filterPanel { margin:0 0 8px; background:rgba(11,16,32,.88); border:1px solid #1f2a44; border-radius:14px; padding:8px 10px; touch-action:manipulation; }
    #filterPanel summary { cursor:pointer; color:#dbeafe; font-weight:900; list-style:none; display:flex; justify-content:space-between; gap:8px; }
    #filterPanel summary::-webkit-details-marker { display:none; }
    .filter-actions { display:flex; flex-wrap:wrap; gap:6px; margin:9px 0; }
    .filter-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(82px,1fr)); gap:6px; }
    .chip { display:inline-flex; align-items:center; justify-content:center; gap:5px; white-space:nowrap; color:#cbd5e1; padding:7px 6px; border:1px solid #24324f; border-radius:999px; background:#0f172a; cursor:pointer; user-select:none; font-size:12px; font-weight:800; }
    .chip input { margin:0; accent-color:#38bdf8; }
    .chip.off { opacity:.35; text-decoration:line-through; }
    .swatch { width:14px; height:3px; border-radius:3px; display:inline-block; }
    @media (max-width:700px) {
      .wrap { padding:6px; }
      header { gap:6px; margin-bottom:6px; }
      h1 { font-size:18px; }
      .sub { font-size:11px; }
      .controls { width:100%; gap:6px; padding:6px; }
      button { padding:6px 8px; font-size:12px; }
      .grid { grid-template-rows:calc((100vh - 172px) * .50) calc((100vh - 172px) * .50); gap:6px; min-height:770px; }
      .card { padding:7px; border-radius:12px; }
      .card-title { font-size:12px; margin-bottom:5px; flex-wrap:wrap; }
      .chart { height:calc(100% - 28px); min-height:285px; }
      #filterPanel { padding:7px; margin-bottom:6px; }
      #filterPanel summary { font-size:12px; }
      .filter-actions { gap:4px; margin:7px 0; }
      .filter-actions button { padding:6px 7px; }
      .filter-grid { grid-template-columns:repeat(4,minmax(0,1fr)); gap:5px; }
      .chip { padding:6px 4px; font-size:11px; }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>SPXW full-day 1-minute option prices</h1>
        <div class="sub" id="subtitle">Loading…</div>
      </div>
      <div class="controls">
        <span class="hint">Option pane:</span>
        <button id="rawBtn" data-mode="raw">Raw $</button>
        <button id="indexedBtn" data-mode="indexed">Indexed</button>
        <span class="hint">Show:</span>
        <button id="bothBtn" data-side="both">Both</button>
        <button id="callsBtn" data-side="call">Calls</button>
        <button id="putsBtn" data-side="put">Puts</button>
        <span class="hint">Index from:</span>
        <input id="entryTime" type="time" min="08:30" max="15:00" step="60" value="08:30" />
        <button id="entryBtn">Apply</button>
        <span class="status" id="status"></span>
      </div>
    </header>
    <details id="filterPanel">
      <summary><span>Filters: <span id="filterSummary">loading…</span></span><span>tap to edit ▾</span></summary>
      <div class="filter-actions">
        <button id="showAllBtn">Show all</button>
        <button id="hideAllBtn">Hide all</button>
        <button id="nearAtmBtn">Near ATM</button>
        <button id="lowerBtn">Lower strikes</button>
        <button id="upperBtn">Upper strikes</button>
        <button id="callsOnlyBtn">Calls only</button>
        <button id="putsOnlyBtn">Puts only</button>
      </div>
      <div id="filterGrid" class="filter-grid"></div>
    </details>
    <div class="grid">
      <section class="card">
        <div class="card-title"><span>SPX cash-index candles — 1m full RTH</span><span>I:SPX · CT</span></div>
        <div id="priceChart" class="chart"></div>
      </section>
      <section class="card">
        <div class="card-title"><span id="lineTitle">SPXW calls + puts — raw option prices</span><div id="legend"></div></div>
        <div id="optionChart" class="chart"></div>
      </section>
    </div>
  </div>
<script>
const DATA_URL = '/data/spx-options-full-day/2026-05-29_full-rth_7560-7610_cp.json';
const qs = new URLSearchParams(location.search);
let mode = qs.get('mode') === 'indexed' ? 'indexed' : 'raw';
let side = ['call','put','both'].includes(qs.get('side')) ? qs.get('side') : 'both';
let entryTime = /^\d{2}:\d{2}$/.test(qs.get('entry') || '') ? qs.get('entry') : '08:30';
const hidden = new Set((qs.get('hide') || '').split(',').filter(Boolean));
const callColors = ['#22c55e','#84cc16','#38bdf8','#06b6d4','#60a5fa','#a78bfa','#facc15','#f59e0b','#fb7185','#f43f5e','#e879f9'];
const putColors = ['#ef4444','#fb7185','#f97316','#f59e0b','#eab308','#a3e635','#2dd4bf','#38bdf8','#818cf8','#c084fc','#f472b6'];
let payload, priceChart, optionChart, candleSeries, optionSeries = [];
window.__chartState = { ready:false, rows:0, spxBars:0, options:0, visibleOptions:0, mode, side, entryTime, errors:[] };
window.addEventListener('error', e => window.__chartState.errors.push(String(e.message || e.error || e)));

function toUnixSeconds(iso) { return Math.floor(new Date(iso).getTime() / 1000); }
function ctTimeLabel(time) { const sec = typeof time === 'number' ? time : (time.timestamp || 0); return new Intl.DateTimeFormat('en-US', { timeZone:'America/Chicago', hour:'2-digit', minute:'2-digit', hour12:false }).format(new Date(sec * 1000)); }
function rowHHMM(row) { return ctTimeLabel(toUnixSeconds(row.timestamp_ct)); }
function colorFor(opt) { const arr = opt.option_type === 'put' ? putColors : callColors; return arr[(opt.strike - 7560) / 5 % arr.length | 0]; }
function getBaseRow(opt) { return opt.rows.find(r => rowHHMM(r) === entryTime) || opt.rows.find(r => rowHHMM(r) > entryTime) || opt.rows[0]; }
function visibleOpts() { return payload.options.filter(o => (side === 'both' || o.option_type === side) && !hidden.has(o.label)); }
function updateUrl() { const p = new URLSearchParams(); p.set('mode', mode); p.set('side', side); p.set('entry', entryTime); if (hidden.size) p.set('hide', Array.from(hidden).sort().join(',')); history.replaceState(null, '', '?' + p.toString()); }
function setActive() {
  rawBtn.classList.toggle('active', mode === 'raw'); indexedBtn.classList.toggle('active', mode === 'indexed');
  bothBtn.classList.toggle('active', side === 'both'); callsBtn.classList.toggle('active', side === 'call'); putsBtn.classList.toggle('active', side === 'put');
  entryTimeEl.value = entryTime;
  const visible = payload ? visibleOpts().length : 0;
  status.textContent = mode === 'indexed' ? `${visible} visible · each line = 100 at ${entryTime} CT` : `${visible} visible · premiums shown in dollars`;
  lineTitle.textContent = mode === 'indexed' ? `SPXW ${side} lines — indexed to ${entryTime} CT` : `SPXW ${side} lines — raw option prices`;
}
function chartOpts(height, interactive=true) { return { height, layout:{ background:{ color:'#0b1020' }, textColor:'#cbd5e1', fontSize:12 }, grid:{ vertLines:{ color:'#1d2940' }, horzLines:{ color:'#1d2940' } }, rightPriceScale:{ borderColor:'#334155', scaleMargins:{ top:0.06, bottom:0.10 } }, timeScale:{ borderColor:'#334155', timeVisible:true, secondsVisible:false, rightOffset:2, barSpacing:5, tickMarkFormatter:(time)=>ctTimeLabel(time) }, localization:{ timeFormatter:(time)=>ctTimeLabel(time)+' CT' }, crosshair:{ mode:LightweightCharts.CrosshairMode.Normal }, handleScroll:{ mouseWheel:false, pressedMouseMove:interactive, horzTouchDrag:interactive, vertTouchDrag:false }, handleScale:{ axisPressedMouseMove:false, mouseWheel:false, pinch:true }, kineticScroll:{ mouse:true, touch:true } }; }
function renderLegend() {
  const visible = visibleOpts().length;
  const total = payload ? payload.options.length : 0;
  legend.textContent = `${visible}/${total} visible`;
  if (typeof filterSummary !== 'undefined') filterSummary.textContent = `${visible}/${total} · ${side} · ${mode}${mode === 'indexed' ? ' @ ' + entryTime : ''}`;
}
function refreshAfterFilter({preserveRange=true} = {}) {
  updateUrl(); renderOptions({preserveRange}); renderLegend(); renderFilterPanel(); setActive();
}
function setHiddenByPredicate(predicate) {
  hidden.clear();
  payload.options.forEach(opt => { if (predicate(opt)) hidden.add(opt.label); });
  refreshAfterFilter();
}
function renderFilterPanel() {
  if (!payload || typeof filterGrid === 'undefined') return;
  filterGrid.innerHTML = '';
  payload.options.forEach(opt => {
    const label = document.createElement('label');
    label.className = 'chip' + (hidden.has(opt.label) ? ' off' : '');
    label.innerHTML = `<input type="checkbox" ${hidden.has(opt.label) ? '' : 'checked'} data-label="${opt.label}"><span class="swatch" style="background:${colorFor(opt)}"></span>${opt.label}`;
    label.querySelector('input').onchange = (e) => {
      if (e.target.checked) hidden.delete(opt.label); else hidden.add(opt.label);
      refreshAfterFilter();
    };
    filterGrid.appendChild(label);
  });
}
function renderOptions({preserveRange=false} = {}) {
  const previousRange = preserveRange ? optionChart.timeScale().getVisibleRange() : null;
  optionSeries.forEach(s => optionChart.removeSeries(s)); optionSeries = [];
  payload.options.forEach(opt => {
    if (side !== 'both' && opt.option_type !== side) return;
    if (hidden.has(opt.label)) return;
    const s = optionChart.addLineSeries({ color: colorFor(opt), lineWidth: opt.option_type === 'put' ? 1 : 2, priceLineVisible:false, lastValueVisible:true, title: opt.label });
    const baseRow = getBaseRow(opt); const base = baseRow ? baseRow.close : null;
    const data = opt.rows.map(r => { const time = toUnixSeconds(r.timestamp_ct); if (mode === 'indexed' && rowHHMM(r) < entryTime) return { time }; const value = mode === 'indexed' ? (r.close / base) * 100 : r.close; return Number.isFinite(value) ? { time, value } : { time }; });
    s.setData(data); optionSeries.push(s);
  });
  optionChart.priceScale('right').applyOptions({ autoScale:true, mode:LightweightCharts.PriceScaleMode.Normal });
  if (previousRange) optionChart.timeScale().setVisibleRange(previousRange);
  if (window.__chartState) window.__chartState.visibleOptions = optionSeries.length;
}
function setupBottomDrag(optEl) {
  let dragging = false, startX = 0, baseRange = null, raf = null, moved = false;
  const applyBoth = (r) => { priceChart.timeScale().setVisibleRange(r); optionChart.timeScale().setVisibleRange(r); if (window.__chartState) window.__chartState.lastCoupledRange = r; };
  optEl.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    dragging = true; moved = false; startX = e.clientX;
    baseRange = priceChart.timeScale().getVisibleRange() || optionChart.timeScale().getVisibleRange();
    optEl.setPointerCapture?.(e.pointerId);
  }, { passive:false });
  optEl.addEventListener('pointermove', (e) => {
    if (!dragging || !baseRange) return;
    e.preventDefault(); moved = true;
    const span = baseRange.to - baseRange.from;
    const secPerPx = span / Math.max(1, optEl.clientWidth);
    const dx = e.clientX - startX;
    const next = { from: baseRange.from - dx * secPerPx, to: baseRange.to - dx * secPerPx };
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => applyBoth(next));
  }, { passive:false });
  const stop = (e) => { if (!dragging) return; dragging = false; optEl.releasePointerCapture?.(e.pointerId); if (moved) e.preventDefault(); };
  optEl.addEventListener('pointerup', stop, { passive:false });
  optEl.addEventListener('pointercancel', stop, { passive:false });
}
function renderAll() {
  const priceEl = document.getElementById('priceChart'); const optEl = document.getElementById('optionChart');
  priceChart = LightweightCharts.createChart(priceEl, chartOpts(priceEl.clientHeight, true)); optionChart = LightweightCharts.createChart(optEl, chartOpts(optEl.clientHeight, false));
  candleSeries = priceChart.addCandlestickSeries({ upColor:'#22c55e', downColor:'#ef4444', wickUpColor:'#86efac', wickDownColor:'#fca5a5', borderVisible:false });
  candleSeries.setData(payload.spx_1m.map(r => ({ time:toUnixSeconds(r.timestamp_ct), open:r.open, high:r.high, low:r.low, close:r.close })));
  priceChart.timeScale().fitContent(); renderOptions(); optionChart.timeScale().fitContent(); renderLegend(); renderFilterPanel(); setupBottomDrag(optEl);
  subtitle.textContent = `${payload.date} · ${payload.window_ct} · ${payload.spx_1m.length} SPX 1m candles · ${payload.options.length} SPXW lines (${payload.call_count} calls / ${payload.put_count} puts) · ${payload.minute_rows_total} rows`;
  setActive();
  let syncing = false; let pendingSync = null;
  function rangesEqual(a,b) { return !!a && !!b && Math.abs(a.from-b.from) < 0.001 && Math.abs(a.to-b.to) < 0.001; }
  const sync = (source, target) => source.timeScale().subscribeVisibleTimeRangeChange(r => { if (!r || syncing) return; cancelAnimationFrame(pendingSync); pendingSync = requestAnimationFrame(() => { const current = target.timeScale().getVisibleRange(); if (rangesEqual(current, r)) return; syncing = true; try { target.timeScale().setVisibleRange(r); } finally { requestAnimationFrame(() => { syncing = false; }); } }); });
  sync(priceChart, optionChart); sync(optionChart, priceChart);
  const resize = () => { priceChart.applyOptions({ width:priceEl.clientWidth, height:priceEl.clientHeight }); optionChart.applyOptions({ width:optEl.clientWidth, height:optEl.clientHeight }); };
  window.addEventListener('resize', resize); resize();
  window.__chartState = { ready:true, rows:payload.minute_rows_total, spxBars:payload.spx_1m.length, options:payload.options.length, visibleOptions:optionSeries.length, mode, side, entryTime, errors:[] };
}
const entryTimeEl = document.getElementById('entryTime'); entryTimeEl.value = entryTime;
rawBtn.onclick = () => { mode='raw'; updateUrl(); setActive(); renderOptions({preserveRange:true}); renderLegend(); window.__chartState.mode = mode; };
indexedBtn.onclick = () => { mode='indexed'; entryTime = entryTimeEl.value || '08:30'; updateUrl(); setActive(); renderOptions({preserveRange:true}); renderLegend(); window.__chartState.mode = mode; window.__chartState.entryTime = entryTime; };
bothBtn.onclick = () => { side='both'; refreshAfterFilter(); window.__chartState.side = side; };
callsBtn.onclick = () => { side='call'; refreshAfterFilter(); window.__chartState.side = side; };
putsBtn.onclick = () => { side='put'; refreshAfterFilter(); window.__chartState.side = side; };
showAllBtn.onclick = () => setHiddenByPredicate(() => false);
hideAllBtn.onclick = () => setHiddenByPredicate(() => true);
nearAtmBtn.onclick = () => setHiddenByPredicate(opt => opt.strike < 7580 || opt.strike > 7600);
lowerBtn.onclick = () => setHiddenByPredicate(opt => opt.strike > 7580);
upperBtn.onclick = () => setHiddenByPredicate(opt => opt.strike < 7590);
callsOnlyBtn.onclick = () => { side='call'; refreshAfterFilter(); window.__chartState.side = side; };
putsOnlyBtn.onclick = () => { side='put'; refreshAfterFilter(); window.__chartState.side = side; };
entryBtn.onclick = () => { entryTime = entryTimeEl.value || '08:30'; mode='indexed'; updateUrl(); setActive(); renderOptions({preserveRange:true}); renderLegend(); window.__chartState.mode = mode; window.__chartState.entryTime = entryTime; };
entryTimeEl.onchange = () => { entryTime = entryTimeEl.value || '08:30'; if (mode === 'indexed') { updateUrl(); setActive(); renderOptions({preserveRange:true}); renderLegend(); window.__chartState.entryTime = entryTime; } };
fetch(DATA_URL, { cache:'no-store' }).then(r => r.json()).then(j => { payload = j; renderAll(); }).catch(e => { document.body.insertAdjacentHTML('afterbegin', `<pre>${String(e)}</pre>`); throw e; });
</script>
</body>
</html>
'''


def row_to_bar(r):
    return {
        'timestamp_ct': r['timestamp_ct'],
        'timestamp_utc': r['timestamp_utc'],
        'open': r['open'], 'high': r['high'], 'low': r['low'], 'close': r['close'],
        'volume': r['volume'], 'vwap': r['vwap'], 'transactions': r['transactions'],
    }


def main():
    if not DB.exists():
        raise SystemExit(f'Missing DB: {DB}')
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    rows = [dict(r) for r in con.execute("""
        SELECT source_ticker, symbol, instrument_type, strike, option_type,
               timestamp_ct, timestamp_utc, open, high, low, close, volume, vwap, transactions, epoch_ms
        FROM minute_bars
        WHERE timestamp_ct >= ? AND timestamp_ct <= ?
        ORDER BY source_ticker, epoch_ms
    """, (START_CT, END_CT))]
    spx_rows = [r for r in rows if r['source_ticker'] == 'I:SPX']
    options = []
    for option_type in ('call', 'put'):
        right = 'C' if option_type == 'call' else 'P'
        for strike in STRIKES:
            ticker = f'O:SPXW260529{right}{strike * 1000:08d}'
            opt_rows = [r for r in rows if r['source_ticker'] == ticker]
            if not opt_rows:
                continue
            start = opt_rows[0]['close']
            end = opt_rows[-1]['close']
            options.append({
                'ticker': ticker,
                'label': f'{strike}{right}',
                'strike': strike,
                'option_type': option_type,
                'rows_count': len(opt_rows),
                'raw_start': start,
                'raw_end': end,
                'indexed_end': (end / start) * 100 if start else None,
                'rows': [row_to_bar(r) for r in opt_rows],
            })
    payload = {
        'title': 'SPX 1-minute candles + full-day SPXW call/put strike lines',
        'date': '2026-05-29',
        'window_ct': '08:30–15:00 America/Chicago',
        'data_symbol': 'I:SPX',
        'source_note': 'True SPX cash-index candles from Massive I:SPX; SPXW option premiums from Massive 1-minute option aggregates.',
        'strikes': STRIKES,
        'spx_1m': [row_to_bar(r) for r in spx_rows],
        'options': options,
        'call_count': sum(1 for o in options if o['option_type'] == 'call'),
        'put_count': sum(1 for o in options if o['option_type'] == 'put'),
        'minute_rows_total': len(rows),
        'notes': [
            'Option aggregate rows reflect actual Massive returned minute bars; some contracts are sparse versus the 391-minute RTH index session.',
            'Raw mode shows option premiums in dollars; indexed mode rebases each line to 100 at the selected CT entry time.',
        ],
    }
    OUT_DATA.parent.mkdir(parents=True, exist_ok=True)
    OUT_PAGE.parent.mkdir(parents=True, exist_ok=True)
    OUT_DATA.write_text(json.dumps(payload, separators=(',', ':'), ensure_ascii=False))
    OUT_PAGE.write_text(HTML)
    print(json.dumps({
        'page': str(OUT_PAGE),
        'data': str(OUT_DATA),
        'spx_1m': len(payload['spx_1m']),
        'options': len(options),
        'calls': payload['call_count'],
        'puts': payload['put_count'],
        'rows_total': payload['minute_rows_total'],
        'min_option_rows': min(o['rows_count'] for o in options),
        'max_option_rows': max(o['rows_count'] for o in options),
    }, indent=2))


if __name__ == '__main__':
    main()
