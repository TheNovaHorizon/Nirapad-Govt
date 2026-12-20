// Machine-readable subsystem contracts (architecture section 8, "Common subsystem contract").
// Every subsystem states its identifier, owner, purpose, inputs, output location, geographic applicability, freshness,
// trigger, quality gates, method version, failure behaviour and validation status. The method versions are read from
// the modules themselves, so a contract cannot name a version the code does not use.
//
// Validation is declared, never assumed. `validated` stays false everywhere until a replay against recorded events has
// run and its result is stored; a test enforces that no contract claims validation the repository does not hold.
import { VARSHA_METHOD } from './varsha.js';
import { BHUSKHALAN_METHOD } from './bhuskhalan.js';
import { BHUMI_METHOD } from './bhumi.js';
import { SHAHR_METHOD } from './shahr.js';
import { GAMYA_METHOD } from './gamya.js';
import { ACCESS_METHOD } from './accessibility.js';
import { SUCHNA_METHOD } from './gramsuchna.js';
import { JALVAYU_METHOD } from './jalvayu.js';
import { SANKHNAD_METHOD } from './sankhnad.js';


export const CONTRACT_SCHEMA_VERSION = 1;

/** Default fields every contract must expose (Architecture §8). Applied at read time so modules stay lean. */
function enrichContract(c) {
  return {
    ...c,
    temporalAssumptions: c.temporalAssumptions ?? c.freshness ?? 'See freshness field.',
    permissions: c.permissions ?? {
      read: 'read:public',
      recompute: 'system:scheduler',
      configure: 'change:approve',
    },
    retryBehaviour: c.retryBehaviour ?? 'Idempotent recompute via dependency engine; outbox retries on publish failure.',
    provenance: c.provenance ?? 'Output indicators carry dataset version, method version and processing timestamp via job manifest.',
    publishesDatasets: c.publishesDatasets ?? [],
    contractSchemaVersion: CONTRACT_SCHEMA_VERSION,
  };
}


// Statuses: computing = runs in the recalculation engine; service = platform service, not a model;
// edge_not_deployed = code exists and is tested, but no deployment has run; field_app = browser application.
export const CONTRACT_STATUSES = ['computing', 'service', 'edge_not_deployed', 'field_app'];

const CONTRACTS = [
  {
    id: 'VARSHA-DRISHTI',
    status: 'computing',
    owner: 'Hazard analytics',
    purpose: 'Flood hazard score per unit from 24-hour rainfall and river stage against the unit\'s own levels.',
    methodVersions: [VARSHA_METHOD],
    inputs: [
      { ref: 'readings', fields: ['rainfall_mm', 'stage_m', 'observed_at'], note: 'Gauge and rainfall readings per unit.' },
      { ref: 'units', fields: ['watch_m', 'emergency_m'], note: 'Unit-level stage levels.' },
    ],
    output: 'indicators[unit].VARSHA_DRISHTI',
    geography: 'unit',
    freshness: 'Latest reading must be within 3 hours; older results are returned as stale.',
    triggers: ['scheduled poll: POST /api/recalc/hazard'],
    qualityGates: ['Stale inputs are never fed to SUCHAKANK.', 'Partial inputs are labelled partial.'],
    failureBehaviour: 'Insufficient or stale input returns a named state with a reason; no value is filled in.',
    feedsSuchakank: 'hazard_exposure (inverted)',
    validation: { thresholdsApproved: false, validated: false, method: 'Replay against recorded flood warnings (not in repository).' },
  },
  {
    id: 'BHUSKHALAN-NIGRANI',
    status: 'computing',
    owner: 'Hazard analytics',
    purpose: 'Landslide susceptibility class per unit from slope, lithology and 72-hour rainfall.',
    methodVersions: [BHUSKHALAN_METHOD],
    inputs: [
      { ref: 'datasets.terrain', fields: ['slope_deg', 'lithology_class'], note: 'Terrain dataset, one row per unit.' },
      { ref: 'readings', fields: ['rainfall_mm', 'observed_at'], note: 'Rainfall for the 72-hour accumulation.' },
    ],
    output: 'indicators[unit].BHUSKHALAN_NIGRANI',
    geography: 'unit',
    freshness: 'Rainfall must be fresh; a stale feed gives a partial result.',
    triggers: ['dataset publish: terrain', 'scheduled: POST /api/recalc/landslide'],
    qualityGates: ['Output says it is not a forecast.'],
    failureBehaviour: 'Missing terrain or stale rainfall returns a partial or insufficient state.',
    feedsSuchakank: null,
    validation: { thresholdsApproved: false, validated: false, method: 'Calibration against historical landslide inventory (data not in repository).' },
  },
  {
    id: 'GAMYA',
    status: 'computing',
    owner: 'Service access',
    purpose: 'Service gap per unit: facility capacity per 1,000 population against a target, and travel-time access on a loaded road network.',
    methodVersions: [GAMYA_METHOD, ACCESS_METHOD],
    inputs: [
      { ref: 'datasets.facilities', fields: ['facility_type', 'capacity'], note: 'Facility registry.' },
      { ref: 'datasets.population', fields: ['population'], note: 'Population denominator per unit.' },
      { ref: 'roadnetwork', fields: ['edges'], note: 'Optional road network for travel-time access.' },
    ],
    output: 'indicators[unit].GAMYA',
    geography: 'unit',
    freshness: 'Follows the facilities and population dataset versions.',
    triggers: ['dataset publish: facilities'],
    qualityGates: ['Missing denominator gives insufficient_data, never a guessed rate.', 'Targets flagged until approved.'],
    failureBehaviour: 'Missing facility types are listed; the result is partial, not complete.',
    feedsSuchakank: 'service_access',
    validation: { thresholdsApproved: false, validated: false, method: 'Targets require approval by the responsible health and education authorities.' },
  },
  {
    id: 'BHUMI-NETRA',
    status: 'computing',
    owner: 'Land and agriculture',
    purpose: 'Crop-health anomaly from Sentinel-2 NDVI and EVI against the unit\'s own history, and land-cover change between two versions.',
    methodVersions: [BHUMI_METHOD],
    inputs: [
      { ref: 'observations (sentinel-2)', fields: ['ndvi', 'evi', 'observed_at'], note: 'Per-unit, per-scene vegetation indices.' },
      { ref: 'datasets.landcover', fields: ['class'], note: 'Two versions of the land-cover dataset.' },
    ],
    output: 'indicators[unit].BHUMI_NETRA',
    geography: 'unit',
    freshness: 'NDVI older than 21 days is stale.',
    triggers: ['dataset publish: landcover', 'scheduled: POST /api/recalc/agriculture'],
    qualityGates: ['Needs 4 or more NDVI observations.', 'EVI missing makes the result partial.'],
    failureBehaviour: 'Too few observations returns insufficient_data with the count.',
    feedsSuchakank: 'agricultural_stability',
    validation: { thresholdsApproved: false, validated: false, method: 'Classification accuracy assessment (reference data not in repository).' },
  },
  {
    id: 'SHAHR-SAANS',
    status: 'computing',
    owner: 'Urban environment',
    purpose: 'Urban heat against rural reference, waterlogging from Sentinel-1 flood extent, and PM2.5 with station count as uncertainty.',
    methodVersions: [SHAHR_METHOD],
    inputs: [
      { ref: 'observations (lst_c, flood_extent_fraction)', fields: ['value', 'observed_at'], note: 'Thermal and radar-derived observations.' },
      { ref: 'datasets.air_quality', fields: ['station_id', 'pm25', 'observed_at'], note: 'Station PM2.5 readings.' },
    ],
    output: 'indicators[unit].SHAHR_SAANS',
    geography: 'unit (urban units; rural units are the heat reference)',
    freshness: 'Inputs older than 21 days are excluded and named.',
    triggers: ['dataset publish: air_quality', 'scheduled: POST /api/recalc/urban'],
    qualityGates: ['Each input excluded when stale, with the reason shown.'],
    failureBehaviour: 'A missing input is excluded and named; it is never filled from a neighbour.',
    feedsSuchakank: 'environmental_quality (air), urban_environment (heat, waterlogging)',
    validation: { thresholdsApproved: false, validated: false, method: 'Comparison with station records and Sentinel-1 extents (data not in repository).' },
  },
  {
    id: 'JALVAYU-ANUMAN',
    status: 'computing',
    owner: 'Climate',
    purpose: 'Projected change in hazard days for a scenario and period from downscaled climate projections, as min, median and max.',
    methodVersions: [JALVAYU_METHOD],
    inputs: [
      { ref: 'datasets.cmip6_downscaled', fields: ['scenario', 'period', 'hazard_days'], note: 'Downscaled ensemble members.' },
    ],
    output: 'indicators[unit].JALVAYU_ANUMAN',
    geography: 'unit',
    freshness: 'Follows the cmip6_downscaled dataset version.',
    triggers: ['dataset publish: cmip6_downscaled'],
    qualityGates: ['Shows the ensemble spread, never a single projection.'],
    failureBehaviour: 'Missing scenario or period returns insufficient_data.',
    feedsSuchakank: 'climate_vulnerability (inverted)',
    validation: { thresholdsApproved: false, validated: false, method: 'Ensemble skill assessment (not performed; the batch job has never run on real model output).' },
  },
  {
    id: 'GRAM-SUCHNA',
    status: 'computing',
    owner: 'Village intelligence',
    purpose: 'Village profiles from verified indicators, and aggregates to the parent unit with small-cell suppression.',
    methodVersions: [SUCHNA_METHOD],
    inputs: [
      { ref: 'datasets.village_profiles', fields: ['literacy_pct', 'safe_water_pct', 'electrified_pct', 'verified'], note: 'Aggregate village indicators only.' },
    ],
    output: 'indicators[unit].GRAM_SUCHNA; GET /api/villages/:id',
    geography: 'village, aggregated to unit',
    freshness: 'Compared with the dataset freshness SLA.',
    triggers: ['dataset publish: village_profiles'],
    qualityGates: ['Aggregates below five villages are suppressed.', 'Completeness and verification shown beside each value.'],
    failureBehaviour: 'Suppressed aggregates are reported as suppressed, not as zero.',
    feedsSuchakank: null,
    validation: { thresholdsApproved: false, validated: false, method: 'Not applicable: descriptive profiles, no model output.' },
  },
  {
    id: 'SUCHAKANK',
    status: 'computing',
    owner: 'Composite index',
    purpose: 'Six-component resilience and development index per unit, published only when four of six components meet coverage.',
    methodVersions: ['weights version from the approved weights file (no separate method constant)'],
    inputs: [
      { ref: 'data.weights.active', fields: ['components', 'version'], note: 'Approved, versioned weights only.' },
      { ref: 'indicators[unit]', fields: ['GAMYA', 'VARSHA_DRISHTI', 'BHUMI_NETRA', 'SHAHR_SAANS', 'JALVAYU_ANUMAN'], note: 'Component feeds.' },
    ],
    output: 'indicators[unit].SUCHAKANK',
    geography: 'unit',
    freshness: 'Recomputed whenever a feeding component changes.',
    triggers: ['after each component recomputation'],
    qualityGates: ['Four-of-six coverage rule.', 'All components, weights, missing components and versions shown.', 'No default league-table ranking.'],
    failureBehaviour: 'Below coverage the score is withheld and the missing components are named.',
    feedsSuchakank: null,
    validation: { thresholdsApproved: false, validated: false, method: 'Sensitivity analysis of weights (not performed).' },
  },
  {
    id: 'SANKHNAD',
    status: 'service',
    owner: 'Alert workflow',
    purpose: 'Human-reviewed alert lifecycle: templates, confirmation, shadow dispatch, acknowledgement and escalation.',
    methodVersions: [SANKHNAD_METHOD],
    inputs: [{ ref: 'alert state (SAVDHAN transitions)', fields: ['level', 'unitId'], note: 'Transitions raised by the hazard state machine.' }],
    output: '/api/dispatch/*',
    geography: 'unit',
    freshness: 'Event-driven.',
    triggers: ['alert transition'],
    qualityGates: ['WARNING needs one named confirmer; EMERGENCY needs two different people.', 'External dispatch refused in this release.'],
    failureBehaviour: 'Every dispatch is simulated and receipted; nothing reaches a public channel.',
    feedsSuchakank: null,
    validation: { thresholdsApproved: false, validated: false, method: 'Shadow lead time and false-alarm ratio per event (replay data required).' },
  },
  {
    id: 'SAVDHAN',
    status: 'edge_not_deployed',
    owner: 'Hazard state machine',
    purpose: 'Per-reach hazard state with hysteresis, evaluated on a schedule at the edge.',
    methodVersions: ['savdhan edge build (see apps/savdhan)'],
    inputs: [{ ref: 'validated observations', fields: ['stage_m', 'observed_at'], note: 'Only validated observations.' }],
    output: 'Durable Object reach state',
    geography: 'reach',
    freshness: 'Scheduled evaluation.',
    triggers: ['cron (not deployed)'],
    qualityGates: ['Contract-tested against the core state machine on synthetic events.'],
    failureBehaviour: 'Stale feeds are detected and shown rather than assumed normal.',
    feedsSuchakank: null,
    validation: { thresholdsApproved: false, validated: false, method: 'Replay against recorded events (not performed).' },
  },
  {
    id: 'UDBHAV',
    status: 'service',
    owner: 'Data management',
    purpose: 'Universal ingestion: registry, schema detection, row validation with reason codes, versioning, publish and rollback.',
    methodVersions: ['udbhav (see services/api/udbhav.js)'],
    inputs: [{ ref: 'uploads', fields: ['csv'], note: 'Scanned and validated before parsing.' }],
    output: '/api/datasets/*',
    geography: 'unit',
    freshness: 'Event-driven.',
    triggers: ['upload', 'dataset.publish change request'],
    qualityGates: ['Failed rows quarantined with reasons.', 'Only pending versions can be published.'],
    failureBehaviour: 'Rejected and withdrawn paths are kept in history.',
    feedsSuchakank: null,
    validation: { thresholdsApproved: false, validated: false, method: 'Not applicable.' },
  },
  {
    id: 'PRATIVEDAN',
    status: 'service',
    owner: 'Reporting',
    purpose: 'PDF and Excel reports with provenance, caveats and classification, generated from published outputs.',
    methodVersions: ['reports (see services/api/reports.js, services/api/xlsx.js)'],
    inputs: [{ ref: 'published outputs', fields: ['version', 'provenance'], note: 'Only published data.' }],
    output: '/api/reports/*',
    geography: 'unit or district',
    freshness: 'Stamped with the report date.',
    triggers: ['request'],
    qualityGates: ['Every export carries source versions, period and caveats.'],
    failureBehaviour: 'Sensitive exports require permission and are audited.',
    feedsSuchakank: null,
    validation: { thresholdsApproved: false, validated: false, method: 'Not applicable.' },
  },
  {
    id: 'LEKHA-KOSH',
    status: 'service',
    owner: 'Audit',
    purpose: 'Hash-chained audit ledger with verification; no ordinary administrator can edit or delete entries.',
    methodVersions: ['audit hash chain (see services/api/store.js)'],
    inputs: [{ ref: 'every governed write', fields: ['actor', 'action'], note: 'Written by the store.' }],
    output: '/api/audit*',
    geography: 'platform',
    freshness: 'Written on every save.',
    triggers: ['every governed write'],
    qualityGates: ['Append-only at the database trigger level.'],
    failureBehaviour: 'Verification reports the first broken link.',
    feedsSuchakank: null,
    validation: { thresholdsApproved: false, validated: false, method: 'Not applicable.' },
  },
  {
    id: 'PEHCHAAN-KAVACH',
    status: 'service',
    owner: 'Identity',
    purpose: 'Local accounts with roles and geographic scope, TOTP for privileged roles, and the Cloudflare Access gate.',
    methodVersions: ['auth, mfa, cloudflare-access (see services/api/)'],
    inputs: [{ ref: 'accounts', fields: ['role', 'geoScope'], note: 'Scope is checked on every read and write.' }],
    output: '/api/auth/*',
    geography: 'scope',
    freshness: 'Sessions expire.',
    triggers: ['sign-in'],
    qualityGates: ['Privileged roles require a one-time code.'],
    failureBehaviour: 'Failed authorisation returns 403 with a stable code.',
    feedsSuchakank: null,
    validation: { thresholdsApproved: false, validated: false, method: 'Independent security review (not performed).' },
  },
  {
    id: 'GRAM-MITRA',
    status: 'field_app',
    owner: 'Field collection',
    purpose: 'Offline-capable field collection with evidence, server-side scope checks and explicit conflict handling.',
    methodVersions: ['field app and field-sync (see web/field, services/api/field-sync.js)'],
    inputs: [{ ref: 'field submissions', fields: ['unitId', 'baseVersion', 'values'], note: 'Scope and form version checked on sync.' }],
    output: '/api/field/*',
    geography: 'unit (assigned)',
    freshness: 'Offline until synced.',
    triggers: ['device sync'],
    qualityGates: ['No silent overwrite; stale corrections become conflicts.'],
    failureBehaviour: 'Conflicts are shown to the user and to the data steward.',
    feedsSuchakank: null,
    validation: { thresholdsApproved: false, validated: false, method: 'Device test and 72-hour offline test (not performed).' },
  },
];

const BY_ID = new Map(CONTRACTS.map((c) => [c.id, c]));

/** Every contract, with its schema version. Safe to publish: contains no data values. */
export function listContracts() {
  return CONTRACTS.map((c) => enrichContract({ ...c, schemaVersion: CONTRACT_SCHEMA_VERSION }));
}

export function contractFor(id) {
  const c = BY_ID.get(id);
  return c ? enrichContract({ ...c, schemaVersion: CONTRACT_SCHEMA_VERSION }) : null;
}

/** Subsystem name to the datasets it publishes, for every subsystem that declares any. Input to the cycle check. */
export function subsystemProducers() {
  const out = {};
  for (const c of CONTRACTS) {
    if (c.publishesDatasets?.length) out[c.id] = [...c.publishesDatasets];
  }
  return out;
}
