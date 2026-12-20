// Citizen recommendations: guidance records for administrators.
// They never change a score, a unit state, an alert or the index. An administrator decides what happens to each one.
// A "priority" flag marks reports that many people have made about the same place and category, so reviewers see them first.
export const CATEGORIES = ['drainage', 'embankment', 'shelter', 'warning_message', 'data_gap', 'other'];
export const REVIEW_ACTIONS = ['accept', 'modify', 'reject'];
export const PRIORITY_THRESHOLD = 10;
export const SIMILAR_WINDOW_MS = 30 * 24 * 3600e3;
const STATUS_FOR = { accept: 'accepted', modify: 'modified', reject: 'rejected' };

function invalid(message) {
  const e = new Error(message);
  e.validation = true;
  return e;
}

const text = (v, min, max, label) => {
  const s = String(v ?? '').trim();
  if (s.length < min) throw invalid(`${label} must be at least ${min} characters`);
  if (s.length > max) throw invalid(`${label} must be at most ${max} characters`);
  return s;
};

/** Validates a citizen report. Throws an error marked `validation` for anything the reviewer would need to reject. */
export function validateRecommendation(body = {}) {
  const category = String(body.category ?? '');
  if (!CATEGORIES.includes(category)) throw invalid('choose a category');
  const hasLat = body.lat !== undefined && body.lat !== null && body.lat !== '';
  const hasLon = body.lon !== undefined && body.lon !== null && body.lon !== '';
  if (hasLat !== hasLon) throw invalid('give both latitude and longitude, or neither');
  let lat = null;
  let lon = null;
  if (hasLat) {
    lat = Number(body.lat);
    lon = Number(body.lon);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw invalid('latitude is out of range');
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw invalid('longitude is out of range');
  }
  const language = body.language === 'hi' ? 'hi' : 'en';
  const placeText = String(body.placeText ?? '').trim().slice(0, 120);
  return { category, text: text(body.text, 5, 1000, 'report'), placeText, lat, lon, language };
}

const placeKey = (r) => String(r.placeText || '').trim().toLowerCase().replace(/\s+/g, ' ');

/** How many reports, including this one, share its category and place within the window. */
export function similarTotal(all, rec, nowMs = Date.now()) {
  const key = placeKey(rec);
  if (!key) return 1;
  const since = nowMs - SIMILAR_WINDOW_MS;
  return all.filter((r) => r.category === rec.category && placeKey(r) === key && Date.parse(r.submittedAt) >= since).length;
}

export function isPriority(total) {
  return total >= PRIORITY_THRESHOLD;
}

/** Applies an administrator's review. Returns the updated record; the caller saves and audits it. */
export function applyReview(rec, body = {}, { actor, nowIso = new Date().toISOString() }) {
  const action = String(body.action ?? '');
  if (!REVIEW_ACTIONS.includes(action)) throw invalid('action must be accept, modify or reject');
  let note = String(body.note ?? '').trim();
  if (note.length > 300) throw invalid('note must be at most 300 characters');
  if (action === 'modify') rec.text = text(body.text, 5, 1000, 'edited text');
  if (action === 'reject' && note.length < 3) throw invalid('a rejection needs a reason of at least 3 characters');
  rec.status = STATUS_FOR[action];
  rec.reviewNote = note;
  rec.updatedAt = nowIso;
  rec.history = [...(rec.history || []), { at: nowIso, by: actor, action, note }];
  return rec;
}

/** What a citizen may see about their own report: never other people's reports, and no internal history. */
export function citizenView(r) {
  return { id: r.id, category: r.category, text: r.text, placeText: r.placeText, status: r.status, reviewNote: r.reviewNote || '', submittedAt: r.submittedAt, updatedAt: r.updatedAt || r.submittedAt };
}

/** What an administrator sees. The submitter is not shown; only a count of similar reports. */
export function adminView(r, all, nowMs = Date.now()) {
  const total = similarTotal(all, r, nowMs);
  return { ...citizenView(r), lat: r.lat, lon: r.lon, language: r.language, originalText: r.originalText, similarCount: total, priority: isPriority(total), history: r.history || [] };
}
