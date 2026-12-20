// Rainfall connectors (IMERG Early, CHIRPS) for Phase 0, architecture sections 3 and 4.
// The input is an area-averaged table per unit that the batch job has already produced.
// This module fetches nothing and reads no rasters. It maps columns, applies the contract's
// value_scale, validates each row with the core reading rules, flags stale rows (shown, never hidden),
// and attaches provenance. Rows that fail are reported, not silently dropped.
import * as core from '../../../packages/core/index.js';

export const CONNECTOR_VERSION = '0.1.0';

export class ConnectorRefusal extends Error {
  constructor(problems) {
    super(`connector refused: ${problems.join('; ')}`);
    this.name = 'ConnectorRefusal';
    this.problems = problems;
  }
}

// A contract must be public, Phase 0 eligible, licensed and column-mapped before any data is accepted.
export function assertConnectable(contract) {
  if (!contract || typeof contract !== 'object') throw new ConnectorRefusal(['no contract']);
  const p = [];
  if (!contract.id) p.push('id missing');
  if (contract.class !== 'public') p.push(`class "${contract.class}" is not connectable in Phase 0`);
  if (contract.phase0Eligible !== true) p.push('source is not Phase 0 eligible');
  if (typeof contract.licence !== 'string' || !contract.licence.trim()) p.push('licence field missing');
  if (!contract.columns || typeof contract.columns !== 'object') p.push('column mapping missing');
  if (p.length) throw new ConnectorRefusal(p);
  return contract;
}

export function ingestRainfall({ contract, csvText, unitIds, retrievedAt = new Date().toISOString() }) {
  assertConnectable(contract);
  if (!(Number.isFinite(contract.value_scale) && contract.value_scale > 0)) throw new ConnectorRefusal(['value_scale must be a positive number']);
  const retrievedMs = Date.parse(retrievedAt);
  if (Number.isNaN(retrievedMs)) throw new ConnectorRefusal(['retrievedAt is not a valid timestamp']);

  const { columns, value_scale: scale } = contract;
  const provenance = {
    source_id: contract.id,
    source_version: contract.version ?? null,
    connector: 'rainfall',
    connector_version: CONNECTOR_VERSION,
    licence: contract.licence,
    latency_note: contract.latency_note ?? null,
    retrieved_at: retrievedAt,
  };

  const { headers, rows } = core.parseCsv(csvText);
  const missing = Object.values(columns).filter((c) => !headers.includes(c));
  if (missing.length) {
    return { provenance, accepted: [], rejected: [{ line: 1, errors: [`missing columns: ${missing.join(', ')}`] }] };
  }

  const accepted = [];
  const rejected = [];
  const seen = new Set();
  for (const r of rows) {
    const raw = r[columns.rainfall_mm];
    if (raw === undefined || raw === '') {
      rejected.push({ line: r._line, errors: ['rainfall_mm missing'] });
      continue;
    }
    const scaled = String(Number(raw) * scale);
    const v = core.validateReading(
      {
        unit_id: r[columns.unit_id],
        observed_at: r[columns.observed_at],
        stage_m: '',
        rainfall_mm: scaled,
        data_class: contract.class,
        source: contract.id,
      },
      unitIds,
    );
    if (!v.ok) {
      rejected.push({ line: r._line, errors: v.errors });
      continue;
    }
    const key = `${v.value.unit_id}|${v.value.observed_at}`;
    if (seen.has(key)) {
      rejected.push({ line: r._line, errors: ['duplicate unit and time in this file'] });
      continue;
    }
    seen.add(key);

    const flags = [];
    if (scale !== 1) flags.push('rate-converted');
    const ageH = (retrievedMs - Date.parse(v.value.observed_at)) / 3.6e6;
    if (contract.max_age_hours != null && ageH > contract.max_age_hours) flags.push('stale');

    accepted.push({
      ...v.value,
      quality_flags: flags,
      retrieved_at: retrievedAt,
      connector_version: CONNECTOR_VERSION,
      source_version: provenance.source_version,
    });
  }
  return { provenance, accepted, rejected };
}
