// Break-glass operator script: creates an account directly in the data file, with dual control.
// Two different designated security administrators (NIRAPAD_SECURITY_ADMINS, comma-separated emails) must each enter
// their own password. Stop the server first.
// Usage:
//   NIRAPAD_APPROVER_A_PASSWORD=... NIRAPAD_APPROVER_B_PASSWORD=... NIRAPAD_NEW_PASSWORD='at least 12 characters' \\
//     node tools/scripts/add-user.js --data .data/nirapad.db --approver-a admin1@example.org --approver-b admin2@example.org \\
//       --email newadmin@example.org --name "Second administrator" --role admin [--geo '*']
// Passwords come from the environment so they do not appear in shell history or the process list.
import path from 'node:path';
import { Store } from '../../services/api/store.js';
import { addUserBreakGlass } from '../../services/api/offline.js';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const need = ['data', 'approver-a', 'approver-b', 'email', 'role'];
const missing = need.filter((k) => !args[k]);
if (missing.length) {
  console.error(`missing: ${missing.map((k) => '--' + k).join(', ')}`);
  process.exit(2);
}
for (const v of ['NIRAPAD_APPROVER_A_PASSWORD', 'NIRAPAD_APPROVER_B_PASSWORD', 'NIRAPAD_NEW_PASSWORD', 'NIRAPAD_SECURITY_ADMINS']) {
  if (!process.env[v]) {
    console.error(`set ${v} in the environment`);
    process.exit(2);
  }
}
const store = new Store(path.resolve(args.data));
try {
  // Only designated security administrators may approve (D10): their emails come from the environment.
  const designated = (process.env.NIRAPAD_SECURITY_ADMINS || '').split(',').map((e) => e.trim()).filter(Boolean);
  const id = addUserBreakGlass(
    store,
    { email: args.email, name: args.name, role: args.role, geoScope: args.geo || '*', password: process.env.NIRAPAD_NEW_PASSWORD },
    [
      { email: args['approver-a'], password: process.env.NIRAPAD_APPROVER_A_PASSWORD },
      { email: args['approver-b'], password: process.env.NIRAPAD_APPROVER_B_PASSWORD },
    ],
    { designated },
  );
  console.log(`created ${id} (${args.role}); approved by ${args['approver-a']} and ${args['approver-b']}; audited`);
} catch (err) {
  console.error(`refused: ${err.message}`);
  process.exitCode = 1;
} finally {
  store.close();
}
