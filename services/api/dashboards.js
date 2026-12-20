// Dashboards at every geographic level (defect G13). Read-only views over the geography hierarchy: the national view lists
// the root units; a geography view shows one unit with its children, the coverage beneath it (units by level, boundaries
// present or missing) and, where the unit is also an operational aggregation parent, its village roll-up.
// Pure over store.data. Dates are ISO yyyy-mm-dd and every view is evaluated on the date asked for.
import { childrenOn, unitsWithin, ancestorsOf } from './geography.js';
import { activeBoundary } from './boundaries.js';
import { aggregateFor } from './gramsuchna.js';

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const today = () => new Date().toISOString().slice(0, 10);

// Same rule as geography.js: validTo is exclusive.
const activeOn = (u, at) => u.validFrom <= at && (u.validTo == null || at < u.validTo);

function summary(data, u, at) {
  return {
    id: u.id,
    name: u.name,
    code: u.code,
    codeSystem: u.codeSystem,
    level: u.level,
    hierarchy: u.hierarchy,
    childCount: childrenOn(data, u.id, at).length,
    hasBoundary: !!activeBoundary(data, u.id, at),
  };
}

/** Coverage of a set of active units: counts by level, and how many have an active boundary. */
function coverageOf(data, units, at) {
  const byLevel = {};
  let withBoundary = 0;
  for (const u of units) {
    byLevel[u.level] = (byLevel[u.level] ?? 0) + 1;
    if (activeBoundary(data, u.id, at)) withBoundary += 1;
  }
  return { units: units.length, byLevel, withBoundary, withoutBoundary: units.length - withBoundary };
}

export function nationalView(data, at = today()) {
  if (!DATE_RE.test(at)) throw new Error('date must be yyyy-mm-dd');
  const all = Object.values(data.geography?.units ?? {});
  const roots = all.filter((u) => u.parentId == null && activeOn(u, at)).sort((a, b) => a.name.localeCompare(b.name));
  const everything = all.filter((u) => activeOn(u, at));
  return {
    view: 'national',
    at,
    units: roots.map((u) => summary(data, u, at)),
    coverage: coverageOf(data, everything, at),
  };
}

export function geographyView(data, id, at = today()) {
  if (!DATE_RE.test(at)) throw new Error('date must be yyyy-mm-dd');
  const g = data.geography?.units ?? {};
  const u = g[id];
  if (!u || !activeOn(u, at)) return null;
  const within = [...unitsWithin(data, id)].map((i) => g[i]).filter((x) => x && activeOn(x, at));
  // ancestorsOf is nearest-first; a breadcrumb runs from the root down.
  const crumbs = ancestorsOf(data, id).map((a) => ({ id: a.id, name: a.name, level: a.level })).reverse();
  return {
    view: 'geography',
    at,
    unit: summary(data, u, at),
    path: crumbs,
    children: childrenOn(data, id, at).map((c) => summary(data, c, at)),
    coverage: coverageOf(data, within, at),
    // Operational roll-up exists only for units that also parent operational village profiles (GRAM-SUCHNA).
    operational: data.units?.[id] ? aggregateFor(data, id) : null,
  };
}
