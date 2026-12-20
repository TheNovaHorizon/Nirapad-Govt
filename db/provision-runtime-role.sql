-- Creates the login role the NIRAPAD application connects as, and makes it a member of nirapad_app.
-- Run once per environment, AFTER the application has run its migrations (which create nirapad_app):
--   psql "$OWNER_URL" -v login_role=nirapad_app_login -v login_password="$APP_DB_PASSWORD" -f db/provision-runtime-role.sql
-- The owner connection is used only for this step and for migrations. The application never runs as the owner.
-- The password comes from the environment or a secret store, never from source control.
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L IN ROLE nirapad_app', :'login_role', :'login_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'login_role')
\gexec
SELECT format('GRANT nirapad_app TO %I', :'login_role')
WHERE NOT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles u ON u.oid = m.member WHERE r.rolname = 'nirapad_app' AND u.rolname = :'login_role')
\gexec
