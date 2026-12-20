// Sessions as relational rows (D3, second collection). Needs a PostgreSQL superuser connection in NIRAPAD_TEST_PG_URL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { openPgStore, PgClient } from '../services/api/store-pg.js';

const URL_ = process.env.NIRAPAD_TEST_PG_URL;
const tag = `${Date.now()}`;
const hashOf = (n) => crypto.createHash('sha256').update(`session-${n}-${tag}`).digest('hex');
const future = () => new Date(Date.now() + 3600e3).toISOString();

test('a session is a row with user and expiry columns, survives a restart, and ends when removed', { skip: !URL_ && 'set NIRAPAD_TEST_PG_URL to run' }, async () => {
  const a = await openPgStore(URL_);
  a.data.sessions.push({ hash: hashOf(1), userId: `u-sess-${tag}`, created: new Date().toISOString(), expires: future() });
  await a.flush();
  await a.close?.().catch(() => {});

  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const [row] = await client.query('SELECT user_id, expires_at FROM nirapad_sessions WHERE hash = $1', [hashOf(1)]);
    assert.equal(row.user_id, `u-sess-${tag}`, 'the user is a column, queryable with SQL');
    assert.ok(row.expires_at, 'the expiry is a column');

    const b = await openPgStore(URL_);
    const s = b.data.sessions.find((x) => x.hash === hashOf(1));
    assert.ok(s, 'the session loads after a restart');
    assert.equal(s.userId, `u-sess-${tag}`);
    b.data.sessions = b.data.sessions.filter((x) => x.hash !== hashOf(1));
    await b.flush();
    await b.close?.().catch(() => {});
    const gone = await client.query('SELECT hash FROM nirapad_sessions WHERE hash = $1', [hashOf(1)]);
    assert.equal(gone.length, 0, 'a session that ends is removed from the table');
  } finally {
    await client.close();
  }
});

test('a JSON copy of sessions from before the migration is moved into rows once, and the old copy is retired', { skip: !URL_ && 'set NIRAPAD_TEST_PG_URL to run' }, async () => {
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const legacy = { hash: hashOf(2), userId: `u-legacy-sess-${tag}`, created: new Date().toISOString(), expires: future() };
    const prior = await client.query("SELECT value FROM nirapad_state WHERE key = 'sessions'");
    const others = prior[0] ? JSON.parse(prior[0].value) : [];
    await client.query("INSERT INTO nirapad_state (key, value) VALUES ('sessions', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify([...others, legacy])]);
    const s = await openPgStore(URL_);
    assert.ok(s.data.sessions.some((x) => x.hash === hashOf(2)), 'the legacy session is loaded');
    await s.flush();
    await s.close?.().catch(() => {});
    const rows = await client.query('SELECT hash FROM nirapad_sessions WHERE hash = $1', [hashOf(2)]);
    assert.equal(rows.length, 1, 'the legacy session now has a row');
    const left = await client.query("SELECT value FROM nirapad_state WHERE key = 'sessions'");
    assert.equal(left.length, 0, 'the old JSON copy is retired');
    await client.query('DELETE FROM nirapad_sessions WHERE hash = $1', [hashOf(2)]);
  } finally {
    await client.close();
  }
});
