// Restore verification (D-level: backups must be recoverable). Decrypts an encrypted backup into a temporary copy, opens it,
// checks its audit chain, and, when a checkpoint is given, checks that the chain reaches the checkpointed head.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { decryptBackup } from './backup-crypto.js';
import { Store } from './store.js';

export class BackupVerifyError extends Error {}

export function verifyBackupFile(file, passphrase, { checkpoint = null } = {}) {
  if (!passphrase || passphrase.length < 20) throw new BackupVerifyError('a passphrase of at least 20 characters is required');
  const raw = fs.readFileSync(file);
  let plain;
  try { plain = decryptBackup(raw, passphrase); } catch { throw new BackupVerifyError('the backup could not be decrypted (wrong passphrase or damaged file)'); }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nirapad-restore-'));
  const copy = path.join(dir, 'restored.db');
  try {
    fs.writeFileSync(copy, plain, { mode: 0o600 });
    const store = new Store(copy);
    const chain = store.verifyAudit();
    const head = store.auditCheckpoint();
    store.close();
    if (!chain.ok) return { ok: false, reason: `audit chain broken at ${chain.brokenAt}`, entries: chain.entries ?? null };
    if (checkpoint && checkpoint.head && checkpoint.head !== head.head) {
      return { ok: false, reason: 'the restored chain does not match its checkpoint', entries: chain.entries ?? null };
    }
    return { ok: true, entries: chain.entries ?? null, head: head.head, sha256: crypto.createHash('sha256').update(plain).digest('hex') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
