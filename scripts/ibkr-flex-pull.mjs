#!/usr/bin/env node
// Pull executions from the IBKR Flex Web Service and import them into TradeLab.
// No IB Gateway / TWS needed. Needs a Flex token + a Trades Flex Query (see docs below).
//
//   node scripts/ibkr-flex-pull.mjs --dry-run            # fetch, convert, tz-check, preview — no DB writes
//   node scripts/ibkr-flex-pull.mjs                      # import fills newer than the DB's last exit
//   node scripts/ibkr-flex-pull.mjs --from 2026-05-16    # override start date (YYYY-MM-DD, CT)
//   node scripts/ibkr-flex-pull.mjs --file x.csv         # skip the download, use a saved Flex CSV
//   node scripts/ibkr-flex-pull.mjs --tz-from America/New_York   # tz of Flex DateTime (default ET)
//
// Env (.env): IBKR_FLEX_TOKEN, IBKR_FLEX_QUERY_ID
//
// Flex Query setup (Client Portal → Performance & Reports → Flex Queries → Activity Flex Query):
//   Section: Trades. Options: Executions. Format: CSV. Period: Last 365 Calendar Days.
//   Fields: Symbol, Description, AssetClass, Buy/Sell, Quantity, TradePrice, DateTime,
//           Proceeds, IBCommission, Multiplier, Strike, Expiry, Put/Call, LevelOfDetail
//   Date format YYYY-MM-DD, time format HH:mm:ss, date/time separator ";" (defaults are fine too).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const line of (fs.existsSync(path.join(ROOT, '.env')) ? fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n') : [])) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const args = { dryRun: false, from: null, file: null, tzFrom: 'America/New_York' };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--dry-run') args.dryRun = true;
  else if (a === '--from') args.from = process.argv[++i];
  else if (a === '--file') args.file = process.argv[++i];
  else if (a === '--tz-from') args.tzFrom = process.argv[++i];
  else { console.error('unknown arg', a); process.exit(2); }
}
const TZ_TO = 'America/Chicago';
const BASE = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- fetch ----------
async function fetchFlex() {
  const t = process.env.IBKR_FLEX_TOKEN, q = process.env.IBKR_FLEX_QUERY_ID;
  if (!t || !q) throw new Error('IBKR_FLEX_TOKEN and IBKR_FLEX_QUERY_ID must be set in .env');
  const r1 = await (await fetch(`${BASE}/SendRequest?t=${t}&q=${q}&v=3`, { headers: { 'User-Agent': 'tradelab' } })).text();
  const status = r1.match(/<Status>(.*?)<\/Status>/)?.[1];
  if (status !== 'Success') throw new Error('SendRequest failed: ' + (r1.match(/<ErrorMessage>(.*?)<\/ErrorMessage>/)?.[1] || r1.slice(0, 300)));
  const ref = r1.match(/<ReferenceCode>(.*?)<\/ReferenceCode>/)[1];
  for (let i = 0; i < 20; i++) {
    const body = await (await fetch(`${BASE}/GetStatement?q=${ref}&t=${t}&v=3`, { headers: { 'User-Agent': 'tradelab' } })).text();
    if (/<ErrorCode>(1019|1021)<\/ErrorCode>/.test(body)) { await sleep(5000); continue; }   // still generating
    if (/<ErrorCode>/.test(body)) throw new Error('GetStatement failed: ' + body.match(/<ErrorMessage>(.*?)<\/ErrorMessage>/)?.[1]);
    return body;
  }
  throw new Error('Flex statement not ready after 100s');
}

// ---------- parse Flex CSV ----------
function parseCsv(text) {
  const rows = []; let row = [], cell = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') inQ = false; else cell += c; }
    else if (c === '"') inQ = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.length > 1);
}
function flexTrades(text) {
  const rows = parseCsv(text);
  // Flex may emit header/trailer records ("BOF","BOA","HEADER",...). Find the Trades header row.
  let hdrIdx = rows.findIndex(r => r.some(c => /^(Buy\/Sell|TradePrice|DateTime)$/i.test(c)));
  if (hdrIdx < 0) throw new Error('No Trades header found in Flex output. First rows: ' + JSON.stringify(rows.slice(0, 3)));
  const hdr = rows[hdrIdx].map(h => h.trim().toLowerCase());
  const col = (names) => { for (const n of names) { const i = hdr.indexOf(n.toLowerCase()); if (i >= 0) return i; } return -1; };
  const C = {
    desc: col(['Description']), symbol: col(['Symbol']), asset: col(['AssetClass']), side: col(['Buy/Sell']),
    qty: col(['Quantity']), price: col(['TradePrice', 'Price']), dt: col(['DateTime', 'Date/Time']),
    proceeds: col(['Proceeds']), comm: col(['IBCommission', 'Commission']), lod: col(['LevelOfDetail']),
  };
  for (const k of ['side', 'qty', 'price', 'dt']) if (C[k] < 0) throw new Error(`Flex query is missing column for ${k}. Header: ${hdr.join(',')}`);
  const out = [];
  for (const r of rows.slice(hdrIdx + 1)) {
    if (r.length < hdr.length - 2 || /^(EOF|EOA|EOS|BOA|BOS|HEADER|TRAILER)$/i.test(r[0])) continue;
    if (C.lod >= 0 && r[C.lod] && !/^execution$/i.test(r[C.lod])) continue;
    if (C.asset >= 0 && r[C.asset] && !/^(OPT|FOP)$/i.test(r[C.asset])) continue;
    out.push({
      symbol: (C.desc >= 0 && r[C.desc]) || r[C.symbol],
      side: /^S/i.test(r[C.side]) ? 'Sell' : 'Buy',
      quantity: Math.abs(parseFloat(r[C.qty])),
      fill_price: parseFloat(r[C.price]),
      dt_src: r[C.dt],
      net_amount: C.proceeds >= 0 ? Math.abs(parseFloat(r[C.proceeds])) : Math.abs(parseFloat(r[C.qty])) * parseFloat(r[C.price]) * 100,
      commission: C.comm >= 0 ? Math.abs(parseFloat(r[C.comm] || 0)) : 0,
    });
  }
  return out;
}

// ---------- time zone ----------
function parseFlexDt(s) {
  const m = String(s).trim().match(/^(\d{4})-?(\d{2})-?(\d{2})[;, T](\d{2}):?(\d{2}):?(\d{2})?$/);
  if (!m) throw new Error('unparseable Flex DateTime: ' + s);
  return { y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +(m[6] || 0) };
}
function tzOffsetMin(tz, utcMs) {   // offset of tz from UTC at that instant, in minutes
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(utcMs)).map(x => [x.type, x.value]));
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - utcMs) / 60000;
}
function wallToWall(dtSrc, tzFrom, tzTo) {
  const w = parseFlexDt(dtSrc);
  const naive = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi, w.s);
  let utc = naive - tzOffsetMin(tzFrom, naive) * 60000; utc = naive - tzOffsetMin(tzFrom, utc) * 60000;  // 2-pass for DST edges
  const t = new Date(utc + tzOffsetMin(tzTo, utc) * 60000);
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')} ${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}:${String(t.getUTCSeconds()).padStart(2, '0')}`;
}

// ---------- main ----------
const text = args.file ? fs.readFileSync(args.file, 'utf8') : await fetchFlex();
const outDir = path.join(ROOT, 'data', 'flex'); fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
if (!args.file) fs.writeFileSync(path.join(outDir, `flex_raw_${stamp}.csv`), text);
const fills = flexTrades(text).map(f => ({ ...f, time: wallToWall(f.dt_src, args.tzFrom, TZ_TO) })).sort((a, b) => a.time.localeCompare(b.time));
if (!fills.length) throw new Error('Flex returned 0 option executions');
console.log(`Flex fills: ${fills.length}  ${fills[0].time.slice(0, 10)} .. ${fills.at(-1).time.slice(0, 10)}  (converted ${args.tzFrom} → ${TZ_TO})`);

const { db } = await import('../server/db.js');
console.log('DB:', process.env.TRADELAB_DB || path.join(ROOT, 'data', 'tradelab.db'));
const { importCsv } = await import('../server/csvImport.js');

// TZ sanity check against fills already in the DB, matched on contract (expiry/strike/right) + side + qty + price.
function contractKey(desc) {   // "SPXW 15MAY26 7400 P" → 2026-05-15|7400|P
  const m = String(desc).match(/\b(\d{2})([A-Z]{3})(\d{2})\s+(\d+(?:\.\d+)?)\s+([CP])\b/i); if (!m) return null;
  const mo = { JAN:1,FEB:2,MAR:3,APR:4,MAY:5,JUN:6,JUL:7,AUG:8,SEP:9,OCT:10,NOV:11,DEC:12 }[m[2].toUpperCase()];
  return `20${m[3]}-${String(mo).padStart(2,'0')}-${m[1]}|${parseFloat(m[4])}|${m[5].toUpperCase()}`;
}
const execs = db.prepare(`select e.dt, e.side, e.qty, e.price, t.expiry, t.strike, t.right from executions e join trades t on t.id=e.trade_id`).all();
const dbIdx = new Map();
for (const e of execs) { const k = `${e.expiry}|${parseFloat(e.strike)}|${e.right}|${e.side}|${e.qty}|${e.price}`; (dbIdx.get(k) || dbIdx.set(k, []).get(k)).push(e.dt.slice(0, 16)); }
const diffs = [];
for (const f of fills) {
  const ck = contractKey(f.symbol); if (!ck) continue;
  const cands = dbIdx.get(`${ck}|${f.side.toUpperCase()}|${f.quantity}|${f.fill_price}`); if (!cands) continue;
  const ft = f.time.slice(0, 16).replace(' ', 'T');
  const best = cands.map(c => (new Date(c) - new Date(ft)) / 60000).sort((a, b) => Math.abs(a) - Math.abs(b))[0];
  if (Math.abs(best) <= 24 * 60) diffs.push(best);
}
if (diffs.length) {
  const median = diffs.sort((a, b) => a - b)[Math.floor(diffs.length / 2)];
  console.log(`TZ check: ${diffs.length} fills matched existing DB executions; median offset DB − Flex = ${median} min ${median === 0 ? '(OK)' : '(!! adjust --tz-from)'}`);
  if (median !== 0 && !args.dryRun) throw new Error('Time zone mismatch; fix --tz-from before importing');
} else console.log('TZ check: no overlap with existing DB fills (cannot verify offset — check one trade by hand)');

const lastExit = db.prepare(`select max(exit_dt) m from trades`).get().m;
const from = args.from || (lastExit ? lastExit.slice(0, 10) : '0000-00-00');
const fresh = fills.filter(f => f.time.slice(0, 10) > from);
console.log(`DB last exit: ${lastExit}. Importing fills after ${from}: ${fresh.length}`);
const tape = ['Symbol,Side,Quantity,Fill price,Time,Net amount,Commission', ...fresh.map(f => `"${f.symbol}",${f.side},${f.quantity},${f.fill_price},${f.time},${f.net_amount},${f.commission}`)].join('\n');
const tapePath = path.join(outDir, `tape_${stamp}.csv`); fs.writeFileSync(tapePath, tape); console.log('tape written:', tapePath);
if (!fresh.length) process.exit(0);

let importId = null;
if (!args.dryRun) importId = db.prepare(`INSERT INTO imports (filename, mode) VALUES (?, ?)`).run(path.basename(tapePath), 'flex').lastInsertRowid;
const result = await importCsv(tape, { format: 'auto', dryRun: args.dryRun, importId });
if (importId) db.prepare(`UPDATE imports SET mode=?, inserted=?, updated=?, skipped=? WHERE id=?`).run(result.mode, result.inserted || 0, result.updated || 0, result.skipped || 0, importId);
console.log(args.dryRun ? 'DRY RUN — nothing written.' : 'Imported.', JSON.stringify({ mode: result.mode, inserted: result.inserted, updated: result.updated, skipped: result.skipped, errors: (result.errors || []).slice(0, 5) }));
