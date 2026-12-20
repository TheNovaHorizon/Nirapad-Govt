// Neon store tests against an in-memory fake of the SQL-over-HTTP client: migrations, batched flush,
// no-op flush, failure keeps unsent changes, reload, audit chain, endpoint derivation. Not run in this session.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NeonStore, NeonHttpClient, PG_MIGRATIONS } from '../services/api/store-neon.js';

function fakeClient() {
  const state = new Map();
  const audit = [];
  const migrations = [];
  // The generic record table: rows keep the order they were first written in (the sequence).
  const records = new Map();
  const tables = new Map();
  let seq = 0;
  return {
    state,
    audit,
    migrations,
    records,
    tables,
    requests: 0,
    txCount: 0,
    failNext: 0,
    async query(text, params = []) {
      if (/nirapad_schema_migrations/.test(text) && /SELECT version/.test(text)) return migrations.map((version) => ({ version }));
      if (/FROM nirapad_state/.test(text)) return [...state].map(([key, value]) => ({ key, value }));
      if (/FROM nirapad_audit/.test(text)) return audit.map((a) => ({ body: a.body, prev: a.prev, hash: a.hash }));
      const dedicated = text.match(/^SELECT key, body FROM (nirapad_\w+) ORDER BY seq$/);
      if (dedicated && dedicated[1] !== 'nirapad_records') {
        return [...(tables.get(dedicated[1])?.values() ?? [])].sort((a, b) => a.seq - b.seq).map((r) => ({ key: r.key, body: r.body }));
      }
      if (/FROM nirapad_records/.test(text)) {
        return [...records.values()].filter((r) => r.collection === params[0]).sort((a, b) => a.seq - b.seq).map((r) => ({ key: r.key, body: r.body }));
      }
      return [];
    },
    async transaction(statements) {
      if (this.failNext > 0) {
        this.failNext -= 1;
        throw new Error('simulated outage');
      }
      this.txCount += 1;
      for (const s of statements) {
        s.params = s.params ?? [];
        if (/VALUES \('revision', '0'\)/.test(s.text)) { if (!state.has('revision')) state.set('revision', '0'); }
        else if (/INSERT INTO nirapad_state/.test(s.text)) state.set(s.params[0], s.params[1]);
        else if (/INSERT INTO nirapad_audit/.test(s.text)) audit.push({ id: s.params[0], body: s.params[1], prev: s.params[2], hash: s.params[3] });
        else if (/INSERT INTO nirapad_schema_migrations/.test(s.text)) migrations.push(s.params[0]);
        else if (/INSERT INTO nirapad_records/.test(s.text)) {
          const [collection, key, body] = s.params;
          const id = `${collection}\u0000${key}`;
          const prior = records.get(id);
          records.set(id, { collection, key, body, seq: prior ? prior.seq : ++seq });
        } else if (/DELETE FROM nirapad_records/.test(s.text)) records.delete(`${s.params[0]}\u0000${s.params[1]}`);
        else if (/DELETE FROM nirapad_state/.test(s.text)) state.delete(s.params[0]);
        else if (/^SELECT nirapad_assert_revision\(/.test(s.text)) {
          // Mirrors the database function: the batch must be based on the current revision, and it advances it.
          const current = state.get('revision') ?? '0';
          if (current !== String(s.params[0])) throw new Error('nirapad: stale state (revision mismatch)');
          state.set('revision', String(Number(current) + 1));
        } else if (/^INSERT INTO (nirapad_\w+) \(key,/.test(s.text) && !/nirapad_records/.test(s.text)) {
          const table = s.text.match(/^INSERT INTO (nirapad_\w+)/)[1];
          const body = s.params[s.params.length - 1];
          const map = tables.get(table) ?? new Map();
          const prior = map.get(s.params[0]);
          map.set(s.params[0], { key: s.params[0], body, seq: prior ? prior.seq : ++seq });
          tables.set(table, map);
        } else if (/^DELETE FROM (nirapad_\w+) WHERE key = \$1$/.test(s.text)) {
          tables.get(s.text.match(/^DELETE FROM (nirapad_\w+)/)[1])?.delete(s.params[0]);
        }
      }
      return [];
    },
  };
}

test('an empty database opens with defaults, an empty audit and every migration applied', async () => {
  const c = fakeClient();
  const s = await NeonStore.open(c);
  assert.deepEqual(s.data.units, {});
  assert.equal(s.data.audit.length, 0);
  assert.deepEqual(c.migrations, PG_MIGRATIONS.map((m) => m.version));
});

test('changes and audit entries are sent in one transaction, and an unchanged flush sends nothing', async () => {
  const c = fakeClient();
  const s = await NeonStore.open(c);
  s.data.units['ward-x'] = { unit_id: 'ward-x', name: 'X', kind: 'ward' };
  s.audit('tester', 'probe', { n: 1 });
  s.save();
  const before = c.txCount;
  await s.flush();
  assert.equal(c.txCount, before + 1);
  await s.flush();
  assert.equal(c.txCount, before + 1, 'nothing changed, nothing written');
});

test('a failed write keeps the change, and the next flush sends it', async () => {
  const c = fakeClient();
  const s = await NeonStore.open(c);
  s.data.units['ward-x'] = { unit_id: 'ward-x', name: 'X', kind: 'ward' };
  s.audit('tester', 'probe', { n: 1 });
  c.failNext = 1;
  await assert.rejects(s.flush(), /simulated outage/);
  assert.equal(s.metrics().failures, 1);
  await s.flush();
  const reopened = await NeonStore.open(c);
  assert.equal(reopened.data.units['ward-x'].name, 'X');
  assert.equal(reopened.data.audit.length, 1);
  assert.equal(reopened.verifyAudit().ok, true);
});

test('a reopened store verifies an intact audit chain', async () => {
  const c = fakeClient();
  const s = await NeonStore.open(c);
  s.audit('a', 'one', {});
  s.audit('a', 'two', {});
  await s.flush();
  const r = await NeonStore.open(c);
  assert.equal(r.verifyAudit().ok, true);
  assert.equal(r.verifyAudit().entries, 2);
});

test('the endpoint is the connection host without -pooler, at /sql', () => {
  const c = new NeonHttpClient({ connectionString: 'postgresql://u:p@ep-abc-pooler.us-east-2.aws.neon.tech/db?sslmode=require' });
  assert.equal(c.endpoint, 'https://ep-abc.us-east-2.aws.neon.tech/sql');
});

test('backups are refused on Neon: use branches or point-in-time restore', async () => {
  const s = await NeonStore.open(fakeClient());
  assert.throws(() => s.backupTo('/tmp/x'), /Neon/);
});

// Audit finding 9: two application instances on one database. Only one may commit changes built on a given state.
import { StaleStateError } from '../services/api/store-neon.js';
test('two instances cannot both commit: the stale one is rejected, writes nothing, and recovers after a reload', async () => {
  const c = fakeClient();
  const a = await NeonStore.open(c);
  const b = await NeonStore.open(c);
  a.data.units.u1 = { id: 'u1', district: 'd1', level: 'ward' };
  a.audit('admin', 'unit.add', { id: 'u1' });
  await a.flush();
  b.data.units.u2 = { id: 'u2', district: 'd2', level: 'ward' };
  b.audit('admin', 'unit.add', { id: 'u2' });
  await assert.rejects(b.flush(), StaleStateError);
  assert.equal(c.tables.get('nirapad_units')?.has('u2') ?? false, false, 'the rejected batch wrote nothing');
  await b.reload();
  assert.ok(b.data.units.u1, 'the reload brings in the other instance\'s change');
  assert.equal(b.data.units.u2, undefined, 'the rejected change is not kept');
  b.data.units.u3 = { id: 'u3', district: 'd3', level: 'ward' };
  await b.flush();
  assert.ok(c.tables.get('nirapad_units').has('u3'));
});

test('an audit chain written by two instances stays a single chain', async () => {
  const c = fakeClient();
  const a = await NeonStore.open(c);
  a.audit('admin', 'first', {});
  await a.flush();
  const b = await NeonStore.open(c);
  b.audit('admin', 'second', {});
  await b.flush();
  const reopened = await NeonStore.open(c);
  assert.equal(reopened.verifyAudit().ok, true);
  assert.equal(reopened.data.audit.length, 2);
});

test('migration 10 adds the fence sequence, the revision row and the guard function', () => {
  const m10 = PG_MIGRATIONS.find((m) => m.version === 10).statements.map((x) => x.text).join('\n');
  assert.match(m10, /CREATE SEQUENCE IF NOT EXISTS nirapad_fence_seq/);
  assert.match(m10, /'revision', '0'/);
  assert.match(m10, /CREATE OR REPLACE FUNCTION nirapad_assert_revision/);
  assert.match(m10, /ERRCODE = 'serialization_failure'/);
});
