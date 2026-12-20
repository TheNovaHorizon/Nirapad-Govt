#!/usr/bin/env node
// Break-glass account creation against the PostgreSQL (Neon) database (audit finding 14). The SQLite tool cannot reach
// production. This one uses the same dual-control rules (addUserBreakGlass): two different designated security
// administrators, each re-entering their own password. It then flushes, reopens the database in a fresh store, and
// verifies recovery before it reports success: the account exists, it is marked break-glass, a review notice is recorded,
// and the audit chain is intact. Exit codes: 0 verified, 1 failed to write, 2 refused or recovery check failed.
//
// Environment: NIRAPAD_DATABASE_URL (runtime role, as for the server), NIRAPAD_SECURITY_ADMINS (comma-separated emails),
//              NIRAPAD_APPROVER_A_PASSWORD, NIRAPAD_APPROVER_B_PASSWORD, NIRAPAD_NEW_PASSWORD (at least 12 characters).
// Usage: node tools/scripts/add-user-pg.js --approver-a a@x --approver-b b@x --email new@x --name "Name" --role admin [--geo '*']
// Passwords come from the environment so they do not appear in shell history or the process list.
import { openDatabaseStore } from '../../services/api/index.js';
import { addUserBreakGlass } from '../../services/api/offline.js';

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a.startsWith('--')) { args[a.slice(2)] = process.argv[i + 1]; i++; }
}
const fail = (code, msg) => { console.error(msg); process.exit(code); };

const missing = ['approver-a', 'approver-b', 'email', 'role'].filter((k) => !args[k]);
if (missing.length) fail(2, `missing: ${missing.map((k) => '--' + k).join(', ')}`);
for (const v of ['NIRAPAD_DATABASE_URL', 'NIRAPAD_APPROVER_A_PASSWORD', 'NIRAPAD_APPROVER_B_PASSWORD', 'NIRAPAD_NEW_PASSWORD', 'NIRAPAD_SECURITY_ADMINS']) {
  if (!process.env[v]) fail(2, `set ${v} in the environment`);
}
const designated = process.env.NIRAPAD_SECURITY_ADMINS.split(',').map((e) => e.trim()).filter(Boolean);

let id;
try {
  const store = await openDatabaseStore(process.env.NIRAPAD_DATABASE_URL, process.env, { migrate: false });
  id = addUserBreakGlass(
    store,
    { email: args.email, name: args.name, role: args.role, geoScope: args.geo || '*', password: process.env.NIRAPAD_NEW_PASSWORD },
    [
      { email: args['approver-a'], password: process.env.NIRAPAD_APPROVER_A_PASSWORD },
      { email: args['approver-b'], password: process.env.NIRAPAD_APPROVER_B_PASSWORD },
    ],
    { designated },
  );
  await store.flush();
} catch (err) {
  fail(err.message.includes('must') || err.message.includes('password') || err.message.includes('designated') ? 2 : 1,
    `refused or not written: ${err.message}`);
}

// Recovery verification: a fresh store reads what was just written.
try {
  const fresh = await openDatabaseStore(process.env.NIRAPAD_DATABASE_URL, process.env, { migrate: false });
  const user = fresh.data.users.find((u) => u.id === id);
  const notice = (fresh.data.breakGlassNotices ?? []).find((n) => n.account === id);
  const chain = fresh.verifyAudit();
  const ok = Boolean(user && user.breakGlass && notice && chain.ok);
  console.log(JSON.stringify({ ok, account: id, role: args.role, reviewBy: notice?.reviewBy ?? null, auditEntries: chain.entries ?? null }));
  if (!ok) process.exit(2);
} catch (err) {
  fail(2, `recovery check failed: ${err.message}`);
}
