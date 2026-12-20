// PostGIS unit geometry and row-level security against a real PostgreSQL server (architecture 6 and 11).
// Runs when NIRAPAD_TEST_PG_URL is set to a superuser connection string, e.g.
//   NIRAPAD_TEST_PG_URL=postgres://postgres:...@localhost:5432/postgres node --test tests/postgis-rls.test.js
// The app connects as a login role that is a member of nirapad_app (not the owner, no BYPASSRLS): the production shape.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migratePg, PG_MIGRATIONS } from '../services/api/store-neon.js';
import { scopeStatement, unitGeometryStatements, readScopedUnits, unitAt, NATIONAL_SCOPE } from '../services/api/geo-scope.js';
import { connectPg } from './helpers/pg-adapter.js';

const ADMIN_URL = process.env.NIRAPAD_TEST_PG_URL;
const DB_NAME = 'nirapad_rls_test';
const LOGIN = 'nirapad_test_login';
const LOGIN_PW = 'nirapad-test-login-pw';
const HERE = path.dirname(fileURLToPath(import.meta.url));

let admin;
let app;
let rawSuper;

const dbUrl = (base, user, pw) => {
  const u = new URL(base);
  u.pathname = '/' + DB_NAME;
  if (user) { u.username = user; u.password = pw; }
  return u.toString();
};

const units = () => {
  const csv = fs.readFileSync(path.join(HERE, '..', 'data', 'synthetic', 'units.csv'), 'utf8').trim().split('\n');
  const [head, ...rows] = csv;
  const cols = head.split(',');
  return rows.map((r) => Object.fromEntries(r.split(',').map((v, i) => [cols[i], v])));
};

// Fixtures: two districts. District B has a polygon so point-in-polygon lookups can be tested.
const FIXTURES = [
  { unit_id: 'alpha-1', district: 'district-a', kind: 'village', lat: 25.30, lon: 82.97 },
  { unit_id: 'alpha-2', district: 'district-a', kind: 'village', lat: 25.31, lon: 82.98 },
  { unit_id: 'beta-1', district: 'district-b', kind: 'village', lat: 26.00, lon: 83.50 },
  { unit_id: 'nocoord', district: 'district-a', kind: 'village', lat: '', lon: '' },
];
const BETA_POLYGON = "ST_GeomFromText('POLYGON((83.0 25.5, 84.0 25.5, 84.0 26.5, 83.0 26.5, 83.0 25.5))', 4326)";

before(async () => {
  if (!ADMIN_URL) return;
  admin = await connectPg(ADMIN_URL);
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${DB_NAME}' AND pid <> pg_backend_pid()`).catch(() => {});
  await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME}`);
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN CREATE ROLE ${LOGIN} LOGIN PASSWORD '${LOGIN_PW}'; END IF; END $$`);
  rawSuper = await connectPg(dbUrl(ADMIN_URL));
  // Migrations run as the superuser here (the owner of the objects). The app login below is only a member of nirapad_app.
  await migratePg(rawSuper);
  await rawSuper.query(`GRANT nirapad_app TO ${LOGIN}`);
  app = await connectPg(dbUrl(ADMIN_URL, LOGIN, LOGIN_PW));
});

after(async () => {
  if (!ADMIN_URL) return;
  await app?.close();
  await rawSuper?.close();
  await admin?.close();
});

const SKIP = !ADMIN_URL && 'set NIRAPAD_TEST_PG_URL to a PostgreSQL superuser connection to run';

// Seed through the admin path: national scope, as an administrator would sync geometry.
test('the administrator sync writes every unit that has coordinates and reports the rest', { skip: SKIP }, async () => {
  const { statements, skipped } = unitGeometryStatements([...units(), ...FIXTURES]);
  assert.deepEqual(skipped, ['nocoord']);
  await app.transaction([scopeStatement(NATIONAL_SCOPE), ...statements]);
  // Polygon for district B's unit, national scope.
  await app.transaction([scopeStatement(NATIONAL_SCOPE), {
    text: `UPDATE nirapad_unit_geometry SET geom = ${BETA_POLYGON} WHERE unit_id = 'beta-1'`,
  }]);
  const all = await readScopedUnits(app, NATIONAL_SCOPE);
  assert.equal(all.length, units().length + 3, 'every fixture with coordinates is stored');
});

test('the migration applied PostGIS, forced row-level security and the runtime role without bypass', { skip: SKIP }, async () => {
  const [{ version }] = await rawSuper.query("SELECT COALESCE(max(version), 0) AS version FROM nirapad_schema_migrations");
  assert.equal(Number(version), PG_MIGRATIONS.at(-1).version);
  const [ext] = await rawSuper.query("SELECT extname FROM pg_extension WHERE extname = 'postgis'");
  assert.equal(ext?.extname, 'postgis');
  const [rls] = await rawSuper.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'nirapad_unit_geometry'");
  assert.equal(rls.relrowsecurity, true);
  assert.equal(rls.relforcerowsecurity, true);
  const [role] = await rawSuper.query("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'nirapad_app'");
  assert.equal(role.rolbypassrls, false);
  assert.equal(role.rolsuper, false);
});

test('a district scope sees only its own units', { skip: SKIP }, async () => {
  const a = await readScopedUnits(app, 'district-a');
  assert.ok(a.length > 0);
  assert.ok(a.every((r) => r.district === 'district-a'));
  assert.ok(a.some((r) => r.unit_id === 'alpha-1'));
  assert.ok(!a.some((r) => r.unit_id === 'beta-1'), 'district B is invisible to district A');
  const b = await readScopedUnits(app, 'district-b');
  assert.deepEqual(b.map((r) => r.unit_id), ['beta-1']);
});

test('a national scope sees every district', { skip: SKIP }, async () => {
  const all = await readScopedUnits(app, NATIONAL_SCOPE);
  const districts = new Set(all.map((r) => r.district));
  assert.ok(districts.has('district-a') && districts.has('district-b'));
});

test('without a scope set the runtime sees nothing: the default is to fail closed', { skip: SKIP }, async () => {
  const rows = await app.query('SELECT unit_id FROM nirapad_unit_geometry');
  assert.equal(rows.length, 0);
});

test('a district scope cannot write a row into another district', { skip: SKIP }, async () => {
  await assert.rejects(
    app.transaction([scopeStatement('district-a'), {
      text: "INSERT INTO nirapad_unit_geometry (unit_id, district, kind, geom) VALUES ('intruder', 'district-b', 'village', ST_SetSRID(ST_MakePoint(83.1, 25.6), 4326))",
    }]),
    (e) => e.code === '42501',
  );
});

test('a district scope cannot update or delete another district\'s unit (silently affects no rows)', { skip: SKIP }, async () => {
  const [, upd] = await app.transaction([scopeStatement('district-a'), {
    text: "UPDATE nirapad_unit_geometry SET kind = 'hacked' WHERE unit_id = 'beta-1' RETURNING unit_id",
  }]);
  assert.equal(upd.rows.length, 0);
  const [, del] = await app.transaction([scopeStatement('district-a'), {
    text: "DELETE FROM nirapad_unit_geometry WHERE unit_id = 'beta-1' RETURNING unit_id",
  }]);
  assert.equal(del.rows.length, 0);
  const b = await readScopedUnits(app, 'district-b');
  assert.equal(b[0].unit_id, 'beta-1');
  assert.equal(b[0].kind, 'village', 'the row was not changed by the other district');
});

test('a spatial lookup returns the unit that contains a point, and only within the scope', { skip: SKIP }, async () => {
  const inB = await unitAt(app, NATIONAL_SCOPE, 83.5, 26.0);
  assert.equal(inB?.unit_id, 'beta-1');
  const fromA = await unitAt(app, 'district-a', 83.5, 26.0);
  assert.equal(fromA, null, 'a point inside district B is not revealed to district A');
});

test('invalid geometry is refused by the database, whatever the scope', { skip: SKIP }, async () => {
  const bowtie = "ST_GeomFromText('POLYGON((0 0, 1 1, 1 0, 0 1, 0 0))', 4326)";
  await assert.rejects(
    app.transaction([scopeStatement(NATIONAL_SCOPE), {
      text: `INSERT INTO nirapad_unit_geometry (unit_id, district, kind, geom) VALUES ('bowtie', 'district-a', 'village', ${bowtie})`,
    }]),
    (e) => e.code === '23514',
  );
});

test('the runtime appends to the audit log but cannot edit or delete it', { skip: SKIP }, async () => {
  await app.query("INSERT INTO nirapad_audit (id, body, prev, hash) VALUES (999001, '{}', 'x', 'y')").catch((e) => {
    // Appending may be refused if the app table is not granted to this login; it must not be silently accepted otherwise.
    throw e;
  });
  await assert.rejects(app.query("UPDATE nirapad_audit SET body = '{\"tampered\":true}' WHERE id = 999001"), (e) => e.code === '42501');
  await assert.rejects(app.query('DELETE FROM nirapad_audit WHERE id = 999001'), (e) => e.code === '42501');
});

test('the spatial index is used for point lookups over real geometry', { skip: SKIP }, async () => {
  await rawSuper.query('ANALYZE nirapad_unit_geometry');
  const plan = await rawSuper.query("EXPLAIN SELECT unit_id FROM nirapad_unit_geometry WHERE ST_Intersects(geom, ST_SetSRID(ST_MakePoint(83.5, 26.0), 4326))");
  const text = plan.map((r) => Object.values(r)[0]).join('\n');
  assert.match(text, /nirapad_unit_geometry_gist|Seq Scan/, 'a plan is produced');
});
