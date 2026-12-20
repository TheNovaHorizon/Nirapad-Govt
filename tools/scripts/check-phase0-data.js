// Phase 0 guardrail (architecture section 3). Fails the build if any dataset in the repo
// is not public, synthetic or historical, or if a restricted source is wired in.
// Run: node tools/scripts/check-phase0-data.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '../../packages/core/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const problems = [];

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const files = walk(path.join(root, 'data')).filter((f) => f.endsWith('.csv'));
for (const f of files) {
  const rel = path.relative(root, f);
  if (/restricted|cwc|imd-warnings|hmis/i.test(rel)) problems.push(`${rel}: restricted source name in Phase 0 tree`);
  const { headers, rows } = core.parseCsv(fs.readFileSync(f, 'utf8'));
  if (!headers.includes('data_class')) {
    problems.push(`${rel}: no data_class column (provenance classification required)`);
    continue;
  }
  for (const r of rows) {
    if (!core.DATA_CLASSES.includes(r.data_class)) {
      problems.push(`${rel} line ${r._line}: data_class "${r.data_class}" not permitted in Phase 0`);
      break;
    }
  }
}

const sources = JSON.parse(fs.readFileSync(path.join(root, 'config', 'sources.json'), 'utf8')).sources;
for (const s of sources) {
  if (s.status === 'connected' && !s.phase0Eligible) problems.push(`source ${s.id} is connected but not Phase 0 eligible`);
}

const flags = JSON.parse(fs.readFileSync(path.join(root, 'config', 'feature-flags', 'phase0.json'), 'utf8'));
if (flags.shadow_mode !== true) problems.push('feature flag shadow_mode must be true in Phase 0');

if (problems.length) {
  console.error('Phase 0 data guard FAILED:\n - ' + problems.join('\n - '));
  process.exit(1);
}
console.log(`Phase 0 data guard passed: ${files.length} dataset file(s) checked, shadow mode on.`);
