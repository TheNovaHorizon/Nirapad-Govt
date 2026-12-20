// Measures Neon round trips from the machine that runs it, and writes docs/operations/wake-budget-measured.json.
// This is a measurement, not the estimate in tests/wake-budget/simulate.js. It runs SELECT 1 only: no data is read or written.
// Run only against the Phase 0 Neon project: NIRAPAD_DATABASE_URL=... node tools/scripts/measure-neon.js
// Compute-hours for the same period must be read from the Neon console and recorded alongside this file.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NeonHttpClient } from '../../services/api/store-neon.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const url = process.env.NIRAPAD_DATABASE_URL;
if (!url) {
  console.error('NIRAPAD_DATABASE_URL is not set');
  process.exit(2);
}
const samples = Number(process.env.MEASURE_SAMPLES ?? 30);
const client = new NeonHttpClient({ connectionString: url });

const timeOne = async (fn) => {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
};
const pct = (values, p) => {
  const s = [...values].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] * 10) / 10;
};

const coldStart = await timeOne(() => client.query('SELECT 1'));
const queries = [];
const transactions = [];
for (let i = 0; i < samples; i++) queries.push(await timeOne(() => client.query('SELECT 1')));
for (let i = 0; i < samples; i++) transactions.push(await timeOne(() => client.transaction([{ text: 'SELECT 1' }])));

const result = {
  measuredAt: new Date().toISOString(),
  endpointHost: new URL(client.endpoint).hostname,
  samples,
  coldStartMs: Math.round(coldStart * 10) / 10,
  queryMs: { p50: pct(queries, 0.5), p95: pct(queries, 0.95) },
  transactionMs: { p50: pct(transactions, 0.5), p95: pct(transactions, 0.95) },
  requests: client.requests,
  note: 'Round-trip latency from this runner. The Phase 0 criterion also needs compute-hours from the Neon console for the same period.',
};
const out = path.join(root, 'docs', 'operations', 'wake-budget-measured.json');
fs.writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));
