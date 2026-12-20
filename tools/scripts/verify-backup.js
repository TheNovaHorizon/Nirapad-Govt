// Verifies that an encrypted backup restores and that its audit chain is intact.
// Usage: NIRAPAD_BACKUP_PASSPHRASE=... node tools/scripts/verify-backup.js <backup.db.enc> [checkpoint.json]
import fs from 'node:fs';
import { verifyBackupFile, BackupVerifyError } from '../../services/api/backup-verify.js';

const [file, checkpointFile] = process.argv.slice(2);
if (!file) { console.error('usage: verify-backup.js <backup.db.enc> [checkpoint.json]'); process.exit(2); }
try {
  const checkpoint = checkpointFile ? JSON.parse(fs.readFileSync(checkpointFile, 'utf8')) : null;
  const r = verifyBackupFile(file, process.env.NIRAPAD_BACKUP_PASSPHRASE || '', { checkpoint });
  console.log(r.ok ? `restore verified: ${r.entries} audit entries, head ${r.head}` : `restore FAILED: ${r.reason}`);
  process.exitCode = r.ok ? 0 : 1;
} catch (err) {
  console.error(err instanceof BackupVerifyError ? err.message : `restore check failed: ${err.message}`);
  process.exitCode = 1;
}
