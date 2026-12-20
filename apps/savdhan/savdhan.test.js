// Contract test: the Durable Object fast path must produce exactly the transitions the core
// state machine produces for the same readings (architecture section 10, "Phase 1 equivalence").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '../../packages/core/index.js';
import { ReachObject, cfgFromLevels } from './reach-object.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const levels = JSON.parse(fs.readFileSync(path.join(here, '../../config/alert-protocol/levels.json'), 'utf8'));
const cfg = cfgFromLevels(levels);

class MemStorage {
  constructor() { this.m = new Map(); }
  async get(k) { return this.m.has(k) ? structuredClone(this.m.get(k)) : undefined; }
  async put(k, v) { this.m.set(k, structuredClone(v)); }
}
const objectFor = (storage) => new ReachObject({ storage }, cfg);

const readingsFor = (event) => {
  const text = fs.readFileSync(path.join(here, `../../data/synthetic/replay/${event}/readings.csv`), 'utf8');
  return core.parseCsv(text).rows.map((r) => ({
    unit_id: r.unit_id,
    observed_at: new Date(r.observed_at).toISOString(),
    stage_m: r.stage_m === '' ? null : Number(r.stage_m),
  }));
};

const key = (t) => `${t.from}>${t.to}@${t.at}`;

for (const event of ['synthetic-event-a', 'synthetic-event-b']) {
  test(`fast path matches the core state machine on ${event}`, async () => {
    const readings = readingsFor(event);
    const expected = core.runSeries('reach-s01', readings.map((r) => ({ observed_at: r.observed_at, stage_m: r.stage_m })), cfg).transitions;
    const obj = objectFor(new MemStorage());
    const got = [];
    for (const r of readings) {
      const res = await obj.ingest(r);
      assert.equal(res.status, 'ok');
      got.push(...res.transitions);
    }
    assert.ok(expected.length > 0, 'the synthetic event must produce transitions');
    assert.deepEqual(got.map(key), expected.map(key));
  });
}

test('a restart from storage continues exactly where it stopped', async () => {
  const readings = readingsFor('synthetic-event-a');
  const expected = core.runSeries('reach-s01', readings.map((r) => ({ observed_at: r.observed_at, stage_m: r.stage_m })), cfg).transitions;
  const storage = new MemStorage();
  const half = Math.floor(readings.length / 2);
  const first = objectFor(storage);
  const got = [];
  for (const r of readings.slice(0, half)) got.push(...(await first.ingest(r)).transitions);
  const second = objectFor(storage); // a fresh object, as after an eviction
  for (const r of readings.slice(half)) got.push(...(await second.ingest(r)).transitions);
  assert.deepEqual(got.map(key), expected.map(key));
});

test('a replayed reading cannot emit a second transition', async () => {
  const readings = readingsFor('synthetic-event-a');
  const obj = objectFor(new MemStorage());
  let count = 0;
  for (const r of readings) {
    count += (await obj.ingest(r)).transitions.length;
    // Deliver the same reading again: it must be ignored, not re-evaluated.
    const again = await obj.ingest(r);
    assert.equal(again.status, 'ignored');
    assert.equal(again.transitions.length, 0);
  }
  const expected = core.runSeries('reach-s01', readings.map((r) => ({ observed_at: r.observed_at, stage_m: r.stage_m })), cfg).transitions;
  assert.equal(count, expected.length);
});

test('bad input is refused before any state changes', async () => {
  const obj = objectFor(new MemStorage());
  await assert.rejects(obj.ingest({ unit_id: 'reach-s01', observed_at: 'not-a-time', stage_m: 70 }), /observed_at/);
  await assert.rejects(obj.ingest({ unit_id: 'Bad Unit', observed_at: '2026-07-01T00:00:00Z', stage_m: 70 }), /unit_id/);
  await assert.rejects(obj.ingest({ unit_id: 'reach-s01', observed_at: '2026-07-01T00:00:00Z', stage_m: 'high' }), /stage_m/);
  assert.equal((await obj.snapshot()).lastAt, null);
});

test('a missing stage is stale and leaves the level unchanged', async () => {
  const obj = objectFor(new MemStorage());
  const r = await obj.ingest({ unit_id: 'reach-s01', observed_at: '2026-07-01T00:00:00Z', stage_m: null });
  assert.equal(r.stale, true);
  assert.equal(r.level, 'NORMAL');
});
