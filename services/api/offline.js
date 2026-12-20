// Break-glass account creation for operators. It runs on the server, against the data file, and never through the
// web app. It exists for one case: the first extra administrator. A new administrator cannot be approved by the only
// existing one (architecture 17.2: requester and approver must differ), so the second administrator is created here.
// Every use is audited as user.create.offline and shows in the audit log. Stop the server before running it.
// Dual control (defect G10): break-glass creation needs two different active administrators, each re-entering
// their own password. Use addUserBreakGlass; addUserOffline alone is for tests and migrations.
import crypto from 'node:crypto';
import { hashPassword, verifyPassword, ROLES } from './auth.js';

export function addUserOffline(store, { email, name, role, geoScope = '*', password }, actor) {
  if (!ROLES[role]) throw new Error(`unknown role "${role}"`);
  const em = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) throw new Error('valid email required');
  if (store.data.users.some((u) => u.email === em)) throw new Error('email already registered');
  if (String(password || '').length < 12) throw new Error('password must be at least 12 characters');
  const u = {
    id: 'u-' + crypto.randomBytes(6).toString('hex'),
    email: em,
    name: String(name || em).slice(0, 120),
    role,
    geoScope,
    active: true,
    passwordHash: hashPassword(String(password)),
    createdAt: new Date().toISOString(),
    lastLoginAt: null,
  };
  store.data.users.push(u);
  store.audit(actor, 'user.create.offline', { email: em, role, geoScope, note: 'created outside the web app (break-glass)' });
  store.save();
  return u.id;
}

/** Confirms that an approver is an active, designated security administrator and that the password given is theirs. */
function verifyApprover(store, approver, label, designated) {
  const em = String(approver?.email || '').trim().toLowerCase();
  const u = store.data.users.find((x) => x.email === em);
  if (!u || !u.active || u.role !== 'admin') throw new Error(`${label} must be an active administrator`);
  if (!designated.includes(em)) throw new Error(`${label} is not a designated security administrator`);
  if (!verifyPassword(String(approver.password || ''), u.passwordHash)) throw new Error(`${label}: the password was not accepted`);
  return u;
}

/**
 * Creates an account in break-glass mode (decision D10). Both approvers must be different active administrators named
 * in `designated` (the designated security administrators), and each must enter their own password. The audit entry
 * records both. A notice goes to every other active administrator, with a post-event review due within 24 hours.
 * Break-glass account creation approves nothing else: it cannot bypass publication, model or alert approval.
 */
export function addUserBreakGlass(store, spec, [first, second], { designated = [], reviewHours = 24, at = new Date().toISOString() } = {}) {
  const list = designated.map((e) => String(e).trim().toLowerCase()).filter(Boolean);
  if (list.length < 2) throw new Error('at least two designated security administrators must be configured');
  const a = verifyApprover(store, first, 'first approver', list);
  const b = verifyApprover(store, second, 'second approver', list);
  if (a.id === b.id) throw new Error('the two approvers must be different administrators');
  const actor = `break-glass:${a.email}+${b.email}`;
  const id = addUserOffline(store, spec, actor);
  // A break-glass account's session is restricted to emergency recovery tasks (D10).
  store.data.users.find((u) => u.id === id).breakGlass = true;
  store.audit(a.email, 'user.break_glass.approved', { account: id, role: spec.role, approvers: [a.email, b.email] });
  const reviewBy = new Date(Date.parse(at) + reviewHours * 3600000).toISOString();
  const others = store.data.users.filter((u) => u.active && u.role === 'admin' && u.id !== a.id && u.id !== b.id).map((u) => u.email);
  store.data.breakGlassNotices ??= [];
  store.data.breakGlassNotices.push({ id: 'bg-' + id, account: id, role: spec.role, approvers: [a.email, b.email], at, notifyTo: others, reviewBy, reviewed: false });
  store.save();
  return id;
}
