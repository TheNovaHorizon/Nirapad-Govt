// VARSHA-DRISHTI learned flood model (architecture 8). Logistic regression on rainfall and stage features predicts
// whether stage reaches the WARNING threshold within HORIZON_HOURS. It is trained on one unit's readings, validated
// on the later part of the record, and compared with two baselines: persistence (stage already at threshold) and
// climatology (the training base rate). A model is promotable only if it beats the better baseline on the Brier
// score and the held-out record has enough warning events. Promotion is a change request.
export const FLOOD_METHOD = 'varsha-logit-v1';
export const HORIZON_HOURS = 6;
export const LOOKBACK_HOURS = 6;
export const RAIN_HOURS = 24;
export const MIN_ROWS = 40;
export const MIN_POSITIVES = 10;
export const TRAIN_SHARE = 0.7;
export const FEATURES = ['stage_minus_threshold_m', 'stage_rate_m_per_h', 'rain_6h_mm', 'rain_24h_mm'];

const H = 3600000;
const sigmoid = (z) => 1 / (1 + Math.exp(-z));
const num = (v) => (v === '' || v == null ? NaN : Number(v));

/** Feature rows from one unit's readings. Each row is labelled with whether stage reaches threshold after the horizon. */
export function buildRows(readings, threshold) {
  const rows = readings
    .map((r) => ({ t: Date.parse(r.observed_at), stage: num(r.stage_m), rain: num(r.rainfall_mm) }))
    .filter((r) => Number.isFinite(r.t))
    .sort((a, b) => a.t - b.t);
  const stages = rows.filter((r) => Number.isFinite(r.stage));
  const out = [];
  for (const s of stages) {
    const back6 = stages.filter((x) => x.t <= s.t && x.t >= s.t - LOOKBACK_HOURS * H);
    if (back6.length < 2) continue;
    const first = back6[0];
    const hours = Math.max((s.t - first.t) / H, 0.5);
    const rate = (s.stage - first.stage) / hours;
    const rainSum = (hours0) => rows.filter((x) => x.t <= s.t && x.t >= s.t - hours0 * H && Number.isFinite(x.rain)).reduce((a, x) => a + x.rain, 0);
    const target = s.t + HORIZON_HOURS * H;
    const future = stages.filter((x) => Math.abs(x.t - target) <= H).sort((a, b) => Math.abs(a.t - target) - Math.abs(b.t - target))[0];
    if (!future) continue;
    out.push({
      t: s.t,
      x: [s.stage - threshold, rate, rainSum(LOOKBACK_HOURS), rainSum(RAIN_HOURS)],
      y: future.stage >= threshold ? 1 : 0,
      persistence: s.stage >= threshold ? 1 : 0,
    });
  }
  return out;
}

function standardise(rows) {
  const k = FEATURES.length;
  const mean = Array(k).fill(0), std = Array(k).fill(0);
  for (const r of rows) for (let j = 0; j < k; j++) mean[j] += r.x[j] / rows.length;
  for (const r of rows) for (let j = 0; j < k; j++) std[j] += (r.x[j] - mean[j]) ** 2 / rows.length;
  for (let j = 0; j < k; j++) std[j] = Math.sqrt(std[j]) || 1;
  return { mean, std };
}

function fit(rows, { mean, std }, { iterations = 2000, lr = 0.1, l2 = 0.001 } = {}) {
  const k = FEATURES.length;
  const w = Array(k).fill(0);
  let b = 0;
  const z = rows.map((r) => r.x.map((v, j) => (v - mean[j]) / std[j]));
  for (let it = 0; it < iterations; it++) {
    const gw = Array(k).fill(0);
    let gb = 0;
    for (let i = 0; i < rows.length; i++) {
      const p = sigmoid(b + z[i].reduce((a, v, j) => a + v * w[j], 0));
      const e = p - rows[i].y;
      for (let j = 0; j < k; j++) gw[j] += e * z[i][j] / rows.length;
      gb += e / rows.length;
    }
    for (let j = 0; j < k; j++) w[j] -= lr * (gw[j] + l2 * w[j]);
    b -= lr * gb;
  }
  return { w, b };
}

const predict = (model, std, x) => sigmoid(model.b + x.reduce((a, v, j) => a + ((v - std.mean[j]) / std.std[j]) * model.w[j], 0));

/** Trains and validates a candidate. Returns a candidate record; it is not in use until promoted. */
export function trainCandidate(readings, { threshold, at = new Date().toISOString() }) {
  if (!Number.isFinite(threshold)) return { status: 'insufficient_data', missing: ['warning threshold'], method: FLOOD_METHOD };
  const rows = buildRows(readings, threshold);
  if (rows.length < MIN_ROWS) return { status: 'insufficient_data', missing: [`at least ${MIN_ROWS} labelled readings (have ${rows.length})`], method: FLOOD_METHOD };
  const cut = Math.floor(rows.length * TRAIN_SHARE);
  const train = rows.slice(0, cut), test = rows.slice(cut);
  const positivesTest = test.filter((r) => r.y === 1).length;
  if (positivesTest < MIN_POSITIVES) return { status: 'insufficient_positives', missing: [`at least ${MIN_POSITIVES} warning events in the held-out record (have ${positivesTest})`], method: FLOOD_METHOD };
  const std = standardise(train);
  const model = fit(train, std);
  const base = train.reduce((a, r) => a + r.y, 0) / train.length;
  const brier = (preds) => preds.reduce((a, p, i) => a + (p - test[i].y) ** 2, 0) / test.length;
  const pModel = test.map((r) => predict(model, std, r.x));
  const bModel = brier(pModel);
  const bPersist = brier(test.map((r) => r.persistence));
  const bClim = brier(test.map(() => base));
  const bestBase = Math.min(bPersist, bClim);
  const hits = test.filter((r, i) => pModel[i] >= 0.5 && r.y === 1).length;
  const misses = test.filter((r, i) => pModel[i] < 0.5 && r.y === 1).length;
  const alarms = test.filter((r, i) => pModel[i] >= 0.5 && r.y === 0).length;
  const bss = 1 - bModel / bestBase;
  return {
    status: 'trained', method: FLOOD_METHOD, horizonHours: HORIZON_HOURS, threshold, trainedAt: at,
    features: FEATURES, standardisation: std, model,
    metrics: {
      trainRows: train.length, testRows: test.length, positivesTest,
      brierModel: round(bModel), brierPersistence: round(bPersist), brierClimatology: round(bClim),
      brierSkillVsBestBaseline: round(bss), podAt05: round(hits / Math.max(1, hits + misses)), farAt05: round(alarms / Math.max(1, hits + alarms)),
    },
    promotable: bss > 0 && positivesTest >= MIN_POSITIVES,
  };
}

/** Probability of reaching the warning threshold within the horizon, from the latest readings. */
export function forecast(model, readings, at = new Date().toISOString()) {
  const rows = buildRows(readings, model.threshold);
  const latest = readings
    .map((r) => ({ t: Date.parse(r.observed_at), stage: num(r.stage_m), rain: num(r.rainfall_mm) }))
    .filter((r) => Number.isFinite(r.t) && Number.isFinite(r.stage))
    .sort((a, b) => a.t - b.t).at(-1);
  if (!latest) return { status: 'insufficient_data', missing: ['stage readings'], method: FLOOD_METHOD };
  const now = Date.parse(at);
  const stages = readings.map((r) => ({ t: Date.parse(r.observed_at), stage: num(r.stage_m) })).filter((r) => Number.isFinite(r.t) && Number.isFinite(r.stage)).sort((a, b) => a.t - b.t);
  const back = stages.filter((x) => x.t <= latest.t && x.t >= latest.t - LOOKBACK_HOURS * H);
  const first = back[0] ?? latest;
  const hours = Math.max((latest.t - first.t) / H, 0.5);
  const rainSum = (h) => readings.map((r) => ({ t: Date.parse(r.observed_at), rain: num(r.rainfall_mm) }))
    .filter((x) => Number.isFinite(x.t) && Number.isFinite(x.rain) && x.t <= latest.t && x.t >= latest.t - h * H).reduce((a, x) => a + x.rain, 0);
  const x = [latest.stage - model.threshold, (latest.stage - first.stage) / hours, rainSum(LOOKBACK_HOURS), rainSum(RAIN_HOURS)];
  return {
    status: 'ok', method: FLOOD_METHOD, horizonHours: model.horizonHours, threshold: model.threshold,
    probability: round(predict(model.model, model.standardisation, x)), latestAt: new Date(latest.t).toISOString(),
    ageHours: round((now - latest.t) / H), trainingRows: rows.length,
  };
}

const round = (v) => Math.round(v * 1000) / 1000;
