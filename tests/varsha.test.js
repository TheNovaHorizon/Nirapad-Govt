// VARSHA-DRISHTI flood hazard: composite score, partial and stale states, insufficient data, and that only fresh
// hazard feeds SUCHAKANK. Pure functions, no server. Not run in this session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeHazard } from '../services/api/varsha.js';
import { runVarsha } from '../services/api/recalc.js';

const unit = { unit_id: 'reach-a', population: 1000, watch_m: 70, warning_m: 71, emergency_m: 72 };
const NOW = '2026-07-01T06:00:00Z';

test('rainfall over 24 hours and stage against thresholds combine into one score', () => {
  const data = {
    units: { 'reach-a': unit },
    readings: [
      { unit_id: 'reach-a', observed_at: '2026-07-01T02:00:00Z', rainfall_mm: 30, stage_m: 71.5 },
      { unit_id: 'reach-a', observed_at: '2026-07-01T05:00:00Z', rainfall_mm: 30, stage_m: 71.5 },
    ],
  };
  const h = computeHazard(data, 'reach-a', NOW);
  // rain: 60 mm of 100 mm reference = 60; stage: (71.5-70)/(72-70) = 75; mean 67.5.
  assert.equal(h.status, 'ok');
  assert.equal(h.score, 67.5);
  assert.equal(h.detail.stage.level, 'WARNING');
  assert.equal(h.validated, false);
  assert.equal(h.thresholdsApproved, false);
});

test('a unit with rainfall but no stage thresholds is partial and says what is missing', () => {
  const data = {
    units: { 'reach-a': { unit_id: 'reach-a' } },
    readings: [{ unit_id: 'reach-a', observed_at: '2026-07-01T05:00:00Z', rainfall_mm: 50 }],
  };
  const h = computeHazard(data, 'reach-a', NOW);
  assert.equal(h.status, 'partial');
  assert.equal(h.score, 50);
  assert.ok(h.missing.some((m) => m.includes('stage')));
});

test('a latest reading older than three hours is stale, not normal', () => {
  const data = {
    units: { 'reach-a': unit },
    readings: [{ unit_id: 'reach-a', observed_at: '2026-07-01T00:00:00Z', rainfall_mm: 10, stage_m: 70.2 }],
  };
  assert.equal(computeHazard(data, 'reach-a', NOW).status, 'stale');
});

test('no readings or no unit gives insufficient data', () => {
  assert.equal(computeHazard({ units: { 'reach-a': unit }, readings: [] }, 'reach-a', NOW).status, 'insufficient_data');
  assert.equal(computeHazard({ units: {}, readings: [] }, 'ghost', NOW).status, 'insufficient_data');
});

test('only fresh hazard feeds SUCHAKANK as hazard_exposure', () => {
  const weights = { active: { version: 'v1', components: { service_access: 0.2, hazard_exposure: 0.2, environmental_quality: 0.15, agricultural_stability: 0.15, urban_environment: 0.15, climate_vulnerability: 0.15 } } };
  const fresh = {
    units: { 'reach-a': unit },
    weights,
    indicators: {},
    jobs: [],
    readings: [{ unit_id: 'reach-a', observed_at: '2026-07-01T05:00:00Z', rainfall_mm: 50, stage_m: 71 }],
  };
  runVarsha(fresh, ['reach-a'], NOW);
  assert.ok(!fresh.indicators['reach-a'].SUCHAKANK.missing.includes('hazard_exposure'));

  const stale = {
    ...fresh,
    indicators: {},
    jobs: [],
    readings: [{ unit_id: 'reach-a', observed_at: '2026-06-30T00:00:00Z', rainfall_mm: 50, stage_m: 71 }],
  };
  runVarsha(stale, ['reach-a'], NOW);
  assert.ok(stale.indicators['reach-a'].SUCHAKANK.missing.includes('hazard_exposure'));
  assert.equal(stale.jobs[0].status, 'completed');
});
