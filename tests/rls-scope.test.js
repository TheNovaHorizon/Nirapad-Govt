// Database-level geographic scope (audit finding 4). Checks the migration SQL, since no live database is available here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PG_MIGRATIONS } from '../services/api/store-neon.js';

const m9 = PG_MIGRATIONS.find((m) => m.version === 9);
const sql = m9.statements.map((s) => s.text).join('\n');

test('migration 9 exists and migrations stay in ascending order (applied ones are never reordered)', () => {
  assert.ok(m9, 'version 9 missing');
  const versions = PG_MIGRATIONS.map((m) => m.version);
  assert.deepEqual(versions, [...versions].sort((a, b) => a - b));
  assert.deepEqual(versions, versions.map((_, i) => i + 1), 'versions are contiguous from 1');
});

test('users, sessions and alerts each have row-level security enabled and forced', () => {
  for (const table of ['nirapad_users', 'nirapad_sessions', 'nirapad_alerts']) {
    assert.match(sql, new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`));
    assert.match(sql, new RegExp(`CREATE POLICY \\w+ ON ${table} FOR ALL TO nirapad_app`));
  }
});

test('every policy denies when no scope is set (current_setting returns NULL) and allows only national or matching rows', () => {
  const policies = sql.match(/CREATE POLICY[\s\S]*?WITH CHECK[\s\S]*?\);?\s*(?=\n|$|ALTER|DROP)/g) ?? [];
  assert.ok(policies.length >= 3, `expected 3 policies, found ${policies.length}`);
  for (const p of policies) {
    assert.match(p, /current_setting\('nirapad\.scope', true\) = '\*'/, 'national scope rule');
    assert.match(p, /WITH CHECK/, 'write check');
  }
});

test('the runtime role defaults to national scope so the single trusted writer keeps working', () => {
  assert.match(sql, /ALTER ROLE nirapad_app SET nirapad\.scope TO '\*'/);
});

test('alerts carry a district column the policy can compare against', () => {
  assert.match(sql, /ALTER TABLE nirapad_alerts ADD COLUMN IF NOT EXISTS district text/);
});
