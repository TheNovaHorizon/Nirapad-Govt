// Mail transport. Provider-neutral: NIRAPAD posts each message as JSON to an endpoint the operator controls (a relay, or the
// operator's own provider gateway). No vendor is assumed. With no endpoint configured nothing is sent, and no address is logged.
export function mailerFromEnv(env = process.env, { log = () => {}, fetchImpl = globalThis.fetch } = {}) {
  const url = env.NIRAPAD_MAIL_WEBHOOK_URL;
  if (!url) return null;
  const secure = /^https:\/\//.test(url);
  const loopback = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(url);
  if (!secure && !loopback) throw new Error('NIRAPAD_MAIL_WEBHOOK_URL must be https (plain http is allowed only for a loopback relay)');
  const token = env.NIRAPAD_MAIL_WEBHOOK_TOKEN || '';
  const from = env.NIRAPAD_MAIL_FROM || 'NIRAPAD <no-reply@localhost>';
  return async ({ to, subject, text }) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10_000);
    try {
      const r = await fetchImpl(url, {
        method: 'POST',
        signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ from, to, subject, text }),
      });
      if (!r.ok) {
        log(`[nirapad] mail relay answered ${r.status}; message not sent`);
        return false;
      }
      return true;
    } catch {
      log('[nirapad] mail relay unreachable; message not sent');
      return false;
    } finally {
      clearTimeout(timer);
    }
  };
}
