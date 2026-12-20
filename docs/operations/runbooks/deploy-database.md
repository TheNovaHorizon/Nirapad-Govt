# Runbook: first-time database setup for an environment

1. Create the Neon project and the owner connection string. Store it in the secret manager as `OWNER_URL`. Never commit it.
2. Start the app once with `OWNER_URL` as `NIRAPAD_DATABASE_URL` so it runs the numbered migrations (`migratePg`). It creates `nirapad_app` with NOLOGIN and NOBYPASSRLS.
3. Create the application login role. Generate a long random password and store it as `APP_DB_PASSWORD`:
   `psql "$OWNER_URL" -v login_role=nirapad_app_login -v login_password="$APP_DB_PASSWORD" -f db/provision-runtime-role.sql`
4. Build the application connection string with the login role and set it as `NIRAPAD_DATABASE_URL` for the running app. Do not use the owner string at runtime.
5. Confirm the app cannot bypass row-level security. `SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'nirapad_app_login'` must return `false, false`. Connected as the login role, `SELECT count(*) FROM nirapad_unit_geometry` with no scope set must return 0.
6. Rotate `APP_DB_PASSWORD` on the schedule in the operations policy, by repeating step 3 with `ALTER ROLE` and updating the secret.
