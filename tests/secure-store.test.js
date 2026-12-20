// Local record encryption for the field app (spec §9.4): sealed records round-trip, hold no plaintext, reject tampering,
// and the key cannot be exported from the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initSecureStore, sealRecord, openRecord } from '../web/field/secure-store.js';

function memoryIo() {
  const rows = new Map();
  return {
    rows,
    getRow: async (store, key) => (rows.has(store + ':' + key) ? rows.get(store + ':' + key) : undefined),
    putRow: async (store, value) => { rows.set(store + ':' + value.key, value); },
  };
}

test('a sealed observation round-trips, and the stored ciphertext contains no readable text', async () => {
  const io = memoryIo();
  initSecureStore(io);
  const record = { clientId: 'c1', unitId: 'reach-s01', note: 'water at the culvert, 40 cm above the mark' };
  const sealed = await sealRecord(record);
  assert.equal(JSON.stringify(sealed).includes('culvert'), false, 'no plaintext in the sealed form');
  assert.deepEqual(await openRecord(sealed), record);
});

test('each seal uses a fresh IV, so equal records do not produce equal ciphertext', async () => {
  initSecureStore(memoryIo());
  const a = await sealRecord({ n: 1 });
  const b = await sealRecord({ n: 1 });
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ct, b.ct);
});

test('a modified ciphertext is refused rather than read', async () => {
  initSecureStore(memoryIo());
  const sealed = await sealRecord({ note: 'original' });
  const bytes = Buffer.from(sealed.ct, 'base64');
  bytes[0] ^= 0xff;
  await assert.rejects(openRecord({ ...sealed, ct: bytes.toString('base64') }));
});

test('the record key is non-extractable and is stored once', async () => {
  const io = memoryIo();
  initSecureStore(io);
  await sealRecord({ n: 1 });
  await sealRecord({ n: 2 });
  const stored = io.rows.get('meta:cryptoKey').value;
  assert.equal(stored.extractable, false);
  await assert.rejects(globalThis.crypto.subtle.exportKey('raw', stored), 'the key cannot be exported');
});
