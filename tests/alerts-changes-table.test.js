// Alerts (keyed map) and change requests (list) as relational rows (D3). Needs NIRAPAD_TEST_PG_URL (PostgreSQL superuser).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPgStore, PgClient } from '../services/api/store-pg.js';

const URL_ = process.env.NIRAPAD_TEST_PG_URL;
const tag = `${Date.now()}`;

test('an alert and a change request are rows with status columns, survive a restart, and their changes reach the table', { skip: !URL_ && 'set NIRAPAD_TEST_PG_URL to run' }, async () => {
  const a = await openPgStore(URL_);
  a.data.alerts[`alert-${tag}`] = { id: `alert-${tag}`, level: 'WARNING', status: 'pending_approval', createdAt: new Date().toISOString(), approvals: [] };
  a.data.changes.push({ id: `cr-${tag}`, type: 'dataset.publish', status: 'submitted', requestedBy: 'steward@table.test', payload: {} });
  await a.flush();
  await a.close?.().catch(() => {});

  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const [al] = await client.query('SELECT level, status FROM nirapad_alerts WHERE id = $1', [`alert-${tag}`]);
    assert.equal(al.status, 'pending_approval', 'the alert status is a column');
    const [cr] = await client.query('SELECT type, status, requested_by FROM nirapad_changes WHERE id = $1', [`cr-${tag}`]);
    assert.equal(cr.status, 'submitted');
    assert.equal(cr.requested_by, 'steward@table.test');

    const b = await openPgStore(URL_);
    assert.equal(b.data.alerts[`alert-${tag}`].level, 'WARNING', 'the alert loads as a keyed record');
    const cb = b.data.changes.find((c) => c.id === `cr-${tag}`);
    assert.ok(cb, 'the change request loads');
    b.data.alerts[`alert-${tag}`].status = 'shadow_approved';
    cb.status = 'applied';
    await b.flush();
    await b.close?.().catch(() => {});
    const [al2] = await client.query('SELECT status FROM nirapad_alerts WHERE id = $1', [`alert-${tag}`]);
    assert.equal(al2.status, 'shadow_approved', 'an alert status change reaches its column');
    const [cr2] = await client.query('SELECT status FROM nirapad_changes WHERE id = $1', [`cr-${tag}`]);
    assert.equal(cr2.status, 'applied', 'a change request status change reaches its column');

    const c = await openPgStore(URL_);
    delete c.data.alerts[`alert-${tag}`];
    await c.flush();
    await c.close?.().catch(() => {});
    const gone = await client.query('SELECT id FROM nirapad_alerts WHERE id = $1', [`alert-${tag}`]);
    assert.equal(gone.length, 0, 'a removed alert is removed from the table');
    await client.query('DELETE FROM nirapad_changes WHERE id = $1', [`cr-${tag}`]);
  } finally {
    await client.close();
  }
});

test('alerts kept as a JSON copy before the migration are merged into rows once, and the old copy is retired', { skip: !URL_ && 'set NIRAPAD_TEST_PG_URL to run' }, async () => {
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const legacyId = `alert-legacy-${tag}`;
    const prior = await client.query("SELECT value FROM nirapad_state WHERE key = 'alerts'");
    const others = prior[0] ? JSON.parse(prior[0].value) : {};
    await client.query("INSERT INTO nirapad_state (key, value) VALUES ('alerts', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [JSON.stringify({ ...others, [legacyId]: { id: legacyId, level: 'EMERGENCY', status: 'pending_approval', createdAt: new Date().toISOString(), approvals: [] } })]);
    const s = await openPgStore(URL_);
    assert.ok(s.data.alerts[legacyId], 'the legacy alert is loaded');
    await s.flush();
    await s.close?.().catch(() => {});
    const rows = await client.query('SELECT id FROM nirapad_alerts WHERE id = $1', [legacyId]);
    assert.equal(rows.length, 1, 'the legacy alert now has a row');
    const left = await client.query("SELECT value FROM nirapad_state WHERE key = 'alerts'");
    assert.equal(left.length, 0, 'the old JSON copy is retired');
    await client.query('DELETE FROM nirapad_alerts WHERE id = $1', [legacyId]);
  } finally {
    await client.close();
  }
});
