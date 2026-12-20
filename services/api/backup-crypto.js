// Encrypted backups (decision 7). AES-256-GCM, key derived from a passphrase with scrypt and a random salt. Each blob carries
// its own salt, IV and authentication tag; any modification is refused on decryption. The passphrase is never stored with the backup.
import crypto from 'node:crypto';

const MAGIC = Buffer.from('NIRBK1');
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function keyFor(passphrase, salt) {
  return crypto.scryptSync(passphrase, salt, 32, SCRYPT);
}

export function encryptBackup(plain, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 20) throw new Error('the backup passphrase must be at least 20 characters');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(passphrase, salt), iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), ct]);
}

export function decryptBackup(blob, passphrase) {
  if (!Buffer.isBuffer(blob) || blob.length < MAGIC.length + 16 + 12 + 16 || !blob.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('not an encrypted NIRAPAD backup');
  }
  const salt = blob.subarray(6, 22);
  const iv = blob.subarray(22, 34);
  const tag = blob.subarray(34, 50);
  const ct = blob.subarray(50);
  if (tag.length !== 16) throw new Error('invalid encrypted backup authentication tag');
  // Node receives the full 16-byte tag explicitly below; this is not a shortened-tag decryption path.
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(passphrase, salt), iv); // nosemgrep: javascript.node-crypto.security.gcm-no-tag-length.gcm-no-tag-length
  decipher.setAuthTag(tag, { authTagLength: 16 });
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}
