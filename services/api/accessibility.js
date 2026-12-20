// Travel-time accessibility (architecture 8, GAMYA; 10, service-area analysis). A road network of nodes and edges is
// stored with its source and licence. Each unit's origin is snapped to the network, shortest travel times are computed
// with Dijkstra, and each facility type reports the time to its nearest reachable facility.
// Limits: planar-free haversine distances; nearest-node search is a linear scan (fine at pilot scale, not city scale);
// speeds are per edge and the default is flagged; the service-time targets are placeholders until approved.
export const ACCESS_METHOD = 'gamya-travel-time-v1';
export const DEFAULT_SPEED_KMH = 20;
export const SNAP_LIMIT_M = 2000;
export const MAX_NODES = 300000;
export const MAX_EDGES = 500000;
export const SEARCH_LIMIT_SEC = 2 * 3600;
export const TARGET_MINUTES = 30;

export class AccessError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AccessError';
  }
}

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const validLonLat = (lon, lat) => finite(lon) && finite(lat) && lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90;

export function haversineM(lon1, lat1, lon2, lat2) {
  const R = 6371008.8, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Checks a network before it is stored. Returns problems (capped) and counts of default-speed edges. */
export function validateNetwork({ nodes, edges }) {
  const problems = [];
  if (!Array.isArray(nodes) || !nodes.length) return { problems: ['nodes must be a non-empty list'], defaultSpeedEdges: 0 };
  if (!Array.isArray(edges) || !edges.length) return { problems: ['edges must be a non-empty list'], defaultSpeedEdges: 0 };
  if (nodes.length > MAX_NODES) problems.push(`more than ${MAX_NODES} nodes`);
  if (edges.length > MAX_EDGES) problems.push(`more than ${MAX_EDGES} edges`);
  const ids = new Set();
  for (const n of nodes) {
    if (!n || n.id == null) { problems.push('a node has no id'); break; }
    if (ids.has(String(n.id))) { problems.push(`duplicate node id ${n.id}`); break; }
    ids.add(String(n.id));
    if (!validLonLat(n.lon, n.lat)) { problems.push(`node ${n.id} has no valid lon/lat`); break; }
  }
  let defaultSpeedEdges = 0;
  for (const e of edges) {
    if (!ids.has(String(e.from)) || !ids.has(String(e.to))) { problems.push(`edge ${e.id ?? '?'} refers to an unknown node`); break; }
    if (!finite(e.length_m) || e.length_m <= 0) { problems.push(`edge ${e.id ?? '?'} needs a positive length_m`); break; }
    if (e.speed_kmh == null) defaultSpeedEdges += 1;
    else if (!finite(e.speed_kmh) || e.speed_kmh <= 0 || e.speed_kmh > 200) { problems.push(`edge ${e.id ?? '?'} has an implausible speed_kmh`); break; }
  }
  return { problems: problems.slice(0, 50), defaultSpeedEdges };
}

/** Stores a network as a new version and keeps the previous one for rollback. */
export function setNetwork(data, { nodes, edges, source, licence, asOf }, actor) {
  if (!source || !String(source).trim()) throw new AccessError('a source is required');
  if (!licence || !String(licence).trim()) throw new AccessError('a licence is required; confirm it before first use');
  const { problems, defaultSpeedEdges } = validateNetwork({ nodes, edges });
  if (problems.length) throw new AccessError(problems.join('; '));
  const prev = data.roadNetwork ?? null;
  data.roadNetwork = {
    version: (prev?.version ?? 0) + 1,
    source: String(source).trim().slice(0, 200), licence: String(licence).trim().slice(0, 200), asOf: asOf ?? null,
    setBy: actor, nodeCount: nodes.length, edgeCount: edges.length, defaultSpeedEdges,
    nodes: nodes.map((n) => ({ id: String(n.id), lon: n.lon, lat: n.lat })),
    edges: edges.map((e) => ({ id: e.id ?? null, from: String(e.from), to: String(e.to), length_m: e.length_m, speed_kmh: e.speed_kmh ?? null, oneway: !!e.oneway })),
  };
  return { version: data.roadNetwork.version, previous: prev };
}

/** Adjacency with travel time in seconds per directed edge. Two-way unless the edge is marked oneway. */
export function buildGraph(net) {
  const adj = new Map();
  const add = (a, b, sec) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push({ to: b, sec });
  };
  for (const e of net.edges) {
    const speed = (e.speed_kmh ?? DEFAULT_SPEED_KMH) / 3.6; // metres per second
    const sec = e.length_m / speed;
    add(e.from, e.to, sec);
    if (!e.oneway) add(e.to, e.from, sec);
  }
  return adj;
}

/** Nearest network node to a point, or null if none is within the snap limit. */
export function nearestNode(net, lon, lat) {
  let best = null, bestD = Infinity;
  for (const n of net.nodes) {
    const d = haversineM(lon, lat, n.lon, n.lat);
    if (d < bestD) { bestD = d; best = n; }
  }
  if (!best || bestD > SNAP_LIMIT_M) return null;
  return { id: best.id, distanceM: Math.round(bestD) };
}

class MinHeap {
  constructor() { this.a = []; }
  push(item) { this.a.push(item); let i = this.a.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (this.a[p][0] <= this.a[i][0]) break; [this.a[p], this.a[i]] = [this.a[i], this.a[p]]; i = p; } }
  pop() {
    const top = this.a[0], last = this.a.pop();
    if (this.a.length) { this.a[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < this.a.length && this.a[l][0] < this.a[m][0]) m = l; if (r < this.a.length && this.a[r][0] < this.a[m][0]) m = r; if (m === i) break; [this.a[m], this.a[i]] = [this.a[i], this.a[m]]; i = m; } }
    return top;
  }
  get size() { return this.a.length; }
}

/** Shortest travel times in seconds from one node, up to a limit. */
export function travelTimes(graph, source, limitSec = SEARCH_LIMIT_SEC) {
  const dist = new Map([[source, 0]]);
  const heap = new MinHeap();
  heap.push([0, source]);
  while (heap.size) {
    const [d, u] = heap.pop();
    if (d > (dist.get(u) ?? Infinity) || d > limitSec) continue;
    for (const { to, sec } of graph.get(u) ?? []) {
      const nd = d + sec;
      if (nd < (dist.get(to) ?? Infinity) && nd <= limitSec) { dist.set(to, nd); heap.push([nd, to]); }
    }
  }
  return dist;
}

/**
 * Travel-time access from a unit's origin to each facility type. Facilities are rows with lon and lat columns.
 * Status is insufficient_data when the network, the origin or the coordinates are missing. Never a score.
 */
export function unitAccess({ net, origin, facilities, typeColumn = 'facility_type', lonColumn = 'lon', latColumn = 'lat' }) {
  const base = { method: ACCESS_METHOD, targetMinutes: TARGET_MINUTES, targetApproved: false, network: net ? { version: net.version, source: net.source, licence: net.licence, asOf: net.asOf, defaultSpeedEdges: net.defaultSpeedEdges } : null };
  if (!net) return { ...base, status: 'insufficient_data', missing: ['road network'] };
  if (!origin || !validLonLat(origin.lon, origin.lat)) return { ...base, status: 'insufficient_data', missing: ['unit location'] };
  const snap = nearestNode(net, origin.lon, origin.lat);
  if (!snap) return { ...base, status: 'insufficient_data', missing: [`origin is more than ${SNAP_LIMIT_M} m from the network`] };
  const graph = buildGraph(net);
  const times = travelTimes(graph, snap.id);
  const byType = {};
  let unlocated = 0;
  for (const f of facilities) {
    const type = f[typeColumn] ?? 'unknown';
    const lon = Number(f[lonColumn]), lat = Number(f[latColumn]);
    if (!validLonLat(lon, lat)) { unlocated += 1; continue; }
    const fs = nearestNode(net, lon, lat);
    const sec = fs ? times.get(fs.id) : undefined;
    byType[type] ??= { facilities: 0, reachable: 0, withinTarget: 0, minutesToNearest: null };
    const t = byType[type];
    t.facilities += 1;
    if (sec == null) continue;
    t.reachable += 1;
    const minutes = sec / 60;
    if (minutes <= TARGET_MINUTES) t.withinTarget += 1;
    t.minutesToNearest = t.minutesToNearest == null ? minutes : Math.min(t.minutesToNearest, minutes);
  }
  for (const t of Object.values(byType)) if (t.minutesToNearest != null) t.minutesToNearest = Math.round(t.minutesToNearest * 10) / 10;
  const status = unlocated || !Object.keys(byType).length ? 'partial' : 'available';
  return { ...base, status, originSnapM: snap.distanceM, byType, facilitiesWithoutCoordinates: unlocated };
}
