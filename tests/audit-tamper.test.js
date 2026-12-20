// Audit tamper tests (spec §10.3): alteration, deletion, reordering, truncation and full rewrite. Each attack is run against
// a store whose append-only triggers are dropped, as a privileged attacker with direct database access would do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../services/api/store.js';
import { sha256 } from '../services/api/auth.js';

const dirs = [];
function fresh(entries = 6) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-tamper-'));
  dirs.push(dir);
  const file = path.join(dir, 't.db');
  const s = new Store(file);
  for (let i = 1; i <= entries; i++) s.audit('tester', 'probe', { n: i });
  s.save();
  const checkpoint = s.auditCheckpoint();
  s.close();
  return { file, checkpoint };
}
const reopen = (file) => new Store(file);
const dropGuards = (s) => {
  s.db.exec('DROP TRIGGER IF EXISTS nirapad_audit_no_update');
  s.db.exec('DROP TRIGGER IF EXISTS nirapad_audit_no_delete');
};
const rows = (s) => s.db.prepare('SELECT id, body, prev, hash FROM nirapad_audit ORDER BY id').all();

test('an untouched chain verifies, and a checkpoint of it verifies', () => {
  const { file, checkpoint } = fresh();
  const s = reopen(file);
  assert.equal(s.verifyAudit().ok, true);
  assert.equal(checkpoint.ok, true);
  assert.equal(checkpoint.entries, 6);
  assert.equal(s.verifyAgainstCheckpoint(checkpoint).ok, true);
  s.close();
});

test('alteration of an entry is detected by the chain, with or without a checkpoint', () => {
  const { file, checkpoint } = fresh();
  const s = reopen(file);
  dropGuards(s);
  s.db.exec("UPDATE nirapad_audit SET body = replace(body, '\"n\":3', '\"n\":33') WHERE id = 3");
  s.close();
  const r = reopen(file);
  assert.equal(r.verifyAudit().ok, false);
  assert.equal(r.verifyAgainstCheckpoint(checkpoint).ok, false);
  r.close();
});

test('deleting an entry from the middle breaks the chain link', () => {
  const { file, checkpoint } = fresh();
  const s = reopen(file);
  dropGuards(s);
  s.db.exec('DELETE FROM nirapad_audit WHERE id = 3');
  s.close();
  const r = reopen(file);
  const v = r.verifyAudit();
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'chain link mismatch');
  assert.equal(r.verifyAgainstCheckpoint(checkpoint).ok, false);
  r.close();
});

test('reordering two entries breaks the chain', () => {
  const { file, checkpoint } = fresh();
  const s = reopen(file);
  dropGuards(s);
  const [a, b] = rows(s).filter((x) => x.id === 2 || x.id === 3);
  // Swap the stored content of positions 2 and 3, leaving their ids, links and hashes where they were.
  s.db.prepare('UPDATE nirapad_audit SET body = ? WHERE id = ?').run(b.body, a.id);
  s.db.prepare('UPDATE nirapad_audit SET body = ? WHERE id = ?').run(a.body, b.id);
  s.close();
  const r = reopen(file);
  assert.equal(r.verifyAudit().ok, false);
  assert.equal(r.verifyAgainstCheckpoint(checkpoint).ok, false);
  r.close();
});

test('truncation: the plain chain still verifies, but the checkpoint catches the missing tail', () => {
  const { file, checkpoint } = fresh();
  const s = reopen(file);
  dropGuards(s);
  s.db.exec('DELETE FROM nirapad_audit WHERE id > 4');
  s.close();
  const r = reopen(file);
  assert.equal(r.verifyAudit().ok, true, 'a shorter chain is still a valid chain: this is the gap the checkpoint closes');
  const v = r.verifyAgainstCheckpoint(checkpoint);
  assert.equal(v.ok, false);
  assert.match(v.reason, /truncated/);
  r.close();
});

test('full rewrite: an attacker who recomputes every hash passes the plain check, but the checkpoint head changes', () => {
  const { file, checkpoint } = fresh();
  const s = reopen(file);
  dropGuards(s);
  s.db.exec("UPDATE nirapad_audit SET body = replace(body, '\"n\":2', '\"n\":22') WHERE id = 2");
  // Recompute the chain from the first entry, exactly as the chain formula does.
  let prev = 'GENESIS';
  for (const row of rows(s)) {
    const hash = sha256(prev + JSON.stringify(JSON.parse(row.body)));
    s.db.prepare('UPDATE nirapad_audit SET prev = ?, hash = ? WHERE id = ?').run(prev, hash, row.id);
    prev = hash;
  }
  s.close();
  const r = reopen(file);
  assert.equal(r.verifyAudit().ok, true, 'the rewritten chain is internally consistent');
  const v = r.verifyAgainstCheckpoint(checkpoint);
  assert.equal(v.ok, false);
  assert.match(v.reason, /rewritten/);
  r.close();
});

test('a checkpoint that is malformed is refused, not trusted', () => {
  const { file } = fresh(3);
  const r = reopen(file);
  assert.equal(r.verifyAgainstCheckpoint({ entries: 'x', head: 1 }).ok, false);
  assert.equal(r.verifyAgainstCheckpoint(null).ok, false);
  r.close();
});

test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
