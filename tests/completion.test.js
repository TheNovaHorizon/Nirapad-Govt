// Completion of the partial items, at code level: backup rotation (30 days) and restore verification, finished-job
// retention (30 days), break-glass sessions restricted to emergency tasks, and the active weights as a record.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backupsToDelete, rotateBackups, listObjects, deleteObject } from '../services/api/r2.js';
import { encryptBackup } from '../services/api/backup-crypto.js';
import { verifyBackupFile } from '../services/api/backup-verify.js';
import { Store } from '../services/api/store.js';
import { createApp } from '../services/api/index.js';
import { addUserOffline } from '../services/api/offline.js';
import { codeAt } from '../services/api/mfa.js';
import { openPgStore, PgClient } from '../services/api/store-pg.js';
import { enqueue, purgeFinished, status } from '../services/api/queue.js';

const DAY = 86400e3;
const NOW = Date.UTC(2026, 11, 20, 12, 0, 0);
const stamp = (ms) => new Date(ms).toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, '');

test('backups older than 30 days are selected; recent and undated names are kept', () => {
  const keys = [
    `backups/nirapad-${stamp(NOW - 31 * DAY)}.db.enc`,
    `backups/nirapad-${stamp(NOW - 29 * DAY)}.db.enc`,
    `backups/nirapad-${stamp(NOW - 40 * DAY)}.db.enc`,
    'backups/hand-made-copy.db.enc',
  ];
  const old = backupsToDelete(keys, NOW, 30);
  assert.equal(old.length, 2);
  assert.ok(old.every((k) => k.includes(stamp(NOW - 31 * DAY).slice(0, 10)) || k.includes(stamp(NOW - 40 * DAY).slice(0, 10))));
  assert.ok(!old.includes('backups/hand-made-copy.db.enc'), 'a name without a timestamp is never deleted by rotation');
});

let fake; let cfg; const objects = new Map();
before(async () => {
  fake = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!(req.headers.authorization || '').startsWith('AWS4-HMAC-SHA256 ')) { res.writeHead(403).end(); return; }
    if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') || '';
      const body = [...objects.keys()].filter((k) => k.startsWith(prefix)).map((k) => `<Contents><Key>${k}</Key></Contents>`).join('');
      res.writeHead(200, { 'content-type': 'application/xml' }).end(`<ListBucketResult>${body}</ListBucketResult>`);
      return;
    }
    const key = decodeURIComponent(url.pathname.replace(/^\/[^/]+\//, ''));
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204).end(); return; }
    res.writeHead(405).end();
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  cfg = { endpoint: `http://127.0.0.1:${fake.address().port}`, bucket: 'nirapad-completion', accessKeyId: 'AK', secretAccessKey: 'SK' };
});
after(() => fake?.close());

test('rotation removes only the backups older than 30 days from R2, and lists them with signed requests', async () => {
  objects.clear();
  const old = `backups/nirapad-${stamp(NOW - 35 * DAY)}.db.enc`;
  const fresh = `backups/nirapad-${stamp(NOW - 2 * DAY)}.db.enc`;
  objects.set(old, Buffer.from('x')); objects.set(fresh, Buffer.from('y'));
  assert.deepEqual((await listObjects(cfg, 'backups/')).sort(), [old, fresh].sort());
  const removed = await rotateBackups(cfg, { nowMs: NOW });
  assert.deepEqual(removed, [old]);
  assert.ok(objects.has(fresh) && !objects.has(old));
  await deleteObject(cfg, 'backups/never-existed.db.enc');
});

test('a backup restores, its audit chain is checked, a wrong passphrase is refused, and a short one is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-verify-'));
  const db = path.join(dir, 'live.db');
  const store = new Store(db);
  store.audit('tester@x.local', 'completion.check', { n: 1 });
  store.audit('tester@x.local', 'completion.check', { n: 2 });
  store.save();
  const copy = path.join(dir, 'backup.db');
  store.backupTo(copy);
  const head = store.auditCheckpoint();
  store.close();
  const pass = 'a long enough backup passphrase';
  const enc = path.join(dir, 'backup.db.enc');
  fs.writeFileSync(enc, encryptBackup(fs.readFileSync(copy), pass));
  try {
    const ok = verifyBackupFile(enc, pass, { checkpoint: { head: head.head } });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.ok(ok.entries >= 2);
    assert.throws(() => verifyBackupFile(enc, 'another long enough passphrase'), /could not be decrypted/, 'a wrong passphrase is refused');
    assert.throws(() => verifyBackupFile(enc, 'short'), /at least 20/);
    const badCheckpoint = verifyBackupFile(enc, pass, { checkpoint: { head: 'not-the-head' } });
    assert.equal(badCheckpoint.ok, false, 'a checkpoint that does not match is reported');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const URL_ = process.env.NIRAPAD_TEST_PG_URL;
test('finished jobs are removed after 30 days, and recent ones are kept', { skip: !URL_ && 'set NIRAPAD_TEST_PG_URL to run' }, async () => {
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const tag = `${Date.now()}`;
    const old = await enqueue(client, { kind: 'report.build', payload: {}, dedupeKey: `ret-old-${tag}` });
    const fresh = await enqueue(client, { kind: 'report.build', payload: {}, dedupeKey: `ret-new-${tag}` });
    // Mark exactly these two jobs finished (the shared test database may hold other queued work).
    await client.query("UPDATE nirapad_queue SET status = 'done', finished_at = now() WHERE id = ANY($1::bigint[])", [[old.id, fresh.id]]);
    await client.query("UPDATE nirapad_queue SET finished_at = now() - interval '40 days' WHERE id = $1", [old.id]);
    await purgeFinished(client, 30);
    assert.equal(await status(client, old.id), null, 'the 40-day-old job is removed');
    const kept = await status(client, fresh.id);
    assert.ok(kept && kept.status === 'done', 'a recent finished job is kept');
  } finally {
    await client.close();
  }
});

test('the active weights are one relational record, and they survive a restart', { skip: !URL_ && 'set NIRAPAD_TEST_PG_URL to run' }, async () => {
  const a = await openPgStore(URL_);
  const version = `w-${Date.now()}`;
  a.data.weights.active = { version, weights: { access: 0.2 }, activatedAt: new Date().toISOString(), approvedBy: 'test' };
  await a.flush();
  await a.close();
  const client = PgClient.connect(URL_, { max: 1 });
  try {
    const rows = await client.query("SELECT body FROM nirapad_records WHERE collection = 'weights.active'");
    assert.ok(rows.some((r) => (typeof r.body === 'string' ? JSON.parse(r.body) : r.body).version === version), 'the weights are a record');
  } finally {
    await client.close();
  }
  const b = await openPgStore(URL_);
  assert.equal(b.data.weights.active.version, version, 'the weights load after a restart');
  await b.close();
});

test('a break-glass session lasts an hour, reaches only emergency recovery, and refuses everything else', async () => {
  process.env.NIRAPAD_STEP_UP = 'off';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-bgs-'));
  let mfaT = Date.now();
  const PW = 'breakglass-session-password-1';
  const app = createApp({ dataFile: path.join(dir, 'p.db'), adminEmail: 'admin@bgs.local', adminPassword: PW, log: () => {}, evalIntervalSec: 0, outboxIntervalSec: 0, clock: () => mfaT });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const req = async (method, p, { cookie, body } = {}) => {
    const h = { 'Content-Type': 'application/json', 'X-Requested-With': 'nirapad' };
    if (cookie) h.cookie = cookie;
    const r = await fetch(base + p, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let data = null; try { data = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, data, setCookie: r.headers.get('set-cookie') };
  };
  try {
    addUserOffline(app.store, { email: 'bg@bgs.local', name: 'Break-glass', role: 'viewer', password: PW, geoScope: '*' }, 'test');
    app.store.data.users.find((u) => u.email === 'bg@bgs.local').breakGlass = true;
    mfaT += 31000;
    let r = await req('POST', '/api/auth/login', { body: { email: 'bg@bgs.local', password: PW } });
    if (r.status === 401 && r.data?.mfaSecret) {
      r = await req('POST', '/api/auth/login', { body: { email: 'bg@bgs.local', password: PW, otp: codeAt(r.data.mfaSecret, Math.floor(mfaT / 30000)) } });
    }
    assert.ok(r.setCookie, `sign-in: ${r.status}`);
    const cookie = r.setCookie.split(';')[0];
    assert.equal((await req('GET', '/api/me', { cookie })).status, 200, 'the own account is reachable');
    assert.equal((await req('GET', '/api/datasets', { cookie })).status, 403, 'data is refused in a break-glass session');
    assert.equal((await req('POST', '/api/reports', { cookie, body: { format: 'csv' } })).status, 403, 'reports are refused too');
    const session = app.store.data.sessions.find((x) => x.userId === app.store.data.users.find((u) => u.email === 'bg@bgs.local').id);
    assert.equal(session.restricted, true);
    assert.ok(Date.parse(session.expires) - Date.now() <= 3600e3 + 5000, 'the session lasts one hour');
  } finally {
    app.server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
