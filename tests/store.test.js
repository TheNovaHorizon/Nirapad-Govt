// Storage tests: durability across reopen, append-only audit at the database level, migrations, backups.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, MIGRATIONS } from '../services/api/store.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-store-'));

test('data and audit survive a close and reopen, and the audit chain still verifies', () => {
  const dir = tmp();
  const file = path.join(dir, 'a.db');
  const s1 = new Store(file);
  s1.data.units['ward-x'] = { unit_id: 'ward-x', name: 'X', kind: 'ward' };
  s1.audit('tester', 'probe', { n: 1 });
  s1.audit('tester', 'probe', { n: 2 });
  s1.save();
  s1.close();
  const s2 = new Store(file);
  assert.equal(s2.data.units['ward-x'].name, 'X');
  assert.equal(s2.data.audit.length, 2);
  assert.equal(s2.verifyAudit().ok, true);
  s2.audit('tester', 'probe', { n: 3 });
  s2.save();
  s2.close();
  const s3 = new Store(file);
  assert.equal(s3.data.audit.length, 3);
  assert.equal(s3.verifyAudit().ok, true);
  s3.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the audit table refuses UPDATE and DELETE even from direct SQL', () => {
  const dir = tmp();
  const s = new Store(path.join(dir, 'b.db'));
  s.audit('tester', 'probe', {});
  s.save();
  assert.throws(() => s.db.exec("UPDATE nirapad_audit SET body = '{}' WHERE id = 1"), /append-only/);
  assert.throws(() => s.db.exec('DELETE FROM nirapad_audit'), /append-only/);
  assert.equal(s.verifyAudit().ok, true);
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a tampered audit body is detected by the chain check', () => {
  const dir = tmp();
  const file = path.join(dir, 'c.db');
  const s = new Store(file);
  s.audit('tester', 'probe', { ok: 1 });
  s.audit('tester', 'probe', { ok: 2 });
  s.save();
  s.db.exec('DROP TRIGGER nirapad_audit_no_update');
  s.db.exec("UPDATE nirapad_audit SET body = replace(body, '\"ok\":1', '\"ok\":9') WHERE id = 1");
  const check = s.verifyAudit();
  s.close();
  const reopened = new Store(file);
  assert.equal(reopened.verifyAudit().ok, false);
  reopened.close();
  assert.equal(check.ok, true, 'in-memory copy is unchanged until reopened');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('migrations run once and are recorded; reopening does not reapply them', () => {
  const dir = tmp();
  const file = path.join(dir, 'd.db');
  new Store(file).close();
  const s = new Store(file);
  const rows = s.db.prepare('SELECT version FROM schema_migrations').all();
  assert.deepEqual(rows.map((r) => r.version), MIGRATIONS.map((m) => m.version));
  s.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a backup is a consistent, verifiable copy taken while the store is open', () => {
  const dir = tmp();
  const s = new Store(path.join(dir, 'e.db'));
  s.data.units['ward-b'] = { unit_id: 'ward-b' };
  s.audit('tester', 'probe', {});
  s.save();
  const target = path.join(dir, 'backup', 'copy.db');
  s.backupTo(target);
  s.close();
  const copy = new Store(target);
  assert.equal(copy.data.units['ward-b'].unit_id, 'ward-b');
  assert.equal(copy.verifyAudit().ok, true);
  copy.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a failed save leaves the previous state intact, including audit entries written in the same save', () => {
  const dir = tmp();
  const file = path.join(dir, 'f.db');
  const s = new Store(file);
  s.data.units['ward-keep'] = { unit_id: 'ward-keep' };
  s.save();
  // Change a collection and add an audit entry, then make the collection write fail mid-transaction.
  s.data.units['ward-keep'] = { unit_id: 'ward-keep', name: 'changed' };
  s.audit('tester', 'probe', { will: 'roll back' });
  s.db.exec("CREATE TRIGGER fail_units BEFORE UPDATE ON nirapad_state WHEN OLD.key = 'units' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;");
  assert.throws(() => s.save(), /simulated failure/);
  s.db.exec('DROP TRIGGER fail_units');
  s.close();
  const reopened = new Store(file);
  assert.equal(reopened.data.units['ward-keep'].name, undefined, 'the failed write must not be partly kept');
  assert.equal(reopened.data.audit.length, 0, 'the audit entry in the same save must roll back too');
  assert.equal(reopened.verifyAudit().ok, true);
  reopened.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
