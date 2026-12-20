// Boundary geometry for administrative units (architecture 3): geometry validity, CRS, point-in-polygon,
// overlap screening, and boundary versions that are retired, never overwritten.
// Planar arithmetic in EPSG:4326 degrees. Good for screening and containment in a district; not geodesic and not
// survey-grade. Overlap results are candidates for human review, not proof.
export const CRS = 'EPSG:4326';
export const MIN_RING_POSITIONS = 4;
export const MAX_RINGS_PER_POLYGON = 50;

export class BoundaryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BoundaryError';
  }
}

const ensure = (data) => {
  data.geography ??= { units: {}, crosswalks: [] };
  data.geography.boundaries ??= {};
  return data.geography.boundaries;
};

const inLonLat = (p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])
  && p[0] >= -180 && p[0] <= 180 && p[1] >= -90 && p[1] <= 90;

/** Polygons as arrays of rings: [ [ [lon,lat]... ] ]. MultiPolygon is an array of polygons. */
export function polygonsOf(geometry) {
  if (!geometry || typeof geometry !== 'object') throw new BoundaryError('geometry must be an object');
  if (geometry.type === 'Polygon') return [geometry.coordinates];
  if (geometry.type === 'MultiPolygon') return geometry.coordinates;
  throw new BoundaryError('geometry must be a Polygon or MultiPolygon');
}

const sameXY = (a, b) => a[0] === b[0] && a[1] === b[1];

/** Ring checks: closed, enough distinct positions, valid coordinates, no zero-length edges. */
export function validateRing(ring) {
  const problems = [];
  if (!Array.isArray(ring) || ring.length < MIN_RING_POSITIONS) return ['ring needs at least four positions'];
  if (!ring.every(inLonLat)) problems.push('every position must be a finite [lon, lat] inside the world');
  if (problems.length) return problems;
  if (!sameXY(ring[0], ring[ring.length - 1])) problems.push('ring is not closed (first and last positions differ)');
  for (let i = 1; i < ring.length; i++) {
    if (sameXY(ring[i - 1], ring[i])) { problems.push(`zero-length edge at position ${i}`); break; }
  }
  if (!problems.length && selfIntersects(ring)) problems.push('ring crosses itself');
  return problems;
}

const orient = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

// Strict proper crossing: segments that share an endpoint or only touch do not count.
function properCross(p1, p2, p3, p4) {
  const d1 = orient(p3, p4, p1), d2 = orient(p3, p4, p2), d3 = orient(p1, p2, p3), d4 = orient(p1, p2, p4);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** True if any two non-adjacent edges of the ring cross. Quadratic: fine for boundary-scale rings. */
export function selfIntersects(ring) {
  const n = ring.length - 1; // last position repeats the first
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // first and last edges share the start point
      if (properCross(ring[i], ring[i + 1], ring[j], ring[j + 1])) return true;
    }
  }
  return false;
}

/** Ray casting for one ring. Points exactly on an edge are treated as inside (boundary counts as the unit). */
function inRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Point in a Polygon (outer ring then holes) or MultiPolygon geometry. */
export function containsPoint(geometry, lon, lat) {
  const pt = [lon, lat];
  for (const poly of polygonsOf(geometry)) {
    const [outer, ...holes] = poly;
    if (inRing(pt, outer) && !holes.some((h) => inRing(pt, h))) return true;
  }
  return false;
}

export function bboxOf(geometry) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const poly of polygonsOf(geometry)) for (const ring of poly) for (const [x, y] of ring) {
    if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

/** Full geometry validation for a boundary before it is stored. */
export function validateGeometry(geometry, crs = CRS) {
  const problems = [];
  if (crs !== CRS) return [`coordinate reference system must be ${CRS}; got ${crs}`];
  let polys;
  try { polys = polygonsOf(geometry); } catch (err) { return [err.message]; }
  if (!polys.length) return ['geometry has no polygons'];
  for (const poly of polys) {
    if (!Array.isArray(poly) || !poly.length) { problems.push('a polygon has no rings'); continue; }
    if (poly.length > MAX_RINGS_PER_POLYGON) { problems.push('too many rings in one polygon'); continue; }
    for (const ring of poly) problems.push(...validateRing(ring));
    if (poly[0] && !problems.length) {
      // Each hole must sit inside the outer ring, judged by its first position.
      for (const hole of poly.slice(1)) if (!inRing(hole[0], poly[0])) problems.push('a hole lies outside its outer ring');
    }
  }
  return [...new Set(problems)];
}

/** Boundary versions for a unit, oldest first. The active version is the one with no validTo. */
export function boundaryHistory(data, unitId) {
  return (ensure(data)[unitId] ?? []).slice();
}

/** The boundary in force at a date. Versions are closed with validTo, never deleted. */
export function activeBoundary(data, unitId, on = new Date().toISOString().slice(0, 10)) {
  return boundaryHistory(data, unitId).find((b) => b.validFrom <= on && (b.validTo == null || on < b.validTo)) ?? null;
}

/** Records a new boundary version and closes the previous active one at validFrom. Validation must pass first. */
export function setBoundary(data, unitId, { geometry, crs = CRS, validFrom, source, licence = null }, actor) {
  const units = data.geography?.units ?? {};
  const unit = units[unitId] ?? data.units?.[unitId];
  if (!unit) throw new BoundaryError('unit does not exist');
  const problems = validateGeometry(geometry, crs);
  if (problems.length) throw new BoundaryError(problems.join('; '));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(validFrom ?? ''))) throw new BoundaryError('validFrom must be YYYY-MM-DD');
  if (!source || !String(source).trim()) throw new BoundaryError('a source is required for every boundary');
  const all = ensure(data);
  const hist = (all[unitId] ??= []);
  const prev = hist.find((b) => b.validTo == null);
  if (prev && validFrom <= prev.validFrom) throw new BoundaryError('a new boundary must start after the active one');
  if (prev) prev.validTo = validFrom;
  const version = { version: hist.length + 1, validFrom, validTo: null, crs, geometry, bbox: bboxOf(geometry), source: String(source).trim().slice(0, 200), licence, setBy: actor };
  hist.push(version);
  return version;
}

/**
 * Units whose boundary in force on `on` contains the point. Units without a boundary are reported separately, so
 * a point that matches nothing is never mistaken for a point outside every unit.
 */
export function locate(data, lon, lat, on = new Date().toISOString().slice(0, 10)) {
  if (!inLonLat([lon, lat])) throw new BoundaryError('point must be a finite lon, lat');
  const all = ensure(data);
  const matches = [], withoutBoundary = [];
  for (const unitId of Object.keys(data.geography?.units ?? {})) {
    const b = activeBoundary(data, unitId, on);
    if (!b) { withoutBoundary.push(unitId); continue; }
    if (containsPoint(b.geometry, lon, lat)) matches.push(unitId);
  }
  return { matches, unitsWithoutBoundary: withoutBoundary.length, on, crs: CRS, method: 'planar-ray-casting' };
}

/**
 * Pairs of active boundaries that look as if they overlap: bounding boxes meet and a proper edge crossing or a
 * vertex of one lying inside the other. Output is for review, not a verdict.
 */
export function overlapCandidates(data, on = new Date().toISOString().slice(0, 10)) {
  const all = ensure(data);
  const active = Object.keys(all).map((id) => ({ id, b: activeBoundary(data, id, on) })).filter((x) => x.b);
  const out = [];
  for (let i = 0; i < active.length; i++) for (let j = i + 1; j < active.length; j++) {
    const A = active[i], B = active[j];
    const [ax1, ay1, ax2, ay2] = A.b.bbox, [bx1, by1, bx2, by2] = B.b.bbox;
    if (ax2 < bx1 || bx2 < ax1 || ay2 < by1 || by2 < ay1) continue;
    if (edgesCross(A.b.geometry, B.b.geometry) || vertexInside(A.b.geometry, B.b.geometry) || vertexInside(B.b.geometry, A.b.geometry)) {
      out.push({ a: A.id, b: B.id, on, review: 'candidate overlap; confirm against the source boundaries' });
    }
  }
  return out;
}

function edgesCross(g1, g2) {
  for (const p1 of polygonsOf(g1)) for (const r1 of p1) for (let i = 0; i < r1.length - 1; i++) {
    for (const p2 of polygonsOf(g2)) for (const r2 of p2) for (let j = 0; j < r2.length - 1; j++) {
      if (properCross(r1[i], r1[i + 1], r2[j], r2[j + 1])) return true;
    }
  }
  return false;
}

function vertexInside(g1, g2) {
  for (const poly of polygonsOf(g1)) for (const ring of poly) for (const [x, y] of ring.slice(0, -1)) {
    if (containsPoint(g2, x, y)) return true;
  }
  return false;
}
