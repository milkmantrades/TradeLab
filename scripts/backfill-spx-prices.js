#!/usr/bin/env node
// One-time backfill of trades.spx_at_entry / trades.spx_at_exit for all rows
// where it's still NULL. Idempotent: rerun any time, only updates NULL cells.
//
//   node scripts/backfill-spx-prices.js [--limit N] [--force]
//
//   --limit N : process at most N trades (handy for smoke tests)
//   --force   : recompute even for rows that already have a value
//
// Reads candles from the existing chartData cache; fetches missing dates from
// Massive (uses MASSIVE_API_KEY from .env).

import 'dotenv/config';
import { db } from '../server/db.js';
import { resolveSpxForTrades } from '../server/spxLookup.js';

const args = process.argv.slice(2);
const force = args.includes('--force');
const limitArg = args.find(a => a.startsWith('--limit'));
const limit = limitArg ? parseInt(limitArg.split('=')[1] || args[args.indexOf(limitArg) + 1], 10) : null;

const whereClause = force
  ? ''
  : 'WHERE spx_at_entry IS NULL OR (exit_dt IS NOT NULL AND spx_at_exit IS NULL)';
const limitClause = limit ? `LIMIT ${limit}` : '';

const trades = db.prepare(`
  SELECT id, entry_dt, exit_dt
  FROM trades
  ${whereClause}
  ORDER BY entry_dt
  ${limitClause}
`).all();

console.log(`[backfill] ${trades.length} trade(s) to process${force ? ' (--force)' : ''}`);
if (!trades.length) process.exit(0);

const update = db.prepare(`UPDATE trades SET spx_at_entry = ?, spx_at_exit = ? WHERE id = ?`);

// Group by ET-date to amortize Massive fetches (one network call per missing
// date instead of one per trade).
const byDate = new Map();
for (const t of trades) {
  const d = (t.entry_dt || '').slice(0, 10) || 'unknown';
  if (!byDate.has(d)) byDate.set(d, []);
  byDate.get(d).push(t);
}

let done = 0, withSpx = 0;
for (const [date, group] of [...byDate].sort((a, b) => a[0].localeCompare(b[0]))) {
  process.stdout.write(`[backfill] ${date} (${group.length} trades) ... `);
  let resolved;
  try {
    resolved = await resolveSpxForTrades(group);
  } catch (e) {
    console.log(`error: ${e.message}`);
    continue;
  }
  const tx = db.transaction((items) => {
    for (const t of items) {
      const r = resolved.get(t.id) || {};
      update.run(r.spx_at_entry ?? null, r.spx_at_exit ?? null, t.id);
      if (r.spx_at_entry != null) withSpx++;
    }
  });
  tx(group);
  done += group.length;
  console.log(`done`);
}

console.log(`[backfill] complete: ${done} processed, ${withSpx} with entry SPX resolved`);
process.exit(0);
