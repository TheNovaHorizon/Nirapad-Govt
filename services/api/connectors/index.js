// Connector registry. A contract alone connects nothing: only ids listed in CONNECTORS can run,
// and each run re-checks the contract. Restricted sources (CWC, IMD warnings, HMIS) have no
// contract and no connector in Phase 0.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as rainfall from './rainfall.js';
import * as perUnit from './per-unit.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTRACT_DIR = path.resolve(here, '..', '..', '..', 'contracts', 'sources');

export const CONNECTORS = {
  'imerg-early': { kind: 'rainfall', ingest: rainfall.ingestRainfall },
  chirps: { kind: 'rainfall', ingest: rainfall.ingestRainfall },
  'sentinel-1': { kind: 'per-unit', ingest: perUnit.ingestPerUnit },
  'sentinel-2': { kind: 'per-unit', ingest: perUnit.ingestPerUnit },
  'sentinel-2-evi': { kind: 'per-unit', ingest: perUnit.ingestPerUnit },
};

export function loadContracts(dir = CONTRACT_DIR) {
  const out = {};
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    const c = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    out[c.id] = c;
  }
  return out;
}

export function runConnector(id, { csvText, unitIds, retrievedAt, dir = CONTRACT_DIR }) {
  const entry = CONNECTORS[id];
  if (!entry) throw new rainfall.ConnectorRefusal([`no connector is registered for "${id}"`]);
  const contract = loadContracts(dir)[id];
  if (!contract) throw new rainfall.ConnectorRefusal([`no contract for "${id}"`]);
  return entry.ingest({ contract, csvText, unitIds, retrievedAt });
}
