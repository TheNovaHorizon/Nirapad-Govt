// Backup of the database. Safe while the server runs (SQLite VACUUM INTO). With NIRAPAD_BACKUP_PASSPHRASE set, the backup is
// encrypted before it leaves the working copy. With R2 configured, the encrypted backup and the audit checkpoint are uploaded
// to Cloudflare R2. A plaintext backup is never uploaded.
// Usage: node tools/scripts/backup-store.js [source.db] [target.db]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../../services/api/store.js';
import { encryptBackup } from '../../services/api/backup-crypto.js';
import { r2FromEnv, uploadObject, rotateBackups } from '../../services/api/r2.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = process.argv[2] ?? process.env.NIRAPAD_DATA_FILE ?? path.join(root, '.data', 'nirapad.db');
const dst = process.argv[3] ?? path.join(root, '.data', 'backups', `nirapad-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
// Production runs on Neon PostgreSQL. This SQLite tool must never be the production backup path: refuse to run when a
// database URL is configured, and point at the Neon pipeline instead.
if (process.env.NIRAPAD_DATABASE_URL) {
  console.error('backup-store: NIRAPAD_DATABASE_URL is set, so this is a PostgreSQL deployment. Use tools/scripts/backup-neon.js.');
  process.exit(1);
}
const passphrase = process.env.NIRAPAD_BACKUP_PASSPHRASE || '';
const r2 = r2FromEnv(process.env);

if (r2 && passphrase.length < 20) {
  console.error('NIRAPAD_BACKUP_PASSPHRASE (at least 20 characters) is required before backups are sent to R2');
  process.exit(2);
}

const store = new Store(src);
store.backupTo(dst);
const check = store.verifyAudit();
const checkpoint = store.auditCheckpoint();
store.close();

let out = dst;
if (passphrase) {
  out = `${dst}.enc`;
  fs.writeFileSync(out, encryptBackup(fs.readFileSync(dst), passphrase), { mode: 0o600 });
  fs.rmSync(dst);
}
const stamp = path.basename(dst).replace(/\.(db|enc)$/, '');
if (r2) {
  await uploadObject(r2, `backups/${path.basename(out)}`, fs.readFileSync(out), 'application/octet-stream');
  await uploadObject(r2, `checkpoints/${stamp}.json`, Buffer.from(JSON.stringify(checkpoint)), 'application/json');
  // Encrypted backups are kept for 30 days (D4); older ones are removed from R2.
  const removed = await rotateBackups(r2);
  if (removed.length) console.log(`rotated ${removed.length} backup(s) older than 30 days`);
}
console.log(`backup written to ${out}${r2 ? ' and uploaded to R2' : ''}; audit chain ${check.ok ? 'verified' : 'BROKEN at ' + check.brokenAt}`);
process.exitCode = check.ok ? 0 : 1;
