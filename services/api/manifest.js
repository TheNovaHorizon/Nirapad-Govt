// Processing manifests (Architecture v3.0 §9).
// Every processing job records an immutable manifest of the inputs and code that produced its outputs
// so any published indicator can be reproduced or explained later.
//
// Fields:
//   datasetVersionHash, datasetVersion  — which governed dataset version was consumed
//   weightsVersion                      — active SUCHAKANK weights at the time of the run
//   method                              — subsystem method identifier (e.g. varsha-v1)
//   parameters                          — free-form parameters the run used (thresholds, windows, …)
//   schemaVersions                      — map of datasetId → schema version used for validation
//   codeCommit                          — git commit of the running tree when known; null otherwise
//   platformVersion                     — package.json version of this build
//   startedAt / finishedAt              — wall-clock bounds of the job (also on the job record)

import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

let cachedCommit = undefined;
let cachedPlatformVersion = undefined;

/** Best-effort git commit of the running tree. Cached for the process lifetime. Returns null when git is unavailable. */
export function codeCommit() {
  if (cachedCommit !== undefined) return cachedCommit;
  try {
    const out = execSync('git rev-parse --short HEAD', { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
    cachedCommit = String(out).trim() || null;
  } catch {
    cachedCommit = null;
  }
  return cachedCommit;
}

/** package.json version of this build. */
export function platformVersion() {
  if (cachedPlatformVersion !== undefined) return cachedPlatformVersion;
  try {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    cachedPlatformVersion = pkg.version ?? null;
  } catch {
    cachedPlatformVersion = null;
  }
  return cachedPlatformVersion;
}

/**
 * Build a processing manifest for a job.
 * @param {object} data store data
 * @param {object|null} version dataset version record (or null for forced/scheduled runs)
 * @param {object} [opts]
 * @param {string} [opts.method] subsystem method identifier
 * @param {object} [opts.parameters] run parameters
 * @param {object} [opts.schemaVersions] map of datasetId → schema version
 */
export function buildManifest(data, version, opts = {}) {
  const schemaVersions = { ...(opts.schemaVersions ?? {}) };
  if (version?.schemaVersion != null && version.datasetId) {
    schemaVersions[version.datasetId] ??= version.schemaVersion;
  }
  return {
    datasetVersionHash: version?.contentHash ?? null,
    datasetVersion: version?.number ?? null,
    weightsVersion: data.weights?.active?.version ?? null,
    method: opts.method ?? null,
    parameters: opts.parameters && typeof opts.parameters === 'object' ? { ...opts.parameters } : {},
    schemaVersions,
    codeCommit: codeCommit(),
    platformVersion: platformVersion(),
  };
}

/** For tests: clear cached values so a subsequent call re-reads. */
export function _resetCache() {
  cachedCommit = undefined;
  cachedPlatformVersion = undefined;
}
