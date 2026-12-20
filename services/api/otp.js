// One-time codes sent by SMS. Provider-neutral: any HTTP SMS gateway can be used through configuration.
// Codes are never stored in clear, phone numbers are stored only as keyed hashes, and each code allows five tries.
import crypto from 'node:crypto';

export const OTP_TTL_MS = 5 * 60e3;
export const OTP_MAX_TRIES = 5;
export const OTP_SENDS_PER_PHONE_PER_HOUR = 3;

/** E.164 only: a leading +, a non-zero country code, 8 to 15 digits. */
export function normalisePhone(raw) {
  const p = String(raw ?? '').replace(/[\s-]/g, '');
  return /^\+[1-9]\d{7,14}$/.test(p) ? p : null;
}

export function makeCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export function keyedHash(key, value) {
  return crypto.createHmac('sha256', key).update(String(value)).digest('hex');
}

export function createOtpStore({ key, clock = () => Date.now() }) {
  if (!key || key.length < 32) throw new Error('an OTP key of at least 32 characters is required');
  const pending = new Map(); // phone hash -> { codeHash, expires, tries, sends: [] }
  return {
    /** Issues a code for a phone. Returns { code } or null when the per-phone limit is reached. */
    issue(phone) {
      const h = keyedHash(key, phone);
      const now = clock();
      const rec = pending.get(h) ?? { codeHash: null, expires: 0, tries: 0, sends: [] };
      rec.sends = rec.sends.filter((t) => now - t < 3600e3);
      if (rec.sends.length >= OTP_SENDS_PER_PHONE_PER_HOUR) return null;
      const code = makeCode();
      rec.codeHash = keyedHash(key, `${phone}:${code}`);
      rec.expires = now + OTP_TTL_MS;
      rec.tries = 0;
      rec.sends.push(now);
      pending.set(h, rec);
      return { code };
    },
    /** True only for the right code, inside its window, with tries left. A used code is discarded. */
    check(phone, code) {
      const h = keyedHash(key, phone);
      const rec = pending.get(h);
      if (!rec || !rec.codeHash || clock() > rec.expires) { pending.delete(h); return false; }
      rec.tries += 1;
      const want = Buffer.from(rec.codeHash, 'hex');
      const got = Buffer.from(keyedHash(key, `${phone}:${String(code ?? '').replace(/\s/g, '')}`), 'hex');
      const ok = want.length === got.length && crypto.timingSafeEqual(want, got);
      if (ok || rec.tries >= OTP_MAX_TRIES) pending.delete(h);
      return ok;
    },
    phoneKey: (phone) => keyedHash(key, `phone:${phone}`),
  };
}

/**
 * Generic HTTP SMS sender, configured by environment:
 *   NIRAPAD_SMS_URL     gateway endpoint (https only)
 *   NIRAPAD_SMS_TOKEN   bearer token for the gateway
 *   NIRAPAD_SMS_SENDER  registered sender id
 *   NIRAPAD_SMS_TEMPLATE_ID  the approved template id (India: DLT template is mandatory)
 * Returns null when not configured, so the caller fails closed.
 */
export function smsSenderFromEnv(env = process.env, fetchImpl = fetch) {
  const url = env.NIRAPAD_SMS_URL;
  if (!url || !/^https:\/\//.test(url) || !env.NIRAPAD_SMS_TOKEN) return null;
  return async ({ to, text }) => {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.NIRAPAD_SMS_TOKEN}` },
      body: JSON.stringify({ to, text, sender: env.NIRAPAD_SMS_SENDER || '', templateId: env.NIRAPAD_SMS_TEMPLATE_ID || '' }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`sms gateway answered ${res.status}`);
    return true;
  };
}
