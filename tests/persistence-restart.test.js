// Regression test for audit finding 1: runtime safety state must survive a restart.
// Each property below was created dynamically in application code but was not persisted (SQLite) or not loaded (Neon).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, EMPTY, persistedKeys, setRuntime } from '../services/api/store.js';

const DYNAMIC = {
  killSwitch: { active: true, scope: 'platform', reason: 'test stop', activatedBy: 'a@x', activatedAt: '2026-01-01T00:00:00Z', releasedBy: [] },
  scopedControls: [{ id: 'c1', kind: 'stop', active: true, activatedAt: '2026-01-01T00:00:00Z' }],
  fieldSeen: { 'dev1|sub1': 'sub-1' },
  floodCandidates: { 'unit-1': { trainedAt: '2026-01-02T00:00:00Z', weights: [0.1, 0.2] } },
  floodModels: { 'unit-1': { promotedBy: 'a@x', weights: [0.1, 0.2] } },
  roadNetwork: { version: 3, source: 'osm', edges: 12 },
  breakGlassNotices: [{ id: 'bg-1', account: 'acc', reviewed: false }],
  integrityChecks: [{ at: '2026-01-03T00:00:00Z', ok: true, entries: 4 }],
};

test('every audit-listed dynamic property is declared in EMPTY() with a default', () => {
  const defaults = EMPTY();
  for (const k of Object.keys(DYNAMIC)) assert.ok(k in defaults, `${k} missing from EMPTY()`);
});

test('runtime-created property is included in the persisted key set', () => {
  const data = { ...EMPTY(), brandNewRuntimeProp: { x: 1 } };
  assert.ok(persistedKeys(data).includes('brandNewRuntimeProp'));
  assert.ok(!persistedKeys(data).includes('audit'));
});

test('SQLite store: dynamic safety and operational state survives close and reopen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-persist-'));
  const file = path.join(dir, 'store.db');
  try {
    const first = new Store(file);
    for (const [k, v] of Object.entries(DYNAMIC)) first.data[k] = v;
    first.save();
    first.close();

    const second = new Store(file);
    for (const [k, v] of Object.entries(DYNAMIC)) {
      assert.deepEqual(second.data[k], v, `${k} was not restored after restart`);
    }
    second.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SQLite store: a stop set before a restart is still active after it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-stop-'));
  const file = path.join(dir, 'store.db');
  try {
    const first = new Store(file);
    first.data.killSwitch = { active: true, scope: 'platform', reason: 'incident', activatedBy: 'a@x', activatedAt: 'now', releasedBy: [] };
    first.save();
    first.close();
    const second = new Store(file);
    assert.equal(second.data.killSwitch?.active, true, 'platform kill switch disappeared after restart');
    second.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a runtime handle (blob store) is never persisted, even though it lives on the data object', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-rt-'));
  const file = path.join(dir, 'store.db');
  try {
    const first = new Store(file);
    setRuntime(first.data, 'blobs', { put() {}, get() {} });
    first.data.killSwitch = { active: true, scope: 'platform' };
    first.save();
    first.close();
    const second = new Store(file);
    assert.equal(second.data.blobs, undefined, 'the blob handle was written to state');
    assert.equal(second.data.killSwitch?.active, true);
    second.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
