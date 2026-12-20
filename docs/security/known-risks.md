# Known risks and gaps

This register lists what the build does not yet do, or does not yet prove. Each item is closed by a named check or accepted by a person before any real use.

## Open risks

1. **Storage in Phase 0 is SQLite (`services/api/store.js`).** Single process, synchronous writes, append-only audit triggers. The Neon adapter (`services/api/store-neon.js`) and its PostGIS row-level security are tested against PostgreSQL 16 and PostGIS 3.4 (13 checks). It is not deployed.
2. **Neon batched writes can lose changes.** The adapter flushes every `NIRAPAD_FLUSH_MS` (default 5000 ms). A crash loses changes made since the last completed flush. Acceptable only with the RPO agreed for the pilot.
3. **Identity is a local account gate.** Passwords are scrypt-hashed, sessions expire after 8 hours, and privileged roles require TOTP. Login attempts are limited per remote address. Behind a reverse proxy every client shares one address, so the proxy must be configured before production use. Cloudflare Access is supported (`services/api/cloudflare-access.js`); the Access application itself is external.
4. **TLS is terminated outside the app.** The app sends HSTS and sets session cookies as `Secure` when `NODE_ENV=production` (override with `NIRAPAD_SECURE_COOKIE=0|1`). Certificates and the proxy are the deployer's responsibility.
5. **The initial admin password is printed once to the console** when `NIRAPAD_ADMIN_PASSWORD` is not set. Set it explicitly in any deployed environment.
6. **Alert channels are shadow only.** CAP drafts are generated and logged. No SMS, IVRS or email adapter exists, which is correct for Phase 0. Dispatch is refused for external channels.
7. **The Durable Object fast path (`apps/savdhan`) matches the core state machine in tests but is not deployed.** The Cloudflare runtime, its storage and queues are untested.
8. **Replay uses synthetic events only.** Real validation needs official warning records and gauge data under agreement.
9. **Browser checks have not run in the build environment.** The offline field app, base-map render and smoke tests need a working Chrome (`CHROME_PATH`). The sandbox Chromium does not start headless. The administration console redesign (responsive drawer, attention queue, idle sign-out) is covered by static tests only; its layout has not been looked at in a browser and needs a visual review on desktop and phone widths before pilot use.
10. **Offline field operation is tested by simulation.** The 73-hour case simulates observation age; it does not measure elapsed time on a device.
11. **Accessibility is partly audited.** `npm run a11y` (axe-core, WCAG 2.1 A/AA, 27 pages in English and Hindi) reports no violations. Keyboard-only use and screen-reader checks by a person have not been done.
12. **Security scanning is partly run.** The local Semgrep rule set was reviewed (see `security/triage-semgrep.md`). The registry rule packs, Trivy, the SBOM job and a full Gitleaks run in CI have not been executed here. The project has no runtime npm dependencies, so there is no third-party package to audit.
13. **The container image is unbuilt.** `infra/docker/Dockerfile` and the compose file are written; Docker is not available in the build environment.
14. **Raster batch extraction (`pipelines/batch/extract_units.py`) is unverified on real data.** Library versions must be confirmed against a known-good sample. Sentinel-2 expects 10 m SCL resampled upstream; IMERG uses nearest-cell fallback for units smaller than a grid cell.
15. **The wake budget is an estimate.** `tests/wake-budget/simulate.js` uses placeholder costs. Only a measurement against Neon's current quota (`tools/scripts/measure-neon.js`) can close the Phase 0 criterion.
16. **Backups are local.** `tools/scripts/backup-store.js` writes to the same host. Copy them off-host.
17. **Hindi covers every UI string but not server messages.** Server error messages, audit detail text and role labels remain English.
18. **All data is synthetic.** Every unit, value and warning is generated and labelled synthetic. None of it describes real places or events.

## Closed in this build

- Security headers (CSP, frame denial, nosniff, referrer, COOP/CORP, Permissions-Policy) on API and page responses; HSTS in production.
- Slow-client protection: header, request and idle timeouts and a header-count limit on the HTTP server.
- Request bodies are capped at 6 MB; error responses never include stack traces.
- Hindi translation coverage is enforced by `tests/i18n-coverage.test.js`.
- Blueprint v3.0 repository layout (`services/api`, `packages/core`, `apps/savdhan`, `pipelines/batch`, `infra/docker`).

## Basemap licence (recorded for the land-outline base layer)

- Layer: Natural Earth 1:110m land outline, at `web/shared/basemap/land-110m.geojson`, from `world-atlas@2.0.2`. Provenance and conversion steps are in `web/shared/basemap/SOURCE.md`.
- Licence: Natural Earth data is public domain. The `world-atlas` package code is ISC.
- Status: enabled in `config/basemap.json` for the land outline only. No detailed tiles are included. Verify the public-domain statement against naturalearthdata.com before any public release.
