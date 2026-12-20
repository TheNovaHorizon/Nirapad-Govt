// Dependency graph cycle detection (architecture 9): pure cycle finding, and refusal of a cycle before it is stored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findCycle, graphEdges, assertAcyclic, DependencyCycleError } from '../services/api/dependency-graph.js';
import * as udbhav from '../services/api/udbhav.js';
import { subsystemProducers, contractFor } from '../services/api/subsystem-contracts.js';

const e = (from, to) => ({ from, to });

test('an acyclic graph has no cycle', () => {
  assert.equal(findCycle([]), null);
  assert.equal(findCycle([e('a', 'b'), e('b', 'c'), e('a', 'c')]), null, 'a diamond is not a cycle');
  assert.doesNotThrow(() => assertAcyclic([e('a', 'b'), e('b', 'c')]));
});

test('a self-loop is a cycle', () => {
  assert.deepEqual(findCycle([e('a', 'a')]), ['a', 'a']);
});

test('a longer cycle is found and named in order, with the first node repeated at the end', () => {
  const cycle = findCycle([e('a', 'b'), e('b', 'c'), e('c', 'a'), e('x', 'a')]);
  assert.ok(cycle, 'cycle found');
  assert.equal(cycle[0], cycle.at(-1), 'the path closes on its first node');
  assert.deepEqual(new Set(cycle.slice(0, -1)), new Set(['a', 'b', 'c']));
});

test('a cycle that is reachable only from a later node is still found', () => {
  assert.ok(findCycle([e('a', 'b'), e('c', 'd'), e('d', 'c')]));
});

test('assertAcyclic throws a DependencyCycleError that names the cycle', () => {
  assert.throws(() => assertAcyclic([e('p', 'q'), e('q', 'p')]), (err) => {
    assert.ok(err instanceof DependencyCycleError);
    assert.match(err.message, /p -> q -> p/);
    return true;
  });
});

test('graphEdges adds one edge per dependency and one per published dataset', () => {
  const edges = graphEdges([{ datasetId: 'D1', subsystem: 'GAMYA' }], { GAMYA: ['D2'] });
  assert.deepEqual(edges, [e('dataset:D1', 'subsystem:GAMYA'), e('subsystem:GAMYA', 'dataset:D2')]);
});

test('no subsystem currently declares a published dataset, so the production graph is empty of producer edges', () => {
  assert.deepEqual(subsystemProducers(), {});
  for (const id of ['GAMYA', 'VARSHA-DRISHTI', 'SUCHAKANK']) assert.deepEqual(contractFor(id).publishesDatasets, []);
});

function workingData() {
  return {
    datasets: { D1: { id: 'D1' }, D2: { id: 'D2' } },
    dependencies: [],
  };
}

test('a dependency that would close a cycle through published datasets is refused and not stored', () => {
  const data = workingData();
  udbhav.addDependency(data, 'D1', 'GAMYA');
  // GAMYA publishes D2, and VARSHA-DRISHTI publishes D1: adding D2 -> VARSHA-DRISHTI closes the loop.
  const producers = { GAMYA: ['D2'], 'VARSHA-DRISHTI': ['D1'] };
  assert.throws(() => udbhav.addDependency(data, 'D2', 'VARSHA-DRISHTI', 'input', producers), (err) => {
    assert.ok(err instanceof udbhav.UdbhavError, 'reported as a governed refusal, not a crash');
    assert.match(err.message, /dependency cycle/);
    return true;
  });
  assert.deepEqual(data.dependencies.map((d) => `${d.datasetId}->${d.subsystem}`), ['D1->GAMYA'], 'nothing was stored');
});

test('a dependency that does not close a cycle is accepted with the same producers', () => {
  const data = workingData();
  const producers = { GAMYA: ['D2'] };
  udbhav.addDependency(data, 'D1', 'GAMYA', 'input', producers);
  const dep = udbhav.addDependency(data, 'D1', 'VARSHA-DRISHTI', 'input', producers);
  assert.equal(dep.subsystem, 'VARSHA-DRISHTI');
  assert.equal(data.dependencies.length, 2);
});

test('without producers the check still refuses a repeated dependency through the existing rule', () => {
  const data = workingData();
  udbhav.addDependency(data, 'D1', 'GAMYA');
  assert.throws(() => udbhav.addDependency(data, 'D1', 'GAMYA'), udbhav.UdbhavError);
});
