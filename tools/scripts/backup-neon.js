#!/usr/bin/env node
// Production backup and restore drill for Neon PostgreSQL, storing encrypted copies in Cloudflare R2.
//
//   node tools/scripts/backup-neon.js backup
//   node tools/scripts/backup-neon.js restore-drill <backups/nirapad-....db.enc>
//
// Environment:
//   NIRAPAD_BACKUP_DATABASE_URL  a read-only role on the production database, on a DIRECT (non-pooled) connection,
//                                because the snapshot export does not work through a transaction pooler.
//   BACKUP_PASSPHRASE_FILE       file holding a passphrase of at least 20 characters. Keep it out of the repository.
//   R2_ACCOUNT_ID or R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
//   RESTORE_DATABASE_URL         restore drill only: an EMPTY scratch database. It is never the production database.
//   BACKUP_KEEP_DAYS             retention, default 35.
// Connection strings and the passphrase are never printed. Errors are reported by message only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import pg from 'pg';
import { r2FromEnv, rotateBackups } from '../../services/api/r2.js';
import { runBackup, fetchBackup, checkRestored } from '../../services/api/backup-pipeline.js';

const fail = (msg) => {
  console.error(`backup: ${msg}`);
  process.exit(1);
};

function passphrase() {
  // Either a secret file (BACKUP_PASSPHRASE_FILE) or the value itself (BACKUP_PASSPHRASE, for hosts with no file mounts).
  const p = process.env.BACKUP_PASSPHRASE_FILE
    ? fs.readFileSync(process.env.BACKUP_PASSPHRASE_FILE, 'utf8').trim()
    : (process.env.BACKUP_PASSPHRASE || '');
  if (!p) fail('set BACKUP_PASSPHRASE_FILE or BACKUP_PASSPHRASE');
  if (p.length < 20) fail('the backup passphrase must be at least 20 characters');
  return p;
}

function requireEnv(name) {
  const v = process.env[name];
  if (!v) fail(`set ${name}`);
  return v;
}

/** Runs pg_dump against one exported snapshot. The URL is passed to the tool and is not echoed on failure. */
function pgDump(url, snapshot) {
  return new Promise((resolve, reject) => {
    const args = ['--format=custom', '--no-owner', '--no-privileges', `--snapshot=${snapshot}`, `--dbname=${url}`];
    const child = spawn('pg_dump', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => reject(new Error(`pg_dump could not start: ${e.code || 'error'}`)));
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`pg_dump failed with exit ${code}`));
      else resolve(Buffer.concat(out));
    });
    void err;
  });
}

/** Exports a snapshot, reads the audit head inside it, and dumps from that same snapshot. Checkpoint and dump agree. */
async function snapshotDump(url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snap = (await client.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
    const r = await client.query(
      'SELECT (SELECT count(*)::int FROM nirapad_audit) AS entries, (SELECT hash FROM nirapad_audit ORDER BY id DESC LIMIT 1) AS head',
    );
    const checkpoint = { entries: r.rows[0].entries, head: r.rows[0].head ?? 'GENESIS', at: new Date().toISOString() };
    const dump = await pgDump(url, snap);
    await client.query('COMMIT');
    return { dump, checkpoint };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}

function runTool(tool, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(tool, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', () => reject(new Error(`${tool} could not start`)));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${tool} failed with exit ${code}`))));
    void err;
  });
}

async function backup() {
  const cfg = r2FromEnv();
  if (!cfg) fail('R2 is not configured; a backup without off-site storage is not a backup');
  const url = requireEnv('NIRAPAD_BACKUP_DATABASE_URL');
  const pass = passphrase();
  const { dump, checkpoint } = await snapshotDump(url);
  const result = await runBackup({ plain: dump, passphrase: pass, cfg, checkpoint });
  const removed = await rotateBackups(cfg, { keepDays: Number(process.env.BACKUP_KEEP_DAYS || 35) });
  console.log(JSON.stringify({ ok: true, object: result.object, bytes: result.bytes, sha256: result.sha256, auditEntries: result.entries, rotated: removed.length }));
}

async function restoreDrill(object) {
  const cfg = r2FromEnv();
  if (!cfg) fail('R2 is not configured');
  if (!object) fail('name the backup object to restore, for example backups/nirapad-2026-12-20T10-00-00.db.enc');
  const scratch = requireEnv('RESTORE_DATABASE_URL');
  const pass = passphrase();
  const { plain, checkpoint } = await fetchBackup({ cfg, object, passphrase: pass });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-drill-'));
  const file = path.join(dir, 'dump.custom');
  try {
    fs.writeFileSync(file, plain, { mode: 0o600 });
    await runTool('pg_restore', ['--no-owner', '--no-privileges', `--dbname=${scratch}`, file]);
    const client = new pg.Client({ connectionString: scratch });
    await client.connect();
    try {
      const r = await client.query('SELECT (SELECT count(*)::int FROM nirapad_audit) AS entries, (SELECT hash FROM nirapad_audit ORDER BY id DESC LIMIT 1) AS head');
      const restored = { entries: r.rows[0].entries, head: r.rows[0].head ?? 'GENESIS' };
      const verdict = checkRestored(restored, checkpoint);
      console.log(JSON.stringify({ ok: verdict.ok, object, ...verdict }));
      if (!verdict.ok) process.exit(2);
    } finally {
      await client.end();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const [, , cmd, arg] = process.argv;
try {
  if (cmd === 'backup') await backup();
  else if (cmd === 'restore-drill') await restoreDrill(arg);
  else fail('usage: backup | restore-drill <object>');
} catch (e) {
  fail(e.message);
}
