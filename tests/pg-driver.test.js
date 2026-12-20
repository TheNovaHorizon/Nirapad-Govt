// The native PostgreSQL driver (services/api/store-pg.js) and the driver selector in services/api/index.js (defect C1).
// The PostgreSQL round trips run when NIRAPAD_TEST_PG_URL is a superuser connection string; the selector checks always run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPgStore, PgClient } from '../services/api/store-pg.js';
import { openDatabaseStore } from '../services/api/index.js';
import { connectPg } from './helpers/pg-adapter.js';

const ADMIN_URL = process.env.NIRAPAD_TEST_PG_URL;
const DB = 'nirapad_pgdriver_test';
const SKIP = !ADMIN_URL && 'set NIRAPAD_TEST_PG_URL to a PostgreSQL superuser connection to run';

const urlForDb = (base) => {
  const u = new URL(base);
  u.pathname = '/' + DB;
  return u.toString();
};

test('the driver selector refuses an unknown override, and the native client refuses a non-PostgreSQL URL', async () => {
  await assert.rejects(() => openDatabaseStore('postgres://u:p@127.0.0.1:5432/db', { NIRAPAD_DB_DRIVER: 'bogus' }), /neon or pg/);
  assert.throws(() => PgClient.connect('mysql://x'), /postgres:\/\//);
});

test('a store written through the native driver is reloaded intact by a new process, and the audit chain verifies', { skip: SKIP }, async () => {
  const admin = await connectPg(ADMIN_URL);
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB}' AND pid <> pg_backend_pid()`).catch(() => {});
  await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.close();

  const first = await openPgStore(urlForDb(ADMIN_URL));
  first.audit('test:driver', 'driver.round-trip', { n: 1 });
  first.audit('test:driver', 'driver.round-trip', { n: 2 });
  first.save();
  await first.flush();
  const written = first.data.audit.length;
  await first.close();

  const second = await openPgStore(urlForDb(ADMIN_URL));
  assert.equal(second.data.audit.length, written);
  assert.equal(second.verifyAudit().ok, true);
  await second.close();
});

test('a batch that fails part way writes nothing: the transaction rolls back every statement', { skip: SKIP }, async () => {
  const client = PgClient.connect(urlForDb(ADMIN_URL));
  await client.query('CREATE TABLE IF NOT EXISTS nirapad_rollback_probe (k text PRIMARY KEY)');
  await client.query('DELETE FROM nirapad_rollback_probe');
  await assert.rejects(() => client.transaction([
    { text: "INSERT INTO nirapad_rollback_probe (k) VALUES ('a')" },
    { text: 'INSERT INTO no_such_table_for_probe (k) VALUES (1)' },
  ]));
  const rows = await client.query('SELECT k FROM nirapad_rollback_probe');
  assert.equal(rows.length, 0);
  await client.close();
});
