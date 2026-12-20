# Runbook: restore the data store (Phase 0)

The Phase 0 build stores everything in one SQLite database (`.data/nirapad.db`, or `NIRAPAD_DATA_FILE`; take backups with `node tools/scripts/backup-store.js`, which is safe while the server runs).

1. Stop the server.
2. Keep the damaged file. Copy it with a timestamp for the investigation.
3. Restore the most recent store backup taken by `node tools/scripts/backup-store.js` to the data path. Do not restore from a JSON export: exports are for analysis and exclude password hashes, so they cannot restore sign-in.
4. Start the server. Run **Re-evaluate** to rebuild states and alerts from the readings.
5. Verify the audit chain. A restore starts a new chain at the restored entry; record this in the incident log.

In Phase 1 this becomes a Neon point-in-time restore, governed by the RPO and RTO in architecture section 11.1.
