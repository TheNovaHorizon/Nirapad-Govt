// Users as relational rows (D3, first collection). Needs a PostgreSQL superuser connection in NIRAPAD_TEST_PG_URL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPgStore } from '../services/api/store-pg.js';
import { addUserOffline } from '../services/api/offline.js';
import { PgClient } from '../services/api/store-pg.js';

const URL_ = process.env.NIRAPAD_TEST_PG_URL;
const tag = `${Date.now()}`;
const email = (n) => `users-${n}-${tag}@table.test`;

test('a user is a row with real columns, survives a restart, and its changes and removal reach the table', { skip: !URL_ && 'set NIRAPAD_TEST_PG_URL to run' }, async () => {
  const a = await openPgStore(URL_);
  addUserOffline(a, { email: email('a'), name: 'Row user', role: 'field_officer', password: 'row-user-password-1', geoScope: 'D7' }, 'test');
  await a.flush();
  await a.close?.().catch(() => {});

  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const [row] = await client.query('SELECT email, role, geo_scope, active FROM nirapad_users WHERE email = $1', [email('a')]);
    assert.equal(row.role, 'field_officer', 'the role is a column, queryable with SQL');
    assert.equal(row.geo_scope, 'D7');
    assert.equal(row.active, true);

    const b = await openPgStore(URL_);
    const user = b.data.users.find((u) => u.email === email('a'));
    assert.ok(user, 'the user loads after a restart');
    assert.equal(user.name, 'Row user');
    assert.ok(user.passwordHash, 'fields outside the key columns are kept in the body');

    user.role = 'data_steward';
    await b.flush();
    await b.close?.().catch(() => {});
    const [changed] = await client.query('SELECT role FROM nirapad_users WHERE email = $1', [email('a')]);
    assert.equal(changed.role, 'data_steward', 'a changed role is written to its column');

    const c = await openPgStore(URL_);
    c.data.users = c.data.users.filter((u) => u.email !== email('a'));
    await c.flush();
    await c.close?.().catch(() => {});
    const gone = await client.query('SELECT id FROM nirapad_users WHERE email = $1', [email('a')]);
    assert.equal(gone.length, 0, 'a removed user is removed from the table');
  } finally {
    await client.close();
  }
});

test('a JSON copy of users from before the migration is moved into rows once, and the old copy is retired', { skip: !URL_ && 'set NIRAPAD_TEST_PG_URL to run' }, async () => {
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const legacy = { id: `u-legacy-${tag}`, email: email('legacy'), name: 'Legacy', role: 'viewer', geoScope: '*', active: true, passwordHash: 'x', createdAt: new Date().toISOString() };
    const existing = await client.query("SELECT value FROM nirapad_state WHERE key = 'users'");
    const prior = existing[0]?.value ?? null;
    const others = prior ? JSON.parse(prior) : [];
    await client.query(
      "INSERT INTO nirapad_state (key, value) VALUES ('users', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      [JSON.stringify([...others, legacy])],
    );
    const s = await openPgStore(URL_);
    assert.ok(s.data.users.some((u) => u.email === email('legacy')), 'the legacy user is loaded');
    await s.flush();
    await s.close?.().catch(() => {});
    const rows = await client.query('SELECT id FROM nirapad_users WHERE email = $1', [email('legacy')]);
    assert.equal(rows.length, 1, 'the legacy user now has a row');
    const left = await client.query("SELECT value FROM nirapad_state WHERE key = 'users'");
    assert.equal(left.length, 0, 'the old JSON copy is retired');
    // Tidy: remove the test user from the table.
    await client.query('DELETE FROM nirapad_users WHERE email = $1', [email('legacy')]);
  } finally {
    await client.close();
  }
});
