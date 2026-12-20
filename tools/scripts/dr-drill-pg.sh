#!/usr/bin/env bash
# Disaster-recovery drill for the PostgreSQL store (architecture 14). Dumps the source database, restores it into a
# new database, and checks that the restored store opens, the audit chain verifies and the row counts match.
# Usage: SRC_URL=postgres://owner:...@host/db DR_URL=postgres://owner:...@host/db_restore tools/scripts/dr-drill-pg.sh
# DR_URL names an empty database that will be overwritten. Never point it at production.
set -euo pipefail
: "${SRC_URL:?set SRC_URL to the source owner connection string}"
: "${DR_URL:?set DR_URL to an empty scratch database}"
DUMP="${DUMP_FILE:-$(mktemp -t nirapad-dr-XXXX.dump)}"
echo "1/4 dump source"
pg_dump --format=custom --no-owner --no-privileges --file "$DUMP" "$SRC_URL"
echo "2/4 restore into scratch database"
pg_restore --clean --if-exists --no-owner --no-privileges --dbname "$DR_URL" "$DUMP"
echo "3/4 compare row counts"
for t in nirapad_state nirapad_audit nirapad_unit_geometry; do
  s=$(psql -tA "$SRC_URL" -c "SELECT count(*) FROM $t")
  d=$(psql -tA "$DR_URL" -c "SELECT count(*) FROM $t")
  echo "   $t source=$s restored=$d"
  [ "$s" = "$d" ] || { echo "MISMATCH in $t"; exit 1; }
done
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
echo "4/4 open the restored store and verify the audit chain (node)"
node --input-type=module -e "
import { NeonStore } from '$ROOT/services/api/store-neon.js';
import { connectPg } from '$ROOT/tests/helpers/pg-adapter.js';
const c = await connectPg(process.env.DR_URL);
const s = await NeonStore.open(c, { migrate: false });
const v = s.verifyAudit();
console.log('   audit', JSON.stringify(v));
await c.close();
if (!v.ok) { console.error('audit chain does not verify'); process.exit(1); }
"
rm -f "$DUMP"
echo "DR drill passed"
