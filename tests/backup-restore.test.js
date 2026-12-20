// Backup and restore (decision 7): an encrypted backup restores to a store whose audit chain and checkpoint verify, the upload
// path is exercised against a local R2 stand-in, and a failed upload keeps the encrypted copy and reports failure.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Store } from '../services/api/store.js';
import { encryptBackup, decryptBackup } from '../services/api/backup-crypto.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'tools', 'scripts', 'backup-store.js');
const PASS = 'restore-test-passphrase-2026';
const servers = [];
after(() => { for (const s of servers) s.close(); });
// Asynchronous, so that an in-process stand-in can answer the upload while the script runs.
function runScript(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (status) => resolve({ status, stderr }));
  });
}
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-restore-'));

function sourceDb(file) {
  const s = new Store(file);
  s.audit('tester', 'probe', { n: 1 });
  s.audit('tester', 'probe', { n: 2 });
  s.save();
  s.close();
}

test('an encrypted backup restores exactly, and the restored chain and the checkpoint both verify', () => {
  const d = dir();
  const src = path.join(d, 'src.db');
  sourceDb(src);
  const live = new Store(src);
  const checkpoint = live.auditCheckpoint();
  const backup = path.join(d, 'backup.db');
  live.backupTo(backup);
  live.close();
  const enc = encryptBackup(fs.readFileSync(backup), PASS);
  fs.rmSync(backup);
  const restored = path.join(d, 'restored.db');
  fs.writeFileSync(restored, decryptBackup(enc, PASS));
  const r = new Store(restored);
  assert.equal(r.verifyAudit().ok, true, 'restored chain verifies');
  assert.equal(r.verifyAgainstCheckpoint(checkpoint).ok, true, 'restored chain still contains the checkpoint');
  assert.equal(r.data.audit.length, 2);
  r.close();
  const flipped = Buffer.from(enc);
  flipped[flipped.length - 3] ^= 0x10;
  assert.throws(() => decryptBackup(flipped, PASS), 'a modified backup is refused');
});

test('the backup script uploads the encrypted backup and the checkpoint to an R2 stand-in, and nothing plaintext', async () => {
  const d = dir();
  const src = path.join(d, 'src.db');
  sourceDb(src);
  const puts = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { puts.push({ method: req.method, url: req.url }); res.writeHead(200).end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const dst = path.join(d, 'out', 'nirapad-test.db');
  const run = await runScript([src, dst], { ...process.env, NIRAPAD_BACKUP_PASSPHRASE: PASS, R2_ENDPOINT: `http://127.0.0.1:${server.address().port}`, R2_BUCKET: 'nirapad', R2_ACCESS_KEY_ID: 'AKIDTEST', R2_SECRET_ACCESS_KEY: 'secret-test' });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(puts.some((p) => p.method === 'PUT' && p.url.startsWith('/nirapad/backups/') && p.url.endsWith('.db.enc')), 'encrypted backup uploaded');
  assert.ok(puts.some((p) => p.url.startsWith('/nirapad/checkpoints/') && p.url.endsWith('.json')), 'audit checkpoint uploaded');
  assert.equal(fs.existsSync(dst), false, 'the plaintext copy is removed');
});

test('when R2 is unreachable the script fails loudly and keeps the encrypted copy on disk', async () => {
  const d = dir();
  const src = path.join(d, 'src.db');
  sourceDb(src);
  const dst = path.join(d, 'out', 'nirapad-down.db');
  const run = await runScript([src, dst], { ...process.env, NIRAPAD_BACKUP_PASSPHRASE: PASS, R2_ENDPOINT: 'http://127.0.0.1:1', R2_BUCKET: 'nirapad', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' });
  assert.notEqual(run.status, 0, 'the run is reported as failed');
  assert.equal(fs.existsSync(`${dst}.enc`), true, 'the encrypted copy is kept for a retry');
  assert.equal(fs.existsSync(dst), false, 'no plaintext is left behind');
});

test('R2 upload is refused without a passphrase of at least 20 characters, before anything is written', async () => {
  const d = dir();
  const src = path.join(d, 'src.db');
  sourceDb(src);
  const dst = path.join(d, 'out', 'nirapad-nopass.db');
  const run = await runScript([src, dst], { ...process.env, NIRAPAD_BACKUP_PASSPHRASE: 'short', R2_ENDPOINT: 'http://127.0.0.1:1', R2_BUCKET: 'b', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' });
  assert.equal(run.status, 2);
  assert.equal(fs.existsSync(dst), false);
});
