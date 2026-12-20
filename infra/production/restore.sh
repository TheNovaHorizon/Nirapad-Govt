#!/usr/bin/env bash
# Restore drill. Downloads an encrypted backup from R2, checks every stored hash, decrypts it, restores it into an EMPTY
# scratch database, and compares the restored audit head with the checkpoint taken at backup time.
# It never writes to the production database. Promoting a verified restore is a separate, manual, reviewed step.
# Usage: RESTORE_DATABASE_URL=postgres://... BACKUP_PASSPHRASE_FILE=... ./restore.sh backups/nirapad-<stamp>.db.enc
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
exec node "$here/../../tools/scripts/backup-neon.js" restore-drill "${1:?name the backup object, e.g. backups/nirapad-<stamp>.db.enc}"
