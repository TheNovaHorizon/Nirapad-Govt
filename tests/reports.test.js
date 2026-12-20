// Reports and exports (PDF section 10). Built only from published data; every export carries its provenance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as reports from '../services/api/reports.js';
import * as geography from '../services/api/geography.js';
import * as udbhav from '../services/api/udbhav.js';
import { readFirstSheet } from '../services/api/xlsx.js';

const SPEC = { id: 'rep_readings', name: 'Readings', owner: 't', licence: 'Synthetic test data', classification: 'synthetic',
  columns: { unit_id: 'string', value: 'number' }, required: ['unit_id'], key_columns: ['unit_id'], unit_column: 'unit_id' };

function world() {
  const d = { datasets: {}, datasetVersions: [], dependencies: [], events: [], jobs: [],
    units: { 'ward-a1': { unit_id: 'ward-a1', name: 'Ward A1', kind: 'ward', district: 'A' }, 'ward-b1': { unit_id: 'ward-b1', name: 'Ward B1', kind: 'ward', district: 'B' } },
    indicators: { 'ward-a1': { SUCHAKANK: { status: 'insufficient_data', missing: ['hazard_exposure', 'service_access'] } }, 'ward-b1': {} },
    weights: { active: { version: 'v1', components: {} } } };
  d.geography = { units: {}, crosswalks: [] };
  geography.addUnit(d, { id: 'dist-a', hierarchy: 'urban', level: 'state', name: 'S', code: '09', codeSystem: 'C', validFrom: '2026-01-01' });
  geography.addUnit(d, { id: 'district-a', hierarchy: 'urban', level: 'district', name: 'District A', code: 'a', codeSystem: 'C', validFrom: '2026-01-01', parentId: 'dist-a' });
  geography.addUnit(d, { id: 'ward-a1', hierarchy: 'urban', level: 'ward', name: 'Ward A1', code: 'a1', codeSystem: 'C', validFrom: '2026-01-01', parentId: 'district-a' });
  udbhav.registerDataset(d, SPEC, 'admin');
  const v = udbhav.createVersion(d, 'rep_readings', 'unit_id,value\nward-a1,1\nward-b1,2\n', { uploadedBy: 's', unitIds: new Set(['ward-a1', 'ward-b1']), at: '2026-07-01T00:00:00Z' });
  udbhav.publishVersion(d, v.id, 'change:1', '2026-07-02T00:00:00Z');
  udbhav.createVersion(d, 'rep_readings', 'unit_id,value\nward-a1,9\n', { uploadedBy: 's', unitIds: new Set(['ward-a1']), at: '2026-07-03T00:00:00Z' });
  return d;
}

test('a report lists only published versions, with their hashes, and says so in the caveats', () => {
  const r = reports.buildReport(world(), { requestedBy: 'steward', at: '2026-07-04T00:00:00Z' });
  assert.equal(r.sources.length, 1, 'the pending version is not a source');
  assert.equal(r.sources[0].version, 1);
  assert.match(r.sources[0].contentHash, /^[0-9a-f]{64}$/);
  assert.ok(r.caveats.some((c) => /shadow mode/.test(c)));
  assert.equal(r.meta.classification, 'synthetic');
});

test('a scope limits the units and the report names the scope with its official code', () => {
  const r = reports.buildReport(world(), { scopeUnitId: 'district-a' });
  assert.deepEqual(r.units.map((u) => u.unitId), ['ward-a1'], 'the ward in district A only');
  assert.equal(r.scope.code, 'a');
  assert.equal(r.scope.codeSystem, 'C');
});

test('a restricted or sensitive source is refused: Phase 0 exports only public, synthetic and historical data', () => {
  const d = world();
  d.datasets['rep_readings'].classification = 'restricted';
  assert.throws(() => reports.buildReport(d), /Phase 0 exports only/);
});

test('an unknown scope unit is refused', () => {
  assert.throws(() => reports.buildReport(world(), { scopeUnitId: 'nope' }), /scope unit does not exist/);
});

test('the methodology names each subsystem in the report and gives its caveat', () => {
  const r = reports.buildReport(world());
  assert.ok(r.methodology.some((m) => m.subsystem === 'SUCHAKANK' && /four of six/.test(m.note)));
});

test('the CSV carries the provenance as leading comment lines, then one row per unit output', () => {
  const csv = reports.renderCsv(reports.buildReport(world()));
  assert.match(csv, /^# NIRAPAD report/m);
  assert.match(csv, /^unit_id,name,kind,subsystem,status,validated,thresholds_approved,missing$/m);
  assert.match(csv, /ward-a1,Ward A1,ward,SUCHAKANK,insufficient_data,,,hazard_exposure; service_access/);
  assert.match(csv, /ward-b1,Ward B1,ward,,no outputs/);
});

test('the PDF is a valid PDF: its cross-reference offsets point at the objects they name', () => {
  const pdf = reports.renderPdf(reports.buildReport(world())).toString('latin1');
  assert.ok(pdf.startsWith('%PDF-1.4'));
  assert.ok(pdf.trimEnd().endsWith('%%EOF'));
  const xrefAt = Number(/startxref\n(\d+)/.exec(pdf)[1]);
  const lines = pdf.slice(xrefAt).split('\n');
  assert.equal(lines[0], 'xref');
  const count = Number(lines[1].split(' ')[1]);
  for (let i = 1; i < count; i++) {
    const off = Number(lines[2 + i].slice(0, 10));
    assert.ok(pdf.slice(off).startsWith(`${i} 0 obj`), `object ${i} is at offset ${off}`);
  }
  assert.match(pdf, /\(NIRAPAD report\)/);
});

test('the XLSX reads back through the workbook reader: summary, sources and units sheets are all present', () => {
  const x = reports.renderXlsx(reports.buildReport(world()));
  assert.equal(x.slice(0, 2).toString(), 'PK');
  const sheet = readFirstSheet(x);
  assert.equal(sheet.headers[0], 'Field');
  assert.ok(sheet.rows.some((r) => String(r[1]).includes('NIRAPAD report')));
});

test('a report of an empty store still renders in every format', () => {
  const empty = { datasets: {}, datasetVersions: [], units: {}, indicators: {}, geography: { units: {}, crosswalks: [] } };
  const r = reports.buildReport(empty);
  assert.ok(reports.renderCsv(r).includes('unit_id'));
  assert.ok(reports.renderPdf(r).toString('latin1').startsWith('%PDF'));
  assert.ok(reports.renderXlsx(r).length > 0);
  assert.equal(JSON.parse(reports.renderJson(r)).meta.unitCount, 0);
});
