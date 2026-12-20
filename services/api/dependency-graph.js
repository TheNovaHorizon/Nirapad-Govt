// Dependency graph cycle detection (architecture 9, "dependency graph versioning and cycle detection").
//
// Nodes are datasets ("dataset:<id>") and subsystems ("subsystem:<name>"). A dependency runs from a dataset to the
// subsystem that consumes it. A subsystem that publishes a dataset of its own (declared in its contract as
// `publishesDatasets`) adds an edge from the subsystem to that dataset. Publication re-triggers every consumer, so a
// cycle would make a publication re-trigger itself. A cycle is therefore refused before the dependency is stored.
//
// Pure: no I/O, no store access. Graphs here are small, so a depth-first search is enough.

export class DependencyCycleError extends Error {}

/** Returns the first cycle as a list of node names (first node repeated at the end), or null when the graph is acyclic. */
export function findCycle(edges) {
  const adjacency = new Map();
  for (const { from, to } of edges) {
    if (!adjacency.has(from)) adjacency.set(from, []);
    if (!adjacency.has(to)) adjacency.set(to, []);
    adjacency.get(from).push(to);
  }
  const state = new Map(); // 'open' while on the current path, 'done' once fully explored
  const path = [];
  const visit = (node) => {
    state.set(node, 'open');
    path.push(node);
    for (const next of adjacency.get(node)) {
      if (state.get(next) === 'open') return [...path.slice(path.indexOf(next)), next];
      if (!state.has(next)) {
        const found = visit(next);
        if (found) return found;
      }
    }
    path.pop();
    state.set(node, 'done');
    return null;
  };
  for (const node of adjacency.keys()) {
    if (!state.has(node)) {
      const found = visit(node);
      if (found) return found;
    }
  }
  return null;
}

/** Builds the edge list from stored dependencies and from each subsystem's declared published datasets. */
export function graphEdges(dependencies, producers = {}) {
  const edges = dependencies.map((d) => ({ from: `dataset:${d.datasetId}`, to: `subsystem:${d.subsystem}` }));
  for (const [subsystem, datasets] of Object.entries(producers)) {
    for (const datasetId of datasets) edges.push({ from: `subsystem:${subsystem}`, to: `dataset:${datasetId}` });
  }
  return edges;
}

/** Throws DependencyCycleError, naming the cycle, when the edges contain one. */
export function assertAcyclic(edges) {
  const cycle = findCycle(edges);
  if (cycle) throw new DependencyCycleError(`dependency cycle: ${cycle.join(' -> ')}`);
}
