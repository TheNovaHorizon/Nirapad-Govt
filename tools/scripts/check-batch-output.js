// Checks batch output before anyone relies on it. Every row goes through the same connector the server uses,
// and any rejected row fails the check. Run:
//   node tools/scripts/check-batch-output.js <source-id> <csv> [units.csv]
// The units CSV needs a unit_id column. It defaults to the synthetic demo units.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '../../packages/core/index.js';
import { runConnector } from '../../services/api/connectors/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const [, , sourceId, csvPath, unitsPath = path.join(root, 'data', 'synthetic', 'units.csv')] = process.argv;
if (!sourceId || !csvPath) {
  console.error('usage: node tools/scripts/check-batch-output.js <source-id> <csv> [units.csv]');
  process.exit(2);
}

const unitIds = new Set(core.parseCsv(fs.readFileSync(unitsPath, 'utf8')).rows.map((r) => r.unit_id));
let res;
try {
  res = runConnector(sourceId, { csvText: fs.readFileSync(csvPath, 'utf8'), unitIds, retrievedAt: new Date().toISOString() });
} catch (err) {
  console.error(`Batch check FAILED: ${err.message}`);
  process.exit(1);
}
const summary = {
  source: sourceId,
  accepted: res.accepted.length,
  rejected: res.rejected.length,
  stale: res.accepted.filter((r) => r.quality_flags.includes('stale')).length,
  sampleRejections: res.rejected.slice(0, 10),
};
console.log(JSON.stringify(summary, null, 2));
if (res.rejected.length || !res.accepted.length) {
  console.error('Batch check FAILED: fix the input or the extraction before use.');
  process.exit(1);
}
