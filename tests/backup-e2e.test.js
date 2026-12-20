// End-to-end backup and restore drill (audit finding 5) against a real PostgreSQL database. The object store is a local
// S3-compatible server, so the real pg_dump snapshot, encryption, upload, read-back, restore and audit check all run.
// Needs NIRAPAD_TEST_PG_URL (the source database) and NIRAPAD_TEST_RESTORE_PG_URL (an empty scratch database).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const SRC = process.env.NIRAPAD_TEST_PG_URL;
const DST = process.env.NIRAPAD_TEST_RESTORE_PG_URL;
const skip = !SRC || !DST ? 'set NIRAPAD_TEST_PG_URL and NIRAPAD_TEST_RESTORE_PG_URL to run' : false;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASS = 'e2e-backup-passphrase-of-20-plus-chars';

function fakeS3() {
  const objects = new Map();
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const key = decodeURIComponent(u.pathname);
    if (req.method === 'PUT') {
      const chunks = []; for await (const c of req) chunks.push(c);
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(200).end();
    } else if (req.method === 'GET' && u.searchParams.get('list-type')) {
      const prefix = u.searchParams.get('prefix') || '';
      const xml = `<ListBucketResult>${[...objects.keys()].filter((k) => k.includes(`/${prefix}`)).map((k) => `<Key>${k.split('/').slice(2).join('/')}</Key>`).join('')}</ListBucketResult>`;
      res.writeHead(200, { 'content-type': 'application/xml' }).end(xml);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      if (!objects.has(key)) { res.writeHead(404).end(); return; }
      res.writeHead(200).end(req.method === 'HEAD' ? undefined : objects.get(key));
    } else if (req.method === 'DELETE') {
      objects.delete(key); res.writeHead(204).end();
    } else res.writeHead(405).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, objects, endpoint: `http://127.0.0.1:${server.address().port}` })));
}

// Asynchronous on purpose: the fake object store runs in this process and must keep answering while the CLI runs.
function cli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'tools/scripts/backup-neon.js'), ...args], { env: { ...process.env, ...env } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('the backup CLI did not finish in time')); }, 120000);
    child.on('error', reject);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

async function resetRestoreDb() {
  const c = new pg.Client({ connectionString: DST });
  await c.connect();
  try { await c.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;'); } finally { await c.end(); }
}

test('a real backup is taken from a snapshot, uploaded, read back, and restores to the same audit head', { skip }, async () => {
  const s3 = await fakeS3();
  try {
    const env = {
      NIRAPAD_BACKUP_DATABASE_URL: SRC, BACKUP_PASSPHRASE: PASS, R2_ENDPOINT: s3.endpoint, R2_BUCKET: 'nirapad-e2e',
      R2_ACCESS_KEY_ID: 'AKIDE2E', R2_SECRET_ACCESS_KEY: 'secret-e2e-1234567890', BACKUP_KEEP_DAYS: '35',
    };
    const b = await cli(['backup'], env);
    assert.equal(b.status, 0, b.stderr);
    const out = JSON.parse(b.stdout.trim().split('\n').pop());
    assert.equal(out.ok, true);
    assert.ok(out.object.startsWith('backups/nirapad-') && out.object.endsWith('.db.enc'));
    const stored = [...s3.objects.keys()];
    assert.ok(stored.some((k) => k.endsWith('.manifest.json')) && stored.some((k) => k.includes('checkpoints/')), 'object, manifest and checkpoint are all stored');
    for (const [k, v] of s3.objects) if (k.endsWith('.db.enc')) assert.equal(v.includes(Buffer.from('PGDMP')), false, 'no plaintext dump is stored');

    await resetRestoreDb();
    const d = await cli(['restore-drill', out.object], { ...env, RESTORE_DATABASE_URL: DST });
    assert.equal(d.status, 0, `${d.stdout}\n${d.stderr}`);
    const verdict = JSON.parse(d.stdout.trim().split('\n').pop());
    assert.equal(verdict.ok, true, verdict.reason);
  } finally {
    s3.server.close();
  }
});

test('a backup with the wrong passphrase is refused at restore time, and the restore writes nothing', { skip }, async () => {
  const s3 = await fakeS3();
  try {
    const env = { NIRAPAD_BACKUP_DATABASE_URL: SRC, BACKUP_PASSPHRASE: PASS, R2_ENDPOINT: s3.endpoint, R2_BUCKET: 'nirapad-e2e', R2_ACCESS_KEY_ID: 'AKIDE2E', R2_SECRET_ACCESS_KEY: 'secret-e2e-1234567890' };
    const b = await cli(['backup'], env);
    assert.equal(b.status, 0, b.stderr);
    const object = JSON.parse(b.stdout.trim().split('\n').pop()).object;
    await resetRestoreDb();
    const d = await cli(['restore-drill', object], { ...env, BACKUP_PASSPHRASE: 'a-different-passphrase-entirely', RESTORE_DATABASE_URL: DST });
    assert.notEqual(d.status, 0);
    const c = new pg.Client({ connectionString: DST });
    await c.connect();
    try {
      const t = await c.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
      assert.equal(t.rows[0].n, 0, 'nothing was restored');
    } finally { await c.end(); }
  } finally {
    s3.server.close();
  }
});
