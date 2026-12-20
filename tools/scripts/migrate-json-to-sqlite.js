// One-time import of a Phase 0 JSON data file into the SQLite database. Refuses to overwrite a non-empty database.
// Usage: node tools/scripts/migrate-json-to-sqlite.js <old.json> <new.db>
import fs from 'node:fs';
import { Store } from '../../services/api/store.js';

const [jsonPath, dbPath] = process.argv.slice(2);
if (!jsonPath || !dbPath) {
  console.error('usage: migrate-json-to-sqlite.js <old.json> <new.db>');
  process.exit(2);
}
const store = new Store(dbPath);
if (store.data.audit.length || store.data.users.length) {
  console.error(`${dbPath} already holds data; refusing to overwrite`);
  store.close();
  process.exit(1);
}
const legacy = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
// The audit chain is copied as-is; verification after import proves it survived.
for (const [k, v] of Object.entries(legacy)) if (k in store.data) store.data[k] = v;
store.save();
const check = store.verifyAudit();
store.close();
console.log(`imported ${jsonPath} into ${dbPath}; audit chain ${check.ok ? 'verified' : 'BROKEN at ' + check.brokenAt}`);
process.exitCode = check.ok ? 0 : 1;
