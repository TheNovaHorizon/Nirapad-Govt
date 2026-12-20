// Neon-to-R2 backup pipeline (audit finding 5), against an in-memory R2 that can be made to fail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { runBackup, fetchBackup, checkRestored, backupStamp, keysFor } from '../services/api/backup-pipeline.js';
import { rotateBackups } from '../services/api/r2.js';

const cfg = { endpoint: 'https://r2.example.test', bucket: 'nirapad', accessKeyId: 'AKID', secretAccessKey: 'SECRET' };
const PASS = 'a-backup-passphrase-of-length-20+';
const NOW = new Date('2026-12-20T10:00:00Z');
const CP = { entries: 3, head: 'abc123', at: NOW.toISOString() };

function fakeR2({ dropWrites = false, corrupt = false } = {}) {
  const objects = new Map();
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    calls.push(init.method);
    if (init.method === 'PUT') {
      if (!dropWrites) objects.set(u.pathname, corrupt ? Buffer.from('tampered') : Buffer.from(init.body));
      return new Response('', { status: 200 });
    }
    if (init.method === 'GET') {
      if (!objects.has(u.pathname)) return new Response('', { status: 404 });
      return new Response(objects.get(u.pathname), { status: 200 });
    }
    if (init.method === 'DELETE') { objects.delete(u.pathname); return new Response(null, { status: 204 }); }
    return new Response('', { status: 500 });
  };
  return { fetchImpl, objects, calls };
}

const DUMP = Buffer.from('PGDMP-fake-custom-dump-bytes'.repeat(50));

test('a backup uploads the object, checkpoint and manifest, and all three verify', async () => {
  const r2 = fakeR2();
  const r = await runBackup({ plain: DUMP, passphrase: PASS, cfg, checkpoint: CP, now: NOW, fetchImpl: r2.fetchImpl });
  assert.equal(r.object, keysFor(backupStamp(NOW)).object);
  assert.equal(r2.objects.size, 3);
  assert.ok(r2.calls.includes('GET'), 'objects were read back');
});

test('the stored object is encrypted and does not contain the plaintext dump', async () => {
  const r2 = fakeR2();
  const r = await runBackup({ plain: DUMP, passphrase: PASS, cfg, checkpoint: CP, now: NOW, fetchImpl: r2.fetchImpl });
  const stored = r2.objects.get(`/nirapad/${r.object}`);
  assert.equal(stored.includes(DUMP.subarray(0, 20)), false, 'plaintext leaked into R2');
});

test('a restore fetches, verifies and decrypts the backup back to the same dump and checkpoint', async () => {
  const r2 = fakeR2();
  const r = await runBackup({ plain: DUMP, passphrase: PASS, cfg, checkpoint: CP, now: NOW, fetchImpl: r2.fetchImpl });
  const back = await fetchBackup({ cfg, object: r.object, passphrase: PASS, fetchImpl: r2.fetchImpl });
  assert.deepEqual(back.plain, DUMP);
  assert.deepEqual(back.checkpoint, CP);
});

test('a provider that reports success but stores different bytes fails the backup', async () => {
  const r2 = fakeR2({ corrupt: true });
  await assert.rejects(runBackup({ plain: DUMP, passphrase: PASS, cfg, checkpoint: CP, now: NOW, fetchImpl: r2.fetchImpl }), /does not match what was uploaded/);
});

test('a write that never reaches R2 fails the backup instead of being recorded as complete', async () => {
  const r2 = fakeR2({ dropWrites: true });
  await assert.rejects(runBackup({ plain: DUMP, passphrase: PASS, cfg, checkpoint: CP, now: NOW, fetchImpl: r2.fetchImpl }), /HTTP 404|does not match/);
});

test('an empty dump, a missing checkpoint and a short passphrase are all refused', async () => {
  const r2 = fakeR2();
  await assert.rejects(runBackup({ plain: Buffer.alloc(0), passphrase: PASS, cfg, checkpoint: CP, now: NOW, fetchImpl: r2.fetchImpl }), /empty/);
  await assert.rejects(runBackup({ plain: DUMP, passphrase: PASS, cfg, checkpoint: null, now: NOW, fetchImpl: r2.fetchImpl }), /checkpoint/);
  await assert.rejects(runBackup({ plain: DUMP, passphrase: 'short', cfg, checkpoint: CP, now: NOW, fetchImpl: r2.fetchImpl }), /20 characters/);
});

test('a tampered object is refused at restore time', async () => {
  const r2 = fakeR2();
  const r = await runBackup({ plain: DUMP, passphrase: PASS, cfg, checkpoint: CP, now: NOW, fetchImpl: r2.fetchImpl });
  r2.objects.set(`/nirapad/${r.object}`, Buffer.from('changed in R2'));
  await assert.rejects(fetchBackup({ cfg, object: r.object, passphrase: PASS, fetchImpl: r2.fetchImpl }), /does not match/);
});

test('a restored database is accepted only when its audit count and head match the checkpoint', () => {
  assert.equal(checkRestored({ entries: 3, head: 'abc123' }, CP).ok, true);
  assert.equal(checkRestored({ entries: 2, head: 'abc123' }, CP).ok, false, 'truncated');
  assert.equal(checkRestored({ entries: 3, head: 'zzz' }, CP).ok, false, 'rewritten');
});

test('rotation removes old backup objects and manifests and keeps checkpoints', async () => {
  const r2 = fakeR2();
  const old = new Date('2026-10-01T10:00:00Z');
  await runBackup({ plain: DUMP, passphrase: PASS, cfg, checkpoint: CP, now: old, fetchImpl: r2.fetchImpl });
  await runBackup({ plain: DUMP, passphrase: PASS, cfg, checkpoint: CP, now: NOW, fetchImpl: r2.fetchImpl });
  const listing = '<ListBucketResult>' + [...r2.objects.keys()].map((k) => `<Key>${k.replace('/nirapad/', '')}</Key>`).join('') + '</ListBucketResult>';
  const fetchImpl = async (url, init) => (init.method === 'GET' && url.includes('list-type') ? new Response(listing, { status: 200 })
    : r2.fetchImpl(url, init));
  const removed = await rotateBackups(cfg, { nowMs: NOW.getTime(), keepDays: 35, fetchImpl });
  assert.ok(removed.every((k) => k.includes('2026-10-01')), 'only the old backup is removed');
  assert.ok(removed.some((k) => k.endsWith('.db.enc')) && removed.some((k) => k.endsWith('.manifest.json')));
  assert.ok([...r2.objects.keys()].some((k) => k.includes('checkpoints/')), 'checkpoints are kept');
});
void crypto;
