// Generates SYNTHETIC demo data. Nothing here is real monitoring data.
// Deterministic (seeded) so the output is reproducible. Every row is marked data_class=synthetic.
// Run: node tools/scripts/generate-synthetic.js
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = path.join(root, 'data', 'synthetic');

let seed = 20260701;
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const r2 = (x) => Math.round(x * 100) / 100;
const iso = (ms) => new Date(ms).toISOString().replace('.000Z', 'Z');
const csv = (headers, rows) => [headers.join(','), ...rows.map((r) => headers.map((h) => (r[h] ?? '')).join(','))].join('\n') + '\n';

// Units: two synthetic reaches with demo thresholds, four synthetic wards.
// lat/lon are positions on a FICTIONAL grid (0.09 to 0.17 degrees), not real locations.
const units = [
  { unit_id: 'reach-s01', name: 'Synthetic reach S-01', kind: 'reach', district: 'pilot-varanasi', watch_m: 70.5, warning_m: 71.2, emergency_m: 71.8, population: '', lat: 0.12, lon: 0.10, data_class: 'synthetic' },
  { unit_id: 'reach-s02', name: 'Synthetic reach S-02', kind: 'reach', district: 'pilot-varanasi', watch_m: 69.8, warning_m: 70.6, emergency_m: 71.2, population: '', lat: 0.10, lon: 0.14, data_class: 'synthetic' },
  { unit_id: 'ward-w1', name: 'Synthetic ward W1', kind: 'ward', district: 'pilot-varanasi', watch_m: '', warning_m: '', emergency_m: '', population: 42000, lat: 0.14, lon: 0.12, data_class: 'synthetic' },
  { unit_id: 'ward-w2', name: 'Synthetic ward W2', kind: 'ward', district: 'pilot-varanasi', watch_m: '', warning_m: '', emergency_m: '', population: 31000, lat: 0.13, lon: 0.16, data_class: 'synthetic' },
  { unit_id: 'ward-w3', name: 'Synthetic ward W3', kind: 'ward', district: 'pilot-varanasi', watch_m: '', warning_m: '', emergency_m: '', population: 27000, lat: 0.11, lon: 0.17, data_class: 'synthetic' },
  { unit_id: 'ward-w4', name: 'Synthetic ward W4', kind: 'ward', district: 'pilot-varanasi', watch_m: '', warning_m: '', emergency_m: '', population: 18000, lat: 0.09, lon: 0.13, data_class: 'synthetic' },
];
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'units.csv'), csv(Object.keys(units[0]), units));

// Components: W1 has all six, W2 five, W3 four (partial), W4 three (insufficient data).
const comps = [];
const compNames = ['service_access', 'hazard_exposure', 'environmental_quality', 'agricultural_stability', 'urban_environment', 'climate_vulnerability'];
const have = { 'ward-w1': 6, 'ward-w2': 5, 'ward-w3': 4, 'ward-w4': 3 };
for (const [uid, n] of Object.entries(have)) {
  compNames.slice(0, n).forEach((c, i) => {
    comps.push({ unit_id: uid, component: c, value: Math.round(30 + rnd() * 60), source: 'synthetic-generator', data_date: '2026-07-01', data_class: 'synthetic' });
  });
}
fs.writeFileSync(path.join(out, 'components.csv'), csv(['unit_id', 'component', 'value', 'source', 'data_date', 'data_class'], comps));

// Hourly gauge series for both reaches, 2026-07-01 to 2026-07-10, with one surge and one gap.
const start = Date.parse('2026-07-01T00:00:00Z');
const readingRows = [];
for (const [uid, base] of [['reach-s01', 69.4], ['reach-s02', 69.0]]) {
  for (let h = 0; h < 24 * 10; h++) {
    const t = start + h * 3600e3;
    const diurnal = 0.25 * Math.sin((2 * Math.PI * h) / 24);
    const surge = 2.6 * Math.exp(-((h - 110) ** 2) / 180) + 1.1 * Math.exp(-((h - 205) ** 2) / 120);
    const noise = (rnd() - 0.5) * 0.06;
    const gap = uid === 'reach-s01' && h === 60;
    readingRows.push({
      unit_id: uid,
      observed_at: iso(t),
      stage_m: gap ? '' : r2(base + diurnal + surge + noise),
      rainfall_mm: r2(Math.max(0, 6 * Math.exp(-((h - 108) ** 2) / 60) + rnd() * 0.5)),
      source: 'synthetic-generator',
      data_class: 'synthetic',
    });
  }
}
fs.writeFileSync(path.join(out, 'readings.csv'), csv(['unit_id', 'observed_at', 'stage_m', 'rainfall_mm', 'source', 'data_class'], readingRows));

// Two synthetic replay events with synthetic reference warnings. These are NOT the 2013 or 2019
// seasons; the official records are required for the real Phase 0 replay.
const events = [
  { name: 'synthetic-event-a', peak: 110, warnAt: 112 },
  { name: 'synthetic-event-b', peak: 205, warnAt: 209 },
];
for (const ev of events) {
  const dir = path.join(out, 'replay', ev.name);
  fs.mkdirSync(dir, { recursive: true });
  const rows = [];
  for (let h = 0; h < 24 * 14; h++) {
    const t = start + h * 3600e3;
    const surge = 2.9 * Math.exp(-((h - ev.peak) ** 2) / 200);
    rows.push({ unit_id: 'reach-s01', observed_at: iso(t), stage_m: r2(69.5 + surge + (rnd() - 0.5) * 0.05), data_class: 'synthetic' });
  }
  fs.writeFileSync(path.join(dir, 'readings.csv'), csv(['unit_id', 'observed_at', 'stage_m', 'data_class'], rows));
  fs.writeFileSync(
    path.join(dir, 'reference_warnings.csv'),
    csv(['issued_at', 'source', 'data_class'], [{ issued_at: iso(start + ev.warnAt * 3600e3), source: 'synthetic-reference', data_class: 'synthetic' }]),
  );
}
console.log('synthetic data written to', path.relative(root, out));
