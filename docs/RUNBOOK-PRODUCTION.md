# NIRAPAD production runbook

Scope: running NIRAPAD on one host with Docker (recommended) or systemd. All components are free and open source: Caddy (HTTPS via Let's Encrypt), PostgreSQL 16 with PostGIS 3.4, Node.js 22.

## 1. Before go-live (every item must be done)
1. Set up a server with a public domain. Open ports 80 and 443 only.
2. `cp infra/production/production.env.example infra/production/production.env`, then fill every value. Keep this file out of version control and readable only by the operator.
3. Run the preflight. It must print `preflight passed`:
   `docker compose --env-file infra/production/production.env -f infra/production/docker-compose.yml run --rm --no-deps app node services/api/preflight.js`
4. Start: `docker compose --env-file infra/production/production.env -f infra/production/docker-compose.yml up -d --build`
5. Check `https://<domain>/api/health` returns OK and that the certificate is valid.
6. Sign in as the administrator, add a passkey on a real device, then add a second administrator with a passkey. Keep at least two administrators.
7. Run one backup and one restore into an empty database (section 3). A backup that has not been restored is not a backup.
8. Confirm `https://<domain>/.well-known/security.txt` shows your real contact and a future expiry date.

## 2. Routine operation
- Health: `/api/health`. Metrics: `/api/metrics` with the metrics token, never public.
- Logs: `docker compose ... logs -f app`. Logs must not contain passwords, tokens or phone numbers; report any that do.
- Updates: rebuild and restart the app container. Installed field and citizen apps update themselves on their next visit; no reinstall is needed.
- Renew certificates: automatic through Caddy. Check the proxy logs if renewal fails.
- Security updates: review `npm audit` output and `docs/security/dependencies.md` monthly. Adopt a dependency update only after its release is at least 14 days old.

## 3. Backup and restore
- Backup nightly: `BACKUP_DIR=/var/backups/nirapad NIRAPAD_DATABASE_URL=... BACKUP_PASSPHRASE_FILE=/etc/nirapad/backup.pass infra/production/backup.sh`. Schedule with cron or a systemd timer.
- Copy backups off the host to a second location. Store the passphrase separately from the backups.
- Restore into an empty database only: `TARGET_DATABASE_URL=... BACKUP_PASSPHRASE_FILE=... infra/production/restore.sh <dump file>`. The script refuses a non-empty database.
- Test a restore every quarter and record the date and result.

## 4. Passkey and account incidents
- Lost phone: another administrator opens **Users and roles** and clicks **Request passkey reset** on the account, with a reason of at least 10 characters. The request is a change request. Two different administrators, neither of them the requester, must approve it, each confirming with their own passkey. Approval removes that account's passkeys, ends its sessions and sends a notice. The user then signs in with a password and adds a new passkey.
- An administrator cannot request or approve a reset of their own account. The requester cannot approve their own change.
- Suspected compromise of an account: reset its passkeys and sessions, review the audit log, and report the incident under your government's incident process.

## 5. Things this runbook does not cover (out of scope for the free stack)
- Mobile-number sign-in: keep `NIRAPAD_PHONE_KEY` unset until consent and a legal basis are recorded.
- Google, Facebook and X sign-in: keep off until your government authorises each provider.
- SMS codes: keep off until an SMS account and India DLT registration exist.
- Store apps (Android, iOS): need Google Play and Apple developer accounts. See `native/README.md`.
- Independent security review and a real-device passkey test: must be completed by people outside this codebase before production use.

## 6. Quarantine override
- An override is requested by an administrator from the Quarantine screen, with a reason, after a fresh passkey check. Two other administrators must approve, each with a fresh passkey check.
- An override records the decision on the quarantined row. It does not import, publish or change any accepted data. To bring corrected data in, upload a corrected file.
- Guard rejections (Phase 0 classes) cannot be overridden.
