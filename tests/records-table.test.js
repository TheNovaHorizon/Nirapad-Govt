// The generic record table (D3): the remaining collections survive a restart with their order, duplicates, removals,
// nested geography and the one-time move from the old JSON copy. Needs NIRAPAD_TEST_PG_URL (PostgreSQL superuser).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPgStore, PgClient } from '../services/api/store-pg.js';

const URL_ = process.env.NIRAPAD_TEST_PG_URL;
const tag = `${Date.now()}`;
const skip = !URL_ && 'set NIRAPAD_TEST_PG_URL to run';

test('records of several kinds survive a restart in order, and removals and changes reach the table', { skip }, async () => {
  const a = await openPgStore(URL_);
  a.data.quarantine.push({ id: `q-${tag}-1`, uploadId: 'up', kind: 'readings', reason: 'bad', at: '2026-06-01T00:00:00Z' });
  a.data.quarantine.push({ id: `q-${tag}-2`, uploadId: 'up', kind: 'readings', reason: 'worse', at: '2026-06-01T00:00:01Z' });
  a.data.units[`u-${tag}`] = { unit_id: `u-${tag}`, id: `u-${tag}`, district: `d-${tag}`, level: 'ward' };
  a.data.readings.push({ unit_id: `u-${tag}`, observed_at: '2026-06-01T00:00:00Z', value: 3 });
  a.data.dependencies.push({ datasetId: `ds-${tag}`, subsystem: 'x', type: 'input' });
  a.data.dependencies.push({ datasetId: `ds-${tag}`, subsystem: 'x', type: 'input' });
  a.data.datasets[`ds-${tag}`] = { name: 'Test dataset', columns: ['a'] };
  a.data.geography.units[`geo-${tag}`] = { id: `geo-${tag}`, name: 'Test unit', level: 'district' };
  await a.flush();
  await a.close?.().catch(() => {});

  const b = await openPgStore(URL_);
  assert.deepEqual(b.data.quarantine.filter((q) => q.id.startsWith(`q-${tag}`)).map((q) => q.reason), ['bad', 'worse'], 'order is kept');
  assert.equal(b.data.readings.find((r) => r.unit_id === `u-${tag}`).value, 3, 'a natural key record loads');
  assert.equal(b.data.dependencies.filter((d) => d.datasetId === `ds-${tag}`).length, 2, 'identical records are both kept');
  assert.equal(b.data.datasets[`ds-${tag}`].name, 'Test dataset', 'a keyed map entry loads under its key');
  assert.equal(b.data.geography.units[`geo-${tag}`].name, 'Test unit', 'the geography hierarchy is read from its own rows');

  b.data.quarantine = b.data.quarantine.filter((q) => q.id !== `q-${tag}-1`);
  b.data.readings.find((r) => r.unit_id === `u-${tag}`).value = 9;
  delete b.data.datasets[`ds-${tag}`];
  await b.flush();
  await b.close?.().catch(() => {});

  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const q = await client.query("SELECT key FROM nirapad_quarantine WHERE key LIKE $1", [`q-${tag}%`]);
    assert.deepEqual(q.map((r) => r.key), [`q-${tag}-2`], 'a removed record is removed from its table');
    const r = await client.query("SELECT body FROM nirapad_readings WHERE key = $1", [`u-${tag}|2026-06-01T00:00:00Z`]);
    assert.equal((typeof r[0].body === 'string' ? JSON.parse(r[0].body) : r[0].body).value, 9, 'a changed record is updated in place');
    const d = await client.query("SELECT key FROM nirapad_datasets WHERE key = $1", [`ds-${tag}`]);
    assert.equal(d.length, 0, 'a removed map entry is removed');
  } finally {
    await client.close();
  }
  const c = await openPgStore(URL_);
  assert.equal(c.data.readings.find((x) => x.unit_id === `u-${tag}`).value, 9);
  assert.equal(c.data.geography.units[`geo-${tag}`].name, 'Test unit', 'the geography units survive the save');
  delete c.data.geography.units[`geo-${tag}`];
  c.data.readings = c.data.readings.filter((x) => x.unit_id !== `u-${tag}`);
  c.data.dependencies = c.data.dependencies.filter((x) => x.datasetId !== `ds-${tag}`);
  await c.flush();
  await c.close?.().catch(() => {});
});

test('a JSON copy of a generic collection from before the migration is moved into rows once, and retired', { skip }, async () => {
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const legacy = { id: `fs-legacy-${tag}`, unitId: 'u', by: 'x@y.z', at: '2026-06-01T00:00:00Z' };
    const prior = await client.query("SELECT value FROM nirapad_state WHERE key = 'fieldSubmissions'");
    const others = prior[0] ? JSON.parse(prior[0].value) : [];
    await client.query("INSERT INTO nirapad_state (key, value) VALUES ('fieldSubmissions', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify([...others, legacy])]);
    const s = await openPgStore(URL_);
    assert.ok(s.data.fieldSubmissions.some((x) => x.id === `fs-legacy-${tag}`), 'the legacy record is loaded');
    await s.flush();
    await s.close?.().catch(() => {});
    const rows = await client.query("SELECT key FROM nirapad_field_submissions WHERE key = $1", [`fs-legacy-${tag}`]);
    assert.equal(rows.length, 1, 'the legacy record now has a row');
    const left = await client.query("SELECT value FROM nirapad_state WHERE key = 'fieldSubmissions'");
    assert.equal(left.length, 0, 'the old JSON copy is retired');
    await client.query("DELETE FROM nirapad_field_submissions WHERE key = $1", [`fs-legacy-${tag}`]);
  } finally {
    await client.close();
  }
});

test('a row written to the old generic table by a previous release is moved into its table on the next save', { skip }, async () => {
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const stray = { id: `fs-stray-${tag}`, unitId: 'u', by: 'x@y.z', at: '2026-06-02T00:00:00Z' };
    await client.query("INSERT INTO nirapad_records (collection, key, body) VALUES ('fieldSubmissions', $1, $2::jsonb)", [`fs-stray-${tag}`, JSON.stringify(stray)]);
    const s = await openPgStore(URL_);
    assert.ok(s.data.fieldSubmissions.some((x) => x.id === `fs-stray-${tag}`), 'the stray row is loaded');
    await s.flush();
    await s.close?.().catch(() => {});
    const inTable = await client.query('SELECT key FROM nirapad_field_submissions WHERE key = $1', [`fs-stray-${tag}`]);
    assert.equal(inTable.length, 1, 'it is now in its own table');
    const left = await client.query("SELECT key FROM nirapad_records WHERE collection = 'fieldSubmissions' AND key = $1", [`fs-stray-${tag}`]);
    assert.equal(left.length, 0, 'and it is removed from the generic table');
    await client.query('DELETE FROM nirapad_field_submissions WHERE key = $1', [`fs-stray-${tag}`]);
  } finally {
    await client.close();
  }
});
