// Two-step sign-in for privileged roles (architecture 11). TOTP per RFC 6238: HMAC-SHA1, 30-second steps, 6 digits.
// A code is accepted once: the last accepted step is stored and earlier or equal steps are refused (replay).
import crypto from 'node:crypto';

export const STEP_SECONDS = 30;
export const DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s) {
  const clean = String(s).toUpperCase().replace(/=+$/, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

export function newSecret() {
  return base32Encode(crypto.randomBytes(20));
}

export function codeAt(secret, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const o = h[h.length - 1] & 0x0f;
  const bin = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(bin % 10 ** DIGITS).padStart(DIGITS, '0');
}

/** Checks a code against steps within `window` of now. Steps at or before lastStep are refused. */
export function verifyTotp(secret, code, { nowMs = Date.now(), window = 1, lastStep = null } = {}) {
  const current = Math.floor(nowMs / 1000 / STEP_SECONDS);
  const given = String(code ?? '');
  for (let d = -window; d <= window; d++) {
    const step = current + d;
    if (lastStep != null && step <= lastStep) continue;
    const expect = codeAt(secret, step);
    if (expect.length === given.length && crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(given))) {
      return { ok: true, step };
    }
  }
  return { ok: false };
}

export function otpauthUri(secret, email, issuer = 'NIRAPAD') {
  return `otpauth://totp/${encodeURIComponent(issuer + ':' + email)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&digits=${DIGITS}&period=${STEP_SECONDS}`;
}
