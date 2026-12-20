# Runbook: restore the NIRAPAD database on Neon

Scope: the Neon Postgres project that holds `nirapad_state` and `nirapad_audit`. Backups are Neon branches and point-in-time restore, not a copy of a local file.

Before you start
- Name the incident, the time it began, and the last time the data was known to be correct.
- Confirm you have the Neon project owner role. Restores are destructive to the branch you point at; restore into a new branch first.

Steps
1. Create a restore branch from the point in time before the incident, in the Neon console or with the Neon CLI. Do not restore over the production branch.
2. Point a local copy of the app at the restore branch with `NIRAPAD_DATABASE_URL` and run `npm run guard`.
3. Check the audit chain before trusting any data: open the store and call `verifyAudit()`. It must report `ok: true` with the expected entry count and head.
4. Compare the restored unit, facility and alert counts with the last known figures from the incident log.
5. Only after step 3 and 4 pass, switch production to the restore branch by updating the connection string secret, then restart the app.
6. Record the restore in the audit log through the admin console, with the reason and the branch id.

Do not
- edit `nirapad_audit` rows (the database refuses it; do not try to bypass the trigger).
- run the migration as the application login role. Migrations run as the owner.

Verify the steps against the current Neon documentation before the first real use: branch and restore commands change between Neon releases.


Local rehearsal: `tools/scripts/dr-drill-pg.sh` dumps a database, restores it into a scratch database and checks row counts and the audit chain. It is a rehearsal of the mechanism only; it does not replace the Neon branch restore above.
