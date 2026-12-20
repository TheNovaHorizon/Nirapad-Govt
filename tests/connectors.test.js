// Connector tests: column mapping, rate conversion, validation, duplicate handling, stale flags,
// refusal of non-connectable sources, and the registry. Written in a session that did not run them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ingestRainfall, assertConnectable, ConnectorRefusal } from '../services/api/connectors/rainfall.js';
import { loadContracts, runConnector } from '../services/api/connectors/index.js';
import { ingestPerUnit } from '../services/api/connectors/per-unit.js';

const contracts = loadContracts();
const imerg = contracts['imerg-early'];
const chirps = contracts.chirps;
const UNITS = new Set(['reach-a', 'ward-b']);
const NOW = '2026-07-01T06:00:00Z';

test('IMERG rate is converted to a 30-minute depth with provenance attached', () => {
  const csv = 'unit_id,time_utc,precip_mm_h\nreach-a,2026-07-01T05:30:00Z,4\n';
  const out = ingestRainfall({ contract: imerg, csvText: csv, unitIds: UNITS, retrievedAt: NOW });
  assert.equal(out.accepted.length, 1);
  assert.equal(out.accepted[0].rainfall_mm, 2);
  assert.ok(out.accepted[0].quality_flags.includes('rate-converted'));
  assert.equal(out.accepted[0].source, 'imerg-early');
  assert.equal(out.accepted[0].data_class, 'public');
  assert.equal(out.provenance.licence, imerg.licence);
  assert.equal(out.provenance.retrieved_at, NOW);
});

test('bad rows are reported with reasons, not silently dropped', () => {
  const csv = [
    'unit_id,time_utc,precip_mm_h',
    'reach-a,2026-07-01T05:00:00Z,1',
    'reach-a,2026-07-01T05:00:00Z,1',
    'ghost,2026-07-01T05:00:00Z,1',
    'reach-a,not-a-time,1',
    'reach-a,2026-07-01T04:30:00Z,-2',
    'reach-a,2026-07-01T04:00:00Z,',
  ].join('\n');
  const out = ingestRainfall({ contract: imerg, csvText: csv, unitIds: UNITS, retrievedAt: NOW });
  assert.equal(out.accepted.length, 1);
  assert.equal(out.rejected.length, 5);
  const text = out.rejected.map((r) => r.errors.join(' ')).join(' | ');
  assert.match(text, /duplicate/);
  assert.match(text, /unknown unit_id/);
  assert.match(text, /observed_at/);
  assert.match(text, /rainfall_mm invalid/);
  assert.match(text, /rainfall_mm missing/);
});

test('rows older than the contract allows are kept and flagged stale', () => {
  const csv = 'unit_id,date,precip_mm\nward-b,2026-06-20,12\n';
  const out = ingestRainfall({ contract: chirps, csvText: csv, unitIds: UNITS, retrievedAt: NOW });
  assert.equal(out.accepted.length, 1);
  assert.equal(out.accepted[0].rainfall_mm, 12);
  assert.ok(out.accepted[0].quality_flags.includes('stale') === false, 'CHIRPS threshold is 42 days');
  const old = ingestRainfall({
    contract: imerg,
    csvText: 'unit_id,time_utc,precip_mm_h\nreach-a,2026-06-20T00:00:00Z,1\n',
    unitIds: UNITS,
    retrievedAt: NOW,
  });
  assert.ok(old.accepted[0].quality_flags.includes('stale'));
});

test('a missing mapped column rejects the whole file with a clear reason', () => {
  const out = ingestRainfall({
    contract: imerg,
    csvText: 'unit_id,time_utc\nreach-a,2026-07-01T05:00:00Z\n',
    unitIds: UNITS,
    retrievedAt: NOW,
  });
  assert.equal(out.accepted.length, 0);
  assert.match(out.rejected[0].errors[0], /missing columns: precip_mm_h/);
});

test('restricted, ineligible or unlicensed sources are refused', () => {
  assert.throws(() => assertConnectable({ ...imerg, class: 'restricted' }), ConnectorRefusal);
  assert.throws(() => assertConnectable({ ...imerg, phase0Eligible: false }), ConnectorRefusal);
  assert.throws(() => assertConnectable({ ...imerg, licence: '' }), ConnectorRefusal);
  assert.throws(() => assertConnectable({ ...imerg, columns: null }), ConnectorRefusal);
});

test('an invalid retrieval time is refused rather than guessed', () => {
  assert.throws(
    () => ingestRainfall({ contract: imerg, csvText: 'unit_id,time_utc,precip_mm_h\n', unitIds: UNITS, retrievedAt: 'soon' }),
    ConnectorRefusal,
  );
});

test('the registry runs only registered connectors and refuses the rest', () => {
  const csv = 'unit_id,time_utc,precip_mm_h\nreach-a,2026-07-01T05:30:00Z,4\n';
  const ok = runConnector('imerg-early', { csvText: csv, unitIds: UNITS, retrievedAt: NOW });
  assert.equal(ok.accepted.length, 1);
  assert.throws(() => runConnector('cwc-gauges', { csvText: csv, unitIds: UNITS, retrievedAt: NOW }), ConnectorRefusal);
  assert.throws(() => runConnector('hmis', { csvText: csv, unitIds: UNITS, retrievedAt: NOW }), ConnectorRefusal);
});

test('Sentinel-1 flood extent is range checked, keyed by scene and flagged stale when old', () => {
  const s1 = contracts['sentinel-1'];
  const csv = [
    'unit_id,acquired_at,flood_extent_fraction,scene_id',
    'reach-a,2026-06-30T05:00:00Z,0.42,S1A_001',
    'reach-a,2026-06-30T05:00:00Z,0.42,S1A_001',
    'reach-a,2026-06-30T06:00:00Z,1.5,S1A_002',
    'ward-b,2026-06-30T06:00:00Z,0.1,',
  ].join('\n');
  const out = ingestPerUnit({ contract: s1, csvText: csv, unitIds: UNITS, retrievedAt: NOW });
  assert.equal(out.accepted.length, 1);
  assert.equal(out.accepted[0].metric, 'flood_extent_fraction');
  assert.equal(out.accepted[0].value, 0.42);
  assert.equal(out.accepted[0].scene_id, 'S1A_001');
  assert.equal(out.rejected.length, 3);
  assert.match(out.rejected.map((r) => r.errors.join(' ')).join(' | '), /outside 0 to 1/);
  assert.match(out.rejected.map((r) => r.errors.join(' ')).join(' | '), /scene_id missing/);
  assert.match(out.rejected.map((r) => r.errors.join(' ')).join(' | '), /duplicate/);
});

test('Sentinel-2 NDVI accepts negative values within -1 to 1 and rejects values outside', () => {
  const s2 = contracts['sentinel-2'];
  const csv = 'unit_id,acquired_at,ndvi_mean,scene_id\nward-b,2026-06-29T00:00:00Z,-0.2,S2B_9\nward-b,2026-06-29T06:00:00Z,2.1,S2B_9\n';
  const out = ingestPerUnit({ contract: s2, csvText: csv, unitIds: UNITS, retrievedAt: NOW });
  assert.equal(out.accepted.length, 1);
  assert.equal(out.accepted[0].value, -0.2);
  assert.equal(out.rejected.length, 1);
});

test('the registry now runs the Sentinel connectors', () => {
  const csv = 'unit_id,acquired_at,flood_extent_fraction,scene_id\nreach-a,2026-06-30T05:00:00Z,0.3,S1A_003\n';
  const out = runConnector('sentinel-1', { csvText: csv, unitIds: UNITS, retrievedAt: NOW });
  assert.equal(out.accepted.length, 1);
});
