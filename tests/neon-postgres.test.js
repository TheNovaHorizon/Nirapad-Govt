// The Neon store (services/api/store-neon.js) end to end on a real PostgreSQL server, as production runs it:
// migrations run as the owner, the app runs as a login role that is only a member of nirapad_app.
// Runs when NIRAPAD_TEST_PG_URL is a superuser connection string; skipped otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NeonStore, PG_MIGRATIONS } from '../services/api/store-neon.js';
import { connectPg } from './helpers/pg-adapter.js';

const ADMIN_URL = process.env.NIRAPAD_TEST_PG_URL;
const DB = 'nirapad_neon_test';
const LOGIN = 'nirapad_neon_login';
const LOGIN_PW = 'nirapad-neon-login-pw';
const SKIP = !ADMIN_URL && 'set NIRAPAD_TEST_PG_URL to a PostgreSQL superuser connection to run';

const urlFor = (base, user, pw) => {
  const u = new URL(base);
  u.pathname = '/' + DB;
  if (user) { u.username = user; u.password = pw; }
  return u.toString();
};

test('the Neon store runs end to end on PostgreSQL: owner migrates, login persists, reloads, and the audit is append-only', { skip: SKIP }, async () => {
  const admin = await connectPg(ADMIN_URL);
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB}' AND pid <> pg_backend_pid()`).catch(() => {});
  await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN PASSWORD '${LOGIN_PW}'; END IF; END $$`);
  await admin.close();

  // 1. The owner opens the store, which runs every migration.
  const owner = await connectPg(urlFor(ADMIN_URL));
  const seeded = await NeonStore.open(owner);
  const applied = (await owner.query('SELECT version FROM nirapad_schema_migrations ORDER BY version')).map((r) => Number(r.version));
  assert.deepEqual(applied, PG_MIGRATIONS.map((m) => m.version));
  await owner.query(`GRANT nirapad_app TO ${LOGIN}`);
  await seeded.close?.();
  await owner.close();

  // 2. The runtime (login role) writes state and audit, flushes, then a second process reloads the same data.
  const runtime = await connectPg(urlFor(ADMIN_URL, LOGIN, LOGIN_PW));
  const store = await NeonStore.open(runtime, { migrate: false });
  store.data.units = { 'reach-x': { unit_id: 'reach-x', name: 'Reach X', district: 'pilot-varanasi' } };
  store.audit('tester@example.gov', 'unit.create', { unit: 'reach-x' });
  store.audit('tester@example.gov', 'unit.update', { unit: 'reach-x', field: 'name' });
  await store.flush();
  assert.equal(store.metrics().lastError ?? null, null, 'the flush reports no error');
  await store.close?.();
  await runtime.close();

  const reloadClient = await connectPg(urlFor(ADMIN_URL, LOGIN, LOGIN_PW));
  const reloaded = await NeonStore.open(reloadClient, { migrate: false });
  assert.equal(reloaded.data.units['reach-x']?.name, 'Reach X', 'the unit survives a reload from PostgreSQL');
  assert.equal(reloaded.data.audit.length, 2, 'both audit entries survive a reload');
  const verdict = reloaded.verifyAudit();
  assert.deepEqual(verdict, { ok: true, entries: 2, head: verdict.head }, 'the reloaded audit chain verifies: two entries, no broken link');
  assert.ok(typeof verdict.head === 'string' && verdict.head.length === 64);

  // 3. The runtime may append to audit but never edit or delete it, even by direct SQL.
  await assert.rejects(reloadClient.query("UPDATE nirapad_audit SET body = '{}' WHERE id = 1"), (e) => e.code === '42501');
  await assert.rejects(reloadClient.query('DELETE FROM nirapad_audit WHERE id = 1'), (e) => e.code === '42501');
  await reloadClient.close();
});

// Failure injection: the database connection is killed while a flush is in progress. The unsent changes must
// survive in memory, the failure must be reported, and the next flush over a new connection must persist them.
test('a connection killed during a flush loses nothing: the failure is reported and the retry persists every change', { skip: SKIP }, async () => {
  const admin = await connectPg(ADMIN_URL);
  const runtime = await connectPg(urlFor(ADMIN_URL, LOGIN, LOGIN_PW));
  const store = await NeonStore.open(runtime, { migrate: false });
  let fresh = null;
  let check = null;
  try {
  const before = store.data.units['reach-x']?.name;
  assert.equal(before, 'Reach X', 'the first test left the unit in place');
  store.data.units['fi-1'] = { unit_id: 'fi-1', name: 'Injected unit', district: 'pilot-varanasi' };
  store.audit('tester@example.gov', 'unit.create', { unit: 'fi-1' });

  const pid = (await runtime.query('SELECT pg_backend_pid() AS pid'))[0].pid;
  await admin.query('SELECT pg_terminate_backend($1)', [pid]);
  await store.flush().catch(() => {});
  assert.ok(store.metrics().failures >= 1, 'the failed flush is counted');
  assert.ok(store.metrics().lastError, 'the failure is recorded for the health view');

  // Reconnect the same store to a fresh connection and retry.
  fresh = await connectPg(urlFor(ADMIN_URL, LOGIN, LOGIN_PW));
  store.client = fresh;
  await store.flush();
  assert.equal(store.metrics().lastError ?? null, null, 'the retry clears the error');

  const reader = await connectPg(urlFor(ADMIN_URL, LOGIN, LOGIN_PW));
  check = await NeonStore.open(reader, { migrate: false });
  assert.equal(check.data.units['fi-1']?.name, 'Injected unit', 'the change made during the outage is in the database');
  assert.equal(check.data.audit.at(-1).action, 'unit.create', 'the audit entry made during the outage is in the database');
  assert.equal(check.verifyAudit().ok, true, 'the audit chain still verifies after the outage');
  await reader.close();
  } finally {
    await fresh?.close().catch(() => {});
    await runtime.close().catch(() => {});
    await admin.close().catch(() => {});
  }
});
