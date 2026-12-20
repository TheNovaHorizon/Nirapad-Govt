// Contract check (architecture section 4, data rules). Fails if a contract disagrees with
// config/sources.json, lacks a licence or latency note, or if a connector runs for a source
// that is not Phase 0 eligible. Run: node tools/scripts/check-contracts.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '../../packages/core/index.js';
import { loadContracts, CONNECTORS, CONTRACT_DIR } from '../../services/api/connectors/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const problems = [];
const contracts = loadContracts(CONTRACT_DIR);
const sources = JSON.parse(fs.readFileSync(path.join(root, 'config', 'sources.json'), 'utf8')).sources;
const byId = Object.fromEntries(sources.map((s) => [s.id, s]));

for (const [id, c] of Object.entries(contracts)) {
  const s = byId[id];
  if (!s) {
    problems.push(`${id}: contract has no entry in config/sources.json`);
    continue;
  }
  if (c.class !== s.class) problems.push(`${id}: class differs (contract ${c.class}, sources.json ${s.class})`);
  if (c.phase0Eligible !== s.phase0Eligible) problems.push(`${id}: phase0Eligible differs between contract and sources.json`);
  if (c.status !== s.status) problems.push(`${id}: status differs (contract "${c.status}", sources.json "${s.status}")`);
  if (c.phase0Eligible && !core.DATA_CLASSES.includes(c.class)) {
    problems.push(`${id}: Phase 0 eligible but class "${c.class}" is not permitted in Phase 0`);
  }
  if (typeof c.licence !== 'string' || !c.licence.trim()) problems.push(`${id}: licence field missing`);
  if (!c.latency_note) problems.push(`${id}: latency_note missing`);
  if (c.status.startsWith('code written') && (!c.columns || typeof c.columns !== 'object')) {
    problems.push(`${id}: connector status set but column mapping missing`);
  }
}

for (const s of sources) {
  if (s.status === 'connected' && !s.phase0Eligible) problems.push(`${s.id}: connected but not Phase 0 eligible`);
  if (!s.phase0Eligible && contracts[s.id]) problems.push(`${s.id}: not Phase 0 eligible but has a contract`);
}

for (const id of Object.keys(CONNECTORS)) {
  const c = contracts[id];
  const s = byId[id];
  if (!c) problems.push(`${id}: connector registered without a contract`);
  else if (!c.phase0Eligible || c.class !== 'public') problems.push(`${id}: connector registered for a source that is not connectable`);
  if (s && s.status === 'not connected') problems.push(`${id}: connector registered but config status is "not connected"`);
}

if (problems.length) {
  console.error('Source contract check FAILED:\n - ' + problems.join('\n - '));
  process.exit(1);
}
console.log(`Source contract check passed: ${Object.keys(contracts).length} contract(s), ${Object.keys(CONNECTORS).length} connector(s).`);
