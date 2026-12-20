// Per-unit observation connector (Sentinel-1 flood extent, Sentinel-2 mean NDVI) for Phase 0.
// The input is a per-unit, per-scene table that a batch job has already produced from the rasters.
// This module reads no rasters and fetches nothing. It maps columns, checks the value range from the
// contract, validates unit and time, flags stale rows (kept and shown), refuses duplicates, and attaches provenance.
import * as core from '../../../packages/core/index.js';
import { assertConnectable, ConnectorRefusal } from './rainfall.js';

export const CONNECTOR_VERSION = '0.1.0';

export function ingestPerUnit({ contract, csvText, unitIds, retrievedAt = new Date().toISOString() }) {
  assertConnectable(contract);
  if (typeof contract.metric !== 'string' || !contract.metric) throw new ConnectorRefusal(['metric missing']);
  if (!(Number.isFinite(contract.value_min) && Number.isFinite(contract.value_max) && contract.value_min < contract.value_max)) {
    throw new ConnectorRefusal(['value_min and value_max must be numbers with value_min < value_max']);
  }
  const retrievedMs = Date.parse(retrievedAt);
  if (Number.isNaN(retrievedMs)) throw new ConnectorRefusal(['retrievedAt is not a valid timestamp']);

  const cols = contract.columns;
  const provenance = {
    source_id: contract.id,
    source_version: contract.version ?? null,
    connector: 'per-unit',
    connector_version: CONNECTOR_VERSION,
    metric: contract.metric,
    licence: contract.licence,
    latency_note: contract.latency_note ?? null,
    retrieved_at: retrievedAt,
  };

  const { headers, rows } = core.parseCsv(csvText);
  const mapped = Object.values(cols).filter(Boolean);
  const missing = mapped.filter((c) => !headers.includes(c));
  if (missing.length) {
    return { provenance, accepted: [], rejected: [{ line: 1, errors: [`missing columns: ${missing.join(', ')}`] }] };
  }

  const accepted = [];
  const rejected = [];
  const seen = new Set();
  for (const r of rows) {
    const errors = [];
    const unit = r[cols.unit_id];
    const t = Date.parse(r[cols.observed_at]);
    const raw = r[cols.value];
    const v = Number(raw);
    if (!unitIds.has(unit)) errors.push('unknown unit_id');
    if (Number.isNaN(t)) errors.push('observed_at is not a valid timestamp');
    if (raw === undefined || raw === '') errors.push('value missing');
    else if (!Number.isFinite(v)) errors.push('value is not numeric');
    else if (v < contract.value_min || v > contract.value_max) {
      errors.push(`value outside ${contract.value_min} to ${contract.value_max}`);
    }
    const scene = cols.scene_id ? r[cols.scene_id] : null;
    if (cols.scene_id && !scene) errors.push('scene_id missing');
    if (errors.length) {
      rejected.push({ line: r._line, errors });
      continue;
    }

    const observedAt = new Date(t).toISOString();
    const key = `${unit}|${observedAt}`;
    if (seen.has(key)) {
      rejected.push({ line: r._line, errors: ['duplicate unit and time in this file'] });
      continue;
    }
    seen.add(key);

    const flags = [];
    const ageH = (retrievedMs - t) / 3.6e6;
    if (contract.max_age_hours != null && ageH > contract.max_age_hours) flags.push('stale');

    accepted.push({
      unit_id: unit,
      observed_at: observedAt,
      metric: contract.metric,
      value: v,
      scene_id: scene,
      source: contract.id,
      data_class: contract.class,
      quality_flags: flags,
      retrieved_at: retrievedAt,
      connector_version: CONNECTOR_VERSION,
      source_version: provenance.source_version,
    });
  }
  return { provenance, accepted, rejected };
}
