// Wake-budget ESTIMATE (architecture section 11.3). This models the write pattern and prints an
// estimate. It does NOT measure Neon. The Phase 0 exit criterion needs a measurement against the
// live Neon quota, recorded in docs/operations/wake-budget.md.
// Run: node tests/wake-budget/simulate.js [reaches] [batchMinutes] [transitionsPerDay]
const reaches = Number(process.argv[2] ?? 2);
const batchMin = Number(process.argv[3] ?? 15);
const transitionsPerDay = Number(process.argv[4] ?? 6);
const assumedMsPerWrite = Number(process.env.ASSUMED_MS_PER_WRITE ?? 8); // placeholder, to be measured
const assumedMsPerFlush = Number(process.env.ASSUMED_MS_PER_FLUSH ?? 120); // placeholder, to be measured
const days = 30;

const flushesPerDay = (24 * 60) / batchMin;
const readingRowsPerFlush = reaches * (batchMin / 15); // one reading per reach per 15 minutes
const transitionWrites = transitionsPerDay * days;
const flushWrites = flushesPerDay * days;
const configReadsPerDay = 24 * 2; // one configuration read per hour per process
const totalMs =
  flushWrites * assumedMsPerFlush +
  transitionWrites * assumedMsPerWrite +
  configReadsPerDay * days * assumedMsPerWrite;

console.log(JSON.stringify({
  kind: 'ESTIMATE, not a measurement',
  reaches,
  batchMinutes: batchMin,
  transitionsPerDay,
  flushesPerMonth: flushWrites,
  readingRowsPerFlush: Math.round(readingRowsPerFlush * 10) / 10,
  assumedActiveComputeMinutesPerMonth: Math.round((totalMs / 60000) * 10) / 10,
  assumptionsSource: 'placeholders via ASSUMED_MS_PER_WRITE and ASSUMED_MS_PER_FLUSH; replace with measured values',
  fallbackOrder: ['lengthen batch to 30 min', 'reduce monitored reaches', 'move database to a larger allowance'],
}, null, 2));
