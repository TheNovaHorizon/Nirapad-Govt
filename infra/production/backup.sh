#!/usr/bin/env bash
# Production backup: Neon PostgreSQL snapshot, encrypted, uploaded to Cloudflare R2 and read back to verify.
# Replaces the earlier local-only dump, which never reached off-site storage.
# Required: NIRAPAD_BACKUP_DATABASE_URL (read-only role, direct connection), BACKUP_PASSPHRASE_FILE, R2_* variables.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
exec node "$here/../../tools/scripts/backup-neon.js" backup
