// PostGIS unit geometry with row-level security by geographic scope (architecture 6, 11: "Role-based access plus geographic
// scope, enforced in API and database row-level security").
//
// The runtime connects as a role that is not the table owner and has no BYPASSRLS. Before reading, the request's
// scope is set for the transaction with set_config('nirapad.scope', ..., true). The policy in migration 2 allows a row
// only when its district equals that scope, or when the scope is '*' (national users). With no scope set the setting is
// NULL and no row matches, so the default is to see nothing.
//
// Writes that change geometry (the unit sync) run under scope '*' by an administrator; the policy checks WITH CHECK too.

export const SCOPE_SETTING = 'nirapad.scope';
export const NATIONAL_SCOPE = '*';

/** Statement that sets the scope for the enclosing transaction only. */
export function scopeStatement(scope) {
  if (typeof scope !== 'string' || !scope.trim()) throw new Error('a geographic scope is required (a district code or "*")');
  if (scope.length > 120) throw new Error('scope is too long');
  return { text: "SELECT set_config('nirapad.scope', $1, true)", params: [scope.trim()] };
}

/** Upsert statements for units with coordinates. Units without coordinates are skipped and reported, never guessed. */
export function unitGeometryStatements(units) {
  const statements = [];
  const skipped = [];
  for (const u of units) {
    // Empty or missing coordinates must be skipped, not coerced: Number('') and Number(null) are 0, which is a real place.
    const present = (v) => v !== undefined && v !== null && String(v).trim() !== '';
    const lon = present(u.lon) ? Number(u.lon) : NaN;
    const lat = present(u.lat) ? Number(u.lat) : NaN;
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lon) > 180 || Math.abs(lat) > 90) {
      skipped.push(u.unit_id ?? u.id ?? null);
      continue;
    }
    statements.push({
      text: `INSERT INTO nirapad_unit_geometry (unit_id, district, kind, geom) VALUES ($1, $2, $3, ST_SetSRID(ST_MakePoint($4, $5), 4326))
             ON CONFLICT (unit_id) DO UPDATE SET district = EXCLUDED.district, kind = EXCLUDED.kind, geom = EXCLUDED.geom, updated_at = now()`,
      params: [String(u.unit_id ?? u.id), String(u.district), String(u.kind ?? 'unit'), lon, lat],
    });
  }
  return { statements, skipped };
}

/**
 * Reads units visible to a scope. Runs in one transaction so the scope applies to the read.
 * @returns {Promise<Array<{unit_id, district, kind, geojson}>>}
 */
export async function readScopedUnits(client, scope) {
  const results = await client.transaction([
    scopeStatement(scope),
    {
      text: 'SELECT unit_id, district, kind, ST_AsGeoJSON(geom) AS geojson FROM nirapad_unit_geometry ORDER BY unit_id',
    },
  ]);
  const r = results?.[1];
  return Array.isArray(r) ? r : (r?.rows ?? []);
}

/** Point-in-polygon style lookup: the unit (if any) that contains a coordinate, within the scope. */
export async function unitAt(client, scope, lon, lat) {
  const results = await client.transaction([
    scopeStatement(scope),
    {
      text: 'SELECT unit_id, district, kind FROM nirapad_unit_geometry WHERE ST_Intersects(geom, ST_SetSRID(ST_MakePoint($1, $2), 4326)) ORDER BY unit_id LIMIT 1',
      params: [Number(lon), Number(lat)],
    },
  ]);
  const r = results?.[1];
  const rows = Array.isArray(r) ? r : (r?.rows ?? []);
  return rows[0] ?? null;
}
