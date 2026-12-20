// Phase 0 identity gate. Local accounts, scrypt password hashes, server-side sessions,
// role-based permissions and geographic scope. Phase 1 replaces the login with
// government SSO (architecture section 9.2); the permission model stays.
import crypto from 'node:crypto';

export const ROLES = {
  viewer: ['read:public'],
  citizen: ['recommend:submit'],
  field_officer: ['read:public', 'alert:acknowledge', 'field:submit'],
  data_steward: ['read:public', 'data:upload', 'data:quarantine', 'evaluate:run', 'alert:acknowledge', 'field:review', 'recommend:review', 'geography:manage'],
  model_steward: ['read:public', 'weights:propose', 'weights:approve', 'replay:run', 'alert:acknowledge'],
  alert_approver: ['read:public', 'alert:approve', 'alert:acknowledge'],
  // Approves dataset publication. Never the person who uploaded the dataset (enforced by the change engine).
  data_reviewer: ['read:public'],
  // Approves schema changes. Independent of the person who proposed the change.
  schema_steward: ['read:public'],
  // Read-only oversight of the audit chain. No write permission at all.
  auditor: ['read:public', 'audit:read'],
  // Administrative units, boundaries and their migrations. Changes are proposed and approved like any other.
  geography_admin: ['read:public', 'geography:manage', 'alert:acknowledge'],
  // Users in one district only, and only field-level roles (enforced in the user change validators).
  domain_admin: ['read:public', 'users:manage', 'alert:acknowledge'],
  // The super administrator: everything, except the data-upload right that decision 14 reserves for data stewards.
  admin: ['*'],
};

export const ROLE_LABELS = {
  viewer: 'Viewer',
  citizen: 'Citizen',
  field_officer: 'Field officer',
  data_steward: 'Data steward',
  model_steward: 'Model steward',
  alert_approver: 'Alert approver',
  auditor: 'Auditor',
  data_reviewer: 'Data reviewer',
  schema_steward: 'Schema steward',
  geography_admin: 'Geography administrator',
  domain_admin: 'Domain administrator',
  admin: 'Super administrator',
};

export function permissionsFor(role) {
  return ROLES[role] || [];
}

// Permissions a role is denied even where it holds '*' (decision 14: data upload is for designated Data Stewards only).
const DENIED = { admin: ['data:upload'] };

export function can(user, perm) {
  if (!user) return false;
  if ((DENIED[user.role] || []).includes(perm)) return false;
  const p = permissionsFor(user.role);
  return p.includes('*') || p.includes(perm);
}

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export function verifyPassword(pw, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, s, k] = stored.split('$');
  const key = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 64);
  const expected = Buffer.from(k, 'base64');
  return expected.length === key.length && crypto.timingSafeEqual(key, expected);
}

export const newToken = () => crypto.randomBytes(32).toString('base64url');
export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Fields that never leave the server: password and second-factor material, passkey key material, recovery state.
const PRIVATE_FIELDS = new Set(['passwordHash', 'mfa', 'mfaPending', 'passkeys', 'recovery']);
const SECRET_NAME = /secret|hash|token|credential|publickey|challenge|otp/i;

/**
 * The user as any response may show it. TOTP seeds, pending setup seeds, passkey keys and recovery state are removed
 * (defect H1). What a screen needs is kept as a derived value: whether a second factor is on, and how many passkeys exist.
 */
export function publicUser(u) {
  const out = {};
  for (const [k, v] of Object.entries(u)) {
    if (PRIVATE_FIELDS.has(k) || SECRET_NAME.test(k)) continue;
    out[k] = v;
  }
  out.mfaEnabled = Boolean(u.mfa?.enabledAt);
  out.passkeyCount = Array.isArray(u.passkeys) ? u.passkeys.length : 0;
  return out;
}
