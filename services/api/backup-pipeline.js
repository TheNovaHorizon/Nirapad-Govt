// Production backup pipeline for Neon PostgreSQL with Cloudflare R2 storage (audit finding 5).
//
// One backup run:
//   1. Opens a repeatable-read transaction, exports its snapshot, and reads the audit head in that same snapshot.
//   2. Dumps the database from that snapshot with pg_dump --snapshot, so the dump and the checkpoint describe one state.
//   3. Encrypts the dump (AES-256-GCM, passphrase-derived key), then uploads the ciphertext, a manifest and the checkpoint.
//   4. Reads every uploaded object back from R2 and compares its SHA-256 with what was sent. A run is not complete until
//      all three verify.
// A restore drill downloads a backup, checks the manifest hashes, decrypts it, restores it into a scratch database and
// compares the restored audit head with the checkpoint. The passphrase and connection strings are never logged.
import crypto from 'node:crypto';
import { encryptBackup, decryptBackup } from './backup-crypto.js';
import { signRequest, uploadObject } from './r2.js';

export const BACKUP_PREFIX = 'backups/';
export const CHECKPOINT_PREFIX = 'checkpoints/';

const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** Filesystem- and key-safe UTC stamp that the rotation rule can parse: 2026-12-20T10-00-00. */
export function backupStamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

export function keysFor(stamp) {
  const base = `nirapad-${stamp}`;
  return {
    object: `${BACKUP_PREFIX}${base}.db.enc`,
    manifest: `${BACKUP_PREFIX}${base}.manifest.json`,
    checkpoint: `${CHECKPOINT_PREFIX}${base}.checkpoint.json`,
  };
}

/** Reads one object and checks its SHA-256. Throws when the object is missing or differs from what was expected. */
export async function getVerified(cfg, key, expectedSha256, fetchImpl = fetch) {
  const req = signRequest('GET', cfg, key, Buffer.alloc(0));
  const r = await fetchImpl(req.url, { method: 'GET', headers: req.headers });
  if (!r.ok) throw new Error(`R2 read failed for ${key}: HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (sha256Hex(buf) !== expectedSha256) throw new Error(`R2 object ${key} does not match what was uploaded`);
  return buf;
}

/**
 * Encrypts and uploads one backup, then verifies all three objects by reading them back.
 * @param {object} p
 * @param {Buffer} p.plain       the pg_dump output (plaintext, never stored unencrypted)
 * @param {object} p.checkpoint  { entries, head, at } taken from the same snapshot as the dump
 */
export async function runBackup({ plain, passphrase, cfg, checkpoint, now = new Date(), fetchImpl = fetch }) {
  if (!Buffer.isBuffer(plain) || plain.length === 0) throw new Error('the dump is empty; nothing was backed up');
  if (!checkpoint || !Number.isInteger(checkpoint.entries) || typeof checkpoint.head !== 'string') {
    throw new Error('a backup needs an audit checkpoint from the same snapshot');
  }
  const keys = keysFor(backupStamp(now));
  const blob = encryptBackup(plain, passphrase);
  const checkpointBytes = Buffer.from(JSON.stringify(checkpoint));
  const manifest = {
    version: 1,
    createdAt: now.toISOString(),
    object: keys.object,
    bytes: blob.length,
    sha256: sha256Hex(blob),
    plainSha256: sha256Hex(plain),
    checkpoint: keys.checkpoint,
    checkpointSha256: sha256Hex(checkpointBytes),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));

  await uploadObject(cfg, keys.object, blob, 'application/octet-stream', fetchImpl);
  await uploadObject(cfg, keys.checkpoint, checkpointBytes, 'application/json', fetchImpl);
  await uploadObject(cfg, keys.manifest, manifestBytes, 'application/json', fetchImpl);

  // A backup is complete only when R2 returns exactly the bytes that were sent.
  await getVerified(cfg, keys.object, manifest.sha256, fetchImpl);
  await getVerified(cfg, keys.checkpoint, manifest.checkpointSha256, fetchImpl);
  await getVerified(cfg, keys.manifest, sha256Hex(manifestBytes), fetchImpl);

  return { ...keys, bytes: blob.length, sha256: manifest.sha256, entries: checkpoint.entries };
}

/**
 * Restore drill step: fetches a backup and its manifest, checks every hash the manifest commits to, and decrypts it.
 * Returns the plaintext dump and the checkpoint. The manifest cannot be checked against its own hash; it is trusted
 * because its write was verified by read-back at backup time, and because the blob, checkpoint and plaintext hashes it
 * carries must all match. Tampering with the manifest alone therefore fails at the first of those checks.
 */
export async function fetchBackup({ cfg, object, passphrase, fetchImpl = fetch }) {
  const manifestKey = object.replace(/\.db\.enc$/, '.manifest.json');
  const req = signRequest('GET', cfg, manifestKey, Buffer.alloc(0));
  const r = await fetchImpl(req.url, { method: 'GET', headers: req.headers });
  if (!r.ok) throw new Error(`R2 read failed for ${manifestKey}: HTTP ${r.status}`);
  const manifest = JSON.parse(Buffer.from(await r.arrayBuffer()).toString('utf8'));
  if (manifest.object !== object) throw new Error('manifest refers to a different object');
  const blob = await getVerified(cfg, object, manifest.sha256, fetchImpl);
  const checkpointBytes = await getVerified(cfg, manifest.checkpoint, manifest.checkpointSha256, fetchImpl);
  const plain = decryptBackup(blob, passphrase);
  if (sha256Hex(plain) !== manifest.plainSha256) throw new Error('decrypted dump does not match the manifest');
  return { plain, manifest, checkpoint: JSON.parse(checkpointBytes.toString('utf8')) };
}

/** Compares a restored database's audit head with the checkpoint taken from the snapshot. Pure. */
export function checkRestored(restored, checkpoint) {
  if (restored.entries !== checkpoint.entries) return { ok: false, reason: `restored ${restored.entries} audit entries, checkpoint has ${checkpoint.entries}` };
  if (restored.head !== checkpoint.head) return { ok: false, reason: 'restored audit head does not match the checkpoint' };
  return { ok: true, entries: restored.entries };
}
