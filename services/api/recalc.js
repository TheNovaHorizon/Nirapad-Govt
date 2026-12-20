import { createHash } from 'node:crypto';
import { contractFor } from './subsystem-contracts.js';
// Dependency-driven recalculation (architecture 9, FR-EVT). Runs when a dataset version is published or rolled back.
// Each consumer named by the dependency graph runs once per (dataset, version, subsystem). Completed jobs are not repeated.
// A subsystem with no handler is recorded as not_implemented, never reported as complete.
import * as udbhav from './udbhav.js';
import { computeGap, computeIndexFor } from './gamya.js';
import { computeHazard, VARSHA_METHOD } from './varsha.js';
import { computeSusceptibility, BHUSKHALAN_METHOD } from './bhuskhalan.js';
import { computeAgriculture, BHUMI_METHOD } from './bhumi.js';
import { computeUrban, SHAHR_METHOD } from './shahr.js';
import { villageProfile, SUCHNA_METHOD } from './gramsuchna.js';
import { climateFor, JALVAYU_METHOD } from './jalvayu.js';
import { buildManifest } from './manifest.js';

const HANDLERS = {
  'GRAM-SUCHNA'(data, units, at) {
    for (const u of units) {
      data.indicators[u] ??= {};
      data.indicators[u].GRAM_SUCHNA = villageProfile(data, u, at);
    }
    return units.length;
  },
  'JALVAYU-ANUMAN'(data, units, at) {
    for (const u of units) {
      data.indicators[u] ??= {};
      data.indicators[u].JALVAYU_ANUMAN = climateFor(data, u);
    }
    HANDLERS.SUCHAKANK(data, units, at);
    return units.length;
  },
  'SHAHR-SAANS'(data, units, at) {
    for (const u of units) {
      data.indicators[u] ??= {};
      data.indicators[u].SHAHR_SAANS = computeUrban(data, u, at);
    }
    HANDLERS.SUCHAKANK(data, units, at);
    return units.length;
  },
  'BHUMI-NETRA'(data, units, at) {
    for (const u of units) {
      data.indicators[u] ??= {};
      data.indicators[u].BHUMI_NETRA = computeAgriculture(data, u, at);
    }
    HANDLERS.SUCHAKANK(data, units, at);
    return units.length;
  },
  'BHUSKHALAN-NIGRANI'(data, units, at) {
    for (const u of units) {
      data.indicators[u] ??= {};
      data.indicators[u].BHUSKHALAN_NIGRANI = computeSusceptibility(data, u, at);
    }
    return units.length;
  },
  'VARSHA-DRISHTI'(data, units, at) {
    for (const u of units) {
      data.indicators[u] ??= {};
      data.indicators[u].VARSHA_DRISHTI = computeHazard(data, u, at);
    }
    HANDLERS.SUCHAKANK(data, units, at);
    return units.length;
  },
  GAMYA(data, units, at) {
    for (const u of units) {
      data.indicators[u] ??= {};
      data.indicators[u].GAMYA = computeGap(data, u);
    }
    HANDLERS.SUCHAKANK(data, units, at);
    return units.length;
  },
  SUCHAKANK(data, units) {
    for (const u of units) {
      const r = computeIndexFor(data, u);
      if (r.status === 'failed') throw new Error(r.error);
      data.indicators[u] ??= {};
      data.indicators[u].SUCHAKANK = r;
    }
    return units.length;
  },
};

/** Subsystems the recalculation engine can run. Every other subsystem name is recorded as not_implemented. */
export const HANDLED_SUBSYSTEMS = Object.freeze(Object.keys(HANDLERS));

const METHOD_OF = {
  'GRAM-SUCHNA': SUCHNA_METHOD,
  'JALVAYU-ANUMAN': JALVAYU_METHOD,
  'SHAHR-SAANS': SHAHR_METHOD,
  'BHUMI-NETRA': BHUMI_METHOD,
  'BHUSKHALAN-NIGRANI': BHUSKHALAN_METHOD,
  'VARSHA-DRISHTI': VARSHA_METHOD,
  GAMYA: 'gamya-v1',
  SUCHAKANK: 'suchakank-v1',
};

const manifestOf = (data, version, subsystem = null, parameters = {}) =>
  buildManifest(data, version, {
    method: subsystem ? (METHOD_OF[subsystem] ?? null) : null,
    parameters,
  });

const sha256 = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** The indicator key a subsystem writes, read from its contract's output declaration (e.g. VARSHA_DRISHTI). */
export function outputKeyFor(subsystem) {
  return contractFor(subsystem)?.output.match(/indicators\[unit\]\.(\w+)/)?.[1] ?? null;
}

/**
 * Completes a processing manifest (architecture 9): output hash over the indicator values written for the units,
 * method versions from the contract, run parameters, and code commit (NIRAPAD_CODE_COMMIT overrides the git commit).
 */
export function stampManifest(data, job) {
  const key = outputKeyFor(job.subsystem);
  const completed = job.status === 'completed';
  job.manifest = {
    ...job.manifest,
    codeCommit: process.env.NIRAPAD_CODE_COMMIT || job.manifest?.codeCommit || null,
    schemaVersion: data.datasets?.[job.datasetId]?.schemaVersion ?? job.manifest?.schemaVersion ?? null,
    methodVersions: contractFor(job.subsystem)?.methodVersions ?? [],
    parameters: { ...(job.manifest?.parameters ?? {}), units: job.units.length, forced: !!job.forced, unitsHash: sha256(job.units) },
    outputKey: key,
    outputHash: completed && key ? sha256(job.units.map((u) => data.indicators[u]?.[key] ?? null)) : null,
  };
}

function runJob(data, { datasetId, version, subsystem, units, forced, at, manifest }) {
  const key = `${datasetId}#${version}#${subsystem}` + (forced ? `#forced-${at}` : '');
  if (!forced) {
    const prior = data.jobs.find((j) => j.key === key);
    if (prior && prior.status === 'completed') return { ...prior, skipped: true };
  }
  const job = {
    id: `job-${data.jobs.length + 1}`,
    key,
    subsystem,
    datasetId,
    version,
    forced: !!forced,
    status: 'running',
    units: [...units],
    unitsProcessed: 0,
    startedAt: at,
    finishedAt: null,
    manifest,
    error: null,
  };
  data.jobs.push(job);
  const handler = HANDLERS[subsystem];
  try {
    if (!handler) {
      job.status = 'not_implemented';
    } else {
      job.unitsProcessed = handler(data, units, at);
      job.status = 'completed';
    }
  } catch (err) {
    job.status = 'failed';
    job.error = String(err.message).slice(0, 300);
  }
  job.finishedAt = new Date().toISOString();
  stampManifest(data, job);
  return job;
}

/** Runs every consumer of a published version. Returns the job records. */
export function runForPublished(data, event, at = new Date().toISOString()) {
  const version = data.datasetVersions.find((v) => v.datasetId === event.datasetId && v.number === event.version);
  if (!version) return [];
  const units = udbhav.affectedUnits(data, version.id);
  return event.consumers.map((c) =>
    runJob(data, { datasetId: event.datasetId, version: event.version, subsystem: c.subsystem, units, forced: false, at, manifest: manifestOf(data, version, c.subsystem) }),
  );
}

/** After a rollback or revert: recompute every consumer for every unit any version of the dataset touches. */
export function recomputeForActive(data, datasetId, at = new Date().toISOString()) {
  const active = udbhav.activeVersion(data, datasetId);
  const consumers = udbhav.consumersOf(data, datasetId);
  if (!consumers.length) return [];
  const units = new Set();
  for (const v of data.datasetVersions.filter((x) => x.datasetId === datasetId)) {
    for (const u of udbhav.affectedUnits(data, v.id)) units.add(u);
  }
  const version = active?.number ?? 0;
  return consumers.map((c) =>
    runJob(data, { datasetId, version, subsystem: c.subsystem, units: [...units].sort(), forced: true, at, manifest: manifestOf(data, active, c.subsystem) }),
  );
}

/** Recomputes flood hazard from the readings held now, for the given units, and records the run as a job. */
export function runVarsha(data, units, at = new Date().toISOString()) {
  const job = {
    id: `job-${data.jobs.length + 1}`,
    key: `VARSHA-DRISHTI#readings#${at}`,
    subsystem: 'VARSHA-DRISHTI',
    datasetId: null,
    version: null,
    forced: true,
    status: 'running',
    units: [...units],
    unitsProcessed: 0,
    startedAt: at,
    finishedAt: null,
    manifest: buildManifest(data, null, { method: VARSHA_METHOD }),
    error: null,
  };
  data.jobs.push(job);
  try {
    job.unitsProcessed = HANDLERS['VARSHA-DRISHTI'](data, units, at);
    job.status = 'completed';
  } catch (err) {
    job.status = 'failed';
    job.error = String(err.message).slice(0, 300);
  }
  job.finishedAt = new Date().toISOString();
  stampManifest(data, job);
  return job;
}

/** Recomputes landslide susceptibility for the given units and records the run as a job. */
export function runLandslide(data, units, at = new Date().toISOString()) {
  const job = {
    id: `job-${data.jobs.length + 1}`,
    key: `BHUSKHALAN-NIGRANI#readings#${at}`,
    subsystem: 'BHUSKHALAN-NIGRANI',
    datasetId: null,
    version: null,
    forced: true,
    status: 'running',
    units: [...units],
    unitsProcessed: 0,
    startedAt: at,
    finishedAt: null,
    manifest: buildManifest(data, null, { method: BHUSKHALAN_METHOD }),
    error: null,
  };
  data.jobs.push(job);
  try {
    job.unitsProcessed = HANDLERS['BHUSKHALAN-NIGRANI'](data, units, at);
    job.status = 'completed';
  } catch (err) {
    job.status = 'failed';
    job.error = String(err.message).slice(0, 300);
  }
  job.finishedAt = new Date().toISOString();
  stampManifest(data, job);
  return job;
}

/** Recomputes crop health and land-use change for the given units and records the run as a job. */
export function runAgriculture(data, units, at = new Date().toISOString()) {
  const job = {
    id: `job-${data.jobs.length + 1}`,
    key: `BHUMI-NETRA#observations#${at}`,
    subsystem: 'BHUMI-NETRA',
    datasetId: null,
    version: null,
    forced: true,
    status: 'running',
    units: [...units],
    unitsProcessed: 0,
    startedAt: at,
    finishedAt: null,
    manifest: buildManifest(data, null, { method: BHUMI_METHOD }),
    error: null,
  };
  data.jobs.push(job);
  try {
    job.unitsProcessed = HANDLERS['BHUMI-NETRA'](data, units, at);
    job.status = 'completed';
  } catch (err) {
    job.status = 'failed';
    job.error = String(err.message).slice(0, 300);
  }
  job.finishedAt = new Date().toISOString();
  stampManifest(data, job);
  return job;
}

/** Recomputes urban heat, waterlogging and air quality for the given units and records the run as a job. */
export function runUrban(data, units, at = new Date().toISOString()) {
  const job = {
    id: `job-${data.jobs.length + 1}`,
    key: `SHAHR-SAANS#inputs#${at}`,
    subsystem: 'SHAHR-SAANS',
    datasetId: null,
    version: null,
    forced: true,
    status: 'running',
    units: [...units],
    unitsProcessed: 0,
    startedAt: at,
    finishedAt: null,
    manifest: buildManifest(data, null, { method: SHAHR_METHOD }),
    error: null,
  };
  data.jobs.push(job);
  try {
    job.unitsProcessed = HANDLERS['SHAHR-SAANS'](data, units, at);
    job.status = 'completed';
  } catch (err) {
    job.status = 'failed';
    job.error = String(err.message).slice(0, 300);
  }
  job.finishedAt = new Date().toISOString();
  stampManifest(data, job);
  return job;
}
