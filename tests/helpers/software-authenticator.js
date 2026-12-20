// A software WebAuthn authenticator for tests only. It produces the same response shapes a platform authenticator
// returns (ES256, "none" attestation), so the server's real verification runs against them. It is never shipped to
// the browser and is not a security boundary: it exists to exercise the server's checks end to end.
import crypto from 'node:crypto';

function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) { const b = Buffer.alloc(3); b[0] = (major << 5) | 25; b.writeUInt16BE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = (major << 5) | 26; b.writeUInt32BE(n, 1); return b;
}

/** Minimal CBOR encoder for the value types WebAuthn uses: integers, byte strings, text, arrays and maps. */
export function cbor(v) {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (typeof v === 'string') { const b = Buffer.from(v, 'utf8'); return Buffer.concat([head(3, b.length), b]); }
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  if (v instanceof Map) {
    const parts = [head(5, v.size)];
    for (const [k, val] of v) parts.push(cbor(k), cbor(val));
    return Buffer.concat(parts);
  }
  if (v && typeof v === 'object') return cbor(new Map(Object.entries(v)));
  throw new Error('cbor: unsupported value');
}

const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest();

export function createSoftwareAuthenticator() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credentialId = crypto.randomBytes(32);
  const id = credentialId.toString('base64url');
  const coseKey = new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]);
  const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

  return {
    id,
    /** Private key, exposed so a test can sign with a different key on purpose. */
    key: privateKey,
    /** Registration response for a challenge issued by the server. flags 0x45 = user present, user verified, attested data. */
    register({ challenge, origin, rpId }) {
      const cd = clientData('webauthn.create', challenge, origin);
      const authData = Buffer.concat([sha256(Buffer.from(rpId)), Buffer.from([0x45]), u32(0), Buffer.alloc(16), u16(credentialId.length), credentialId, cbor(coseKey)]);
      const attestationObject = cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
      return {
        id, rawId: id, type: 'public-key',
        response: { clientDataJSON: cd.toString('base64url'), attestationObject: attestationObject.toString('base64url'), transports: ['internal'] },
        clientExtensionResults: {}, authenticatorAttachment: 'platform',
      };
    },
    /** Assertion for a challenge. flags 0x05 = user present, user verified. */
    assert({ challenge, origin, rpId, counter, signWith = privateKey, credentialIdOverride }) {
      const cd = clientData('webauthn.get', challenge, origin);
      const authData = Buffer.concat([sha256(Buffer.from(rpId)), Buffer.from([0x05]), u32(counter)]);
      const signature = crypto.sign('sha256', Buffer.concat([authData, sha256(cd)]), signWith);
      const cid = credentialIdOverride ?? id;
      return {
        id: cid, rawId: cid, type: 'public-key',
        response: { clientDataJSON: cd.toString('base64url'), authenticatorData: authData.toString('base64url'), signature: signature.toString('base64url') },
        clientExtensionResults: {},
      };
    },
  };
}
