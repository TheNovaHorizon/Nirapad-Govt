// Encrypted backups (decision 7): round trip, wrong passphrase, tampering, and a short passphrase are all refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptBackup, decryptBackup } from '../services/api/backup-crypto.js';

const PASS = 'a-long-backup-passphrase-2026';

test('an encrypted backup restores exactly with the passphrase, and holds no readable content', () => {
  const plain = Buffer.from('SQLite format 3\u0000 unit reach-s01 observation: culvert blocked');
  const blob = encryptBackup(plain, PASS);
  assert.equal(blob.includes(Buffer.from('culvert')), false);
  assert.deepEqual(decryptBackup(blob, PASS), plain);
});

test('the wrong passphrase and any modification are refused', () => {
  const blob = encryptBackup(Buffer.from('state'), PASS);
  assert.throws(() => decryptBackup(blob, 'not-the-right-passphrase-xx'));
  const tampered = Buffer.from(blob);
  tampered[tampered.length - 1] ^= 0x01;
  assert.throws(() => decryptBackup(tampered, PASS));
});

test('a short passphrase is refused, and a file without the NIRAPAD header is not treated as a backup', () => {
  assert.throws(() => encryptBackup(Buffer.from('x'), 'short'), /at least 20/);
  assert.throws(() => decryptBackup(Buffer.from('plain sqlite bytes that are long enough to test the header check'), PASS), /not an encrypted/);
});

test('a shortened authentication tag is refused', () => {
  const blob = encryptBackup(Buffer.from('state'), PASS);
  const shortenedTag = Buffer.concat([blob.subarray(0, 34), blob.subarray(34, 49), blob.subarray(50)]);
  assert.throws(() => decryptBackup(shortenedTag, PASS), /not an encrypted|Unsupported authentication tag length|authenticate/);
});
