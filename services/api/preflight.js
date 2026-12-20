// Production preflight: refuses to start in production unless every security-critical setting is present and safe.
// Pure function over an env object, so the rules are testable. Run with: npm run preflight
const RESERVED_PASSWORDS = new Set(['admin', 'password', 'changeme', 'nirapad', 'nirapad123']);

export function checkProduction(env = process.env, now = Date.now()) {
  const errors = [];
  const warnings = [];
  const need = (name, ok, msg) => { if (!ok) errors.push(`${name}: ${msg}`); };

  // Transport and origin
  let origin = null;
  try { origin = new URL(env.NIRAPAD_PUBLIC_ORIGIN || ''); } catch { /* handled below */ }
  need('NIRAPAD_PUBLIC_ORIGIN', origin && origin.protocol === 'https:', 'must be an https:// address of the public site');
  need('NIRAPAD_PUBLIC_ORIGIN', origin && origin.pathname === '/' && !origin.search && !origin.hash && env.NIRAPAD_PUBLIC_ORIGIN === origin.origin, 'must be a bare origin: no path, query, fragment or trailing slash');
  need('NIRAPAD_SECURE_COOKIE', env.NIRAPAD_SECURE_COOKIE !== '0', 'must not be 0 in production (session cookies must be Secure)');

  // Passkeys: relying party must match the public host
  const rp = env.NIRAPAD_RP_ID || '';
  need('NIRAPAD_RP_ID', rp.length > 0, 'required for passkeys');
  if (origin && rp) need('NIRAPAD_RP_ID', origin.hostname === rp || origin.hostname.endsWith(`.${rp}`), `must match the host of NIRAPAD_PUBLIC_ORIGIN (${origin.hostname})`);
  // Option A: device-native passkeys. Attestation is "none" to match the browser request; no device-model allowlist.
  need('NIRAPAD_PASSKEY_ATTESTATION', (env.NIRAPAD_PASSKEY_ATTESTATION || 'none') === 'none', 'must be none in production (device-native passkeys, Option A)');

  // Step-up checks for approvals, exports, replays and discards
  need('NIRAPAD_STEP_UP', (env.NIRAPAD_STEP_UP || 'enforce') === 'enforce', 'must be enforce (or unset) in production');

  // Operator account
  const pw = env.NIRAPAD_ADMIN_PASSWORD || '';
  need('NIRAPAD_ADMIN_EMAIL', /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(env.NIRAPAD_ADMIN_EMAIL || ''), 'must be set to the administrator email');
  need('NIRAPAD_ADMIN_PASSWORD', pw.length >= 16, 'must be set and at least 16 characters');
  need('NIRAPAD_ADMIN_PASSWORD', !RESERVED_PASSWORDS.has(pw.toLowerCase()), 'must not be a common or default password');

  // Data store
  need('NIRAPAD_DATABASE_URL', /^postgres(ql)?:\/\//.test(env.NIRAPAD_DATABASE_URL || ''), 'must be set to a PostgreSQL URL in production');

  // Monitoring and disclosure
  // Two-person approval needs two administrators (decisions D5 and D10). Production refuses to start with one.
  need('NIRAPAD_ADMIN2_EMAIL', /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(env.NIRAPAD_ADMIN2_EMAIL || ''), 'must be set to a second administrator, so that two-person approval can work');
  need('NIRAPAD_ADMIN2_PASSWORD', (env.NIRAPAD_ADMIN2_PASSWORD || '').length >= 16 && !RESERVED_PASSWORDS.has((env.NIRAPAD_ADMIN2_PASSWORD || '').toLowerCase()), 'must be set, at least 16 characters, and not a common password');
  need('NIRAPAD_ADMIN2_EMAIL', (env.NIRAPAD_ADMIN2_EMAIL || '').toLowerCase() !== (env.NIRAPAD_ADMIN_EMAIL || '').toLowerCase(), 'must be a different person from NIRAPAD_ADMIN_EMAIL');
  need('NIRAPAD_METRICS_TOKEN', /^[0-9a-f]{64}$/i.test(env.NIRAPAD_METRICS_TOKEN || ''), 'must be 64 hex characters');
  need('NIRAPAD_SECURITY_CONTACT', /^(mailto:|https:\/\/)/.test(env.NIRAPAD_SECURITY_CONTACT || ''), 'must be a mailto: or https: address for vulnerability reports');
  const expires = Date.parse(env.NIRAPAD_SECURITY_EXPIRES || '');
  need('NIRAPAD_SECURITY_EXPIRES', Number.isFinite(expires) && expires > now, 'must be a future date (security.txt expiry)');

  // Reverse proxy: the app must trust the proxy only when one is in front of it
  if (env.NIRAPAD_TRUST_PROXY && env.NIRAPAD_TRUST_PROXY !== '1') errors.push('NIRAPAD_TRUST_PROXY: must be 1 or unset');
  if (!env.NIRAPAD_TRUST_PROXY) warnings.push('NIRAPAD_TRUST_PROXY is unset: rate limits will see only the proxy address behind a reverse proxy');

  // Database roles (defect M6): with a separate owner connection the server must run as the least-privileged runtime role.
  const userOf = (u) => { try { return decodeURIComponent(new URL(u).username); } catch { return ''; } };
  // Audit finding 4: production must run the migrations with the owner and serve requests as the runtime role.
  // Without that separation the owner bypasses the scope policies, so this is an error, not a warning.
  // Backups and the restore drill need off-site storage (audit P1): on a database deployment R2 is required.
  if (env.NIRAPAD_DATABASE_URL) {
    need('R2_BUCKET', Boolean(env.R2_BUCKET), 'is required in production: encrypted backups go to R2');
    need('R2_ACCESS_KEY_ID', Boolean(env.R2_ACCESS_KEY_ID), 'is required in production');
    need('R2_SECRET_ACCESS_KEY', Boolean(env.R2_SECRET_ACCESS_KEY), 'is required in production');
    need('R2_ACCOUNT_ID', Boolean(env.R2_ACCOUNT_ID || env.R2_ENDPOINT), 'R2_ACCOUNT_ID or R2_ENDPOINT is required in production');
  }
  if (!env.NIRAPAD_MAIL_WEBHOOK_URL) warnings.push('NIRAPAD_MAIL_WEBHOOK_URL is unset: account recovery mail cannot be sent (health reports recoveryMail: missing)');
  if (env.NIRAPAD_DATABASE_URL) {
    need('NIRAPAD_MIGRATION_DATABASE_URL', Boolean(env.NIRAPAD_MIGRATION_DATABASE_URL), 'is required in production: migrations run as the owner, requests run as the runtime role');
  }
  if (env.NIRAPAD_MIGRATION_DATABASE_URL) {
    need('NIRAPAD_APP_DB_PASSWORD', (env.NIRAPAD_APP_DB_PASSWORD || '').length >= 16, 'must be set and at least 16 characters (the runtime role password)');
    need('NIRAPAD_DATABASE_URL', userOf(env.NIRAPAD_DATABASE_URL) && userOf(env.NIRAPAD_DATABASE_URL) !== userOf(env.NIRAPAD_MIGRATION_DATABASE_URL), 'must connect as the runtime role, not as the database owner');
  }

  // Long work runs in the worker in production. Inline mode would run it inside the request, so production refuses it.
  if (env.NIRAPAD_JOB_MODE === 'inline') errors.push('NIRAPAD_JOB_MODE: inline is for development only; production runs jobs in the worker');
  // Job worker (defect G5): external jobs need the shared token, or no one can run them.
  if (env.NIRAPAD_EXTERNAL_JOBS === '1') {
    need('NIRAPAD_WORKER_TOKEN', (env.NIRAPAD_WORKER_TOKEN || '').length >= 32, 'must be set and at least 32 characters when NIRAPAD_EXTERNAL_JOBS=1');
  }
  // Blob storage (defect H5): the four R2 values are all or nothing.
  const r2Keys = ['R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
  const r2Set = r2Keys.filter((k) => env[k]);
  if (r2Set.length && r2Set.length < r2Keys.length) {
    errors.push(`R2 storage needs all of ${r2Keys.join(', ')}; missing: ${r2Keys.filter((k) => !env[k]).join(', ')}`);
  }

  // Mobile-number sign-in: consent and legal basis are required first (spec §23)
  if (env.NIRAPAD_PHONE_KEY) warnings.push('NIRAPAD_PHONE_KEY is set: mobile-number sign-in is on; confirm consent and legal basis are recorded first');

  return { ok: errors.length === 0, errors, warnings };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { ok, errors, warnings } = checkProduction(process.env);
  for (const w of warnings) console.warn(`warning: ${w}`);
  for (const e of errors) console.error(`error: ${e}`);
  if (!ok) { console.error(`preflight failed: ${errors.length} problem(s)`); process.exit(1); }
  console.log('preflight passed: production settings are safe to start');
}
