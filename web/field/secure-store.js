// Encryption for sensitive local records (spec §9.4). AES-GCM 256 with a non-extractable key kept in IndexedDB: page script
// can use the key, but cannot export it, and no key is in the bundle. If WebCrypto is unavailable, callers get an error and
// nothing sensitive is written to disk. Each record is sealed with a fresh random 96-bit IV.
let store = null;
let keyPromise = null;

export function initSecureStore(io) { store = io; keyPromise = null; }

const toB64 = (buf) => {
  const u = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function key() {
  if (!store) throw new Error('secure store not initialised');
  if (!keyPromise) {
    keyPromise = (async () => {
      if (!globalThis.crypto?.subtle) throw new Error('secure storage unavailable on this browser');
      const row = await store.getRow('meta', 'cryptoKey');
      if (row?.value) return row.value;
      const k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await store.putRow('meta', { key: 'cryptoKey', value: k });
      // Re-read, so that two tabs racing to create the key converge on the one that was stored last.
      return (await store.getRow('meta', 'cryptoKey'))?.value ?? k;
    })();
    keyPromise.catch(() => { keyPromise = null; });
  }
  return keyPromise;
}

export async function sealRecord(obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(), new TextEncoder().encode(JSON.stringify(obj)));
  return { v: 1, iv: toB64(iv), ct: toB64(ct) };
}

export async function openRecord(sealed) {
  if (!sealed || sealed.v !== 1) throw new Error('unknown record version');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(sealed.iv) }, await key(), fromB64(sealed.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
