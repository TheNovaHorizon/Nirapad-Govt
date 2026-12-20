// GRAM-MITRA sync (architecture 8.3). A field device sends a batch of submissions that were collected offline.
// Each item is validated against the submitter's geographic scope, de-duplicated by (user, device, clientId), and
// stored as a pending submission for data-steward review. Nothing here changes governed data: a verified correction
// becomes a governed record only through a change request (architecture 17.1, "Data corrections").
// A correction carries the unit version the field worker saw (baseVersion). If governed data has moved on since,
// the item is marked as a conflict and kept for review. It is never overwritten silently (architecture 8.3).
import crypto from 'node:crypto';

export const FIELD_KINDS = ['evidence', 'correction'];
export const FIELD_STATUSES = ['pending_review', 'conflict', 'accepted', 'rejected'];
export const MAX_BATCH = 200;
export const MAX_PAYLOAD_BYTES = 8 * 1024;
const MAX_FUTURE_SKEW_MS = 48 * 3600e3; // a device clock may run ahead by up to two days before items are refused
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export class SyncError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const dedupeKey = (userId, deviceId, clientId) =>
  crypto.createHash('sha256').update(`${userId}\u0000${deviceId}\u0000${clientId}`).digest('hex');

/**
 * Applies one sync batch from a field device.
 * @param {object} store       the Phase 0 store (data, audit, save)
 * @param {object} user        the authenticated submitter (public user object)
 * @param {object} batch       { deviceId, items: [{ clientId, kind, unitId, observedAt, baseVersion, payload }] }
 * @param {object} opts        { now: Date, inScope: (user, unit) => boolean }
 */
export function applySyncBatch(store, user, batch, { now = new Date(), inScope }) {
  if (!batch || typeof batch !== 'object' || Array.isArray(batch)) throw new SyncError(400, 'batch must be an object');
  const deviceId = String(batch.deviceId || '');
  if (!ID_RE.test(deviceId) || deviceId.length < 8) throw new SyncError(400, 'deviceId must be 8 to 80 letters, digits, _ or -');
  if (!Array.isArray(batch.items)) throw new SyncError(400, 'items must be an array');
  if (batch.items.length > MAX_BATCH) throw new SyncError(413, `at most ${MAX_BATCH} items per sync`);

  store.data.fieldSubmissions ??= [];
  store.data.fieldSeen ??= {};

  const results = batch.items.map((raw) => applyItem(store, user, deviceId, raw, now, inScope));
  const counts = {};
  for (const r of results) counts[r.status] = (counts[r.status] || 0) + 1;

  store.audit(user.email, 'field.sync', { deviceId, received: batch.items.length, ...counts });
  store.save();
  return { results, counts, serverTime: now.toISOString() };
}

function applyItem(store, user, deviceId, raw, now, inScope) {
  const clientId = raw && typeof raw === 'object' ? String(raw.clientId || '') : '';
  if (!ID_RE.test(clientId)) return { clientId: null, status: 'rejected', reason: 'clientId is required (1 to 80 safe characters)' };

  const key = dedupeKey(user.id, deviceId, clientId);
  if (store.data.fieldSeen[key]) {
    return { clientId, status: 'duplicate', submissionId: store.data.fieldSeen[key] };
  }

  const reject = (reason) => ({ clientId, status: 'rejected', reason });

  if (!FIELD_KINDS.includes(raw.kind)) return reject(`kind must be ${FIELD_KINDS.join(' or ')}`);

  const unit = store.data.units[raw.unitId];
  if (!unit) return reject('unknown unit');
  if (!inScope(user, unit)) return reject('unit is outside your assigned scope');

  const observedAt = new Date(raw.observedAt);
  if (Number.isNaN(observedAt.getTime())) return reject('observedAt must be an ISO 8601 time');
  if (observedAt.getTime() - now.getTime() > MAX_FUTURE_SKEW_MS) return reject('observedAt is too far in the future');

  const payload = raw.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reject('payload must be an object');
  // A photo, if sent, is checked by its file signature and stored by content hash. It never sits in the payload.
  const payloadOut = { ...payload };
  let photoKey = null;
  let photoMime = null;
  if (payloadOut.photo !== undefined) {
    const photo = decodePhoto(payloadOut.photo);
    if (typeof photo === 'string') return reject(photo);
    if (!store.data.blobs) return reject('photo storage is not configured on this server');
    photoKey = store.data.blobs.put(photo.buf, { pin: false }).key;
    photoMime = photo.mime;
    delete payloadOut.photo;
  }
  if (Buffer.byteLength(JSON.stringify(payloadOut), 'utf8') > MAX_PAYLOAD_BYTES) {
    return reject(`payload exceeds ${MAX_PAYLOAD_BYTES} bytes`);
  }

  let status = 'pending_review';
  let conflict = null;
  const baseVersion = raw.baseVersion == null ? null : String(raw.baseVersion);
  if (raw.kind === 'correction') {
    const currentVersion = unit.updatedAt ?? null;
    if (baseVersion !== currentVersion) {
      status = 'conflict';
      conflict = { baseVersion, currentVersion };
    }
  }

  const id = 'fs-' + (store.data.fieldSubmissions.length + 1);
  store.data.fieldSubmissions.push({
    id,
    clientId,
    deviceId,
    userId: user.id,
    by: user.email,
    unitId: raw.unitId,
    district: unit.district,
    kind: raw.kind,
    observedAt: observedAt.toISOString(),
    receivedAt: now.toISOString(),
    baseVersion,
    status,
    conflict,
    payload: payloadOut,
    photoKey,
    photoMime,
    review: null,
  });
  store.data.fieldSeen[key] = id;
  return { clientId, status, submissionId: id, ...(conflict ? { conflict } : {}) };
}

/**
 * A data steward accepts or rejects a pending submission. Accepting records the decision only; applying the
 * correction to governed data is a change request (architecture 17.1). The submitter cannot review their own work.
 */
export function reviewSubmission(store, reviewer, id, decision, note, { inScope, now = new Date() }) {
  if (decision !== 'accept' && decision !== 'reject') throw new SyncError(400, 'decision must be accept or reject');
  const s = (store.data.fieldSubmissions ?? []).find((x) => x.id === id);
  if (!s) throw new SyncError(404, 'no such submission');
  if (!inScope(reviewer, { district: s.district })) throw new SyncError(403, 'submission is outside your assigned scope');
  if (s.userId === reviewer.id) throw new SyncError(403, 'the submitter cannot review their own submission');
  if (s.status !== 'pending_review' && s.status !== 'conflict') throw new SyncError(409, `already ${s.status}`);

  s.status = decision === 'accept' ? 'accepted' : 'rejected';
  s.review = { by: reviewer.email, at: now.toISOString(), note: String(note || '').slice(0, 500) };
  store.audit(reviewer.email, `field.submission.${s.status}`, { id: s.id, unitId: s.unitId, kind: s.kind });
  store.save();
  return s;
}

export const MAX_PHOTO_BYTES = 1.5 * 1024 * 1024;
const PHOTO_RE = /^data:(image\/jpeg|image\/png|image\/webp);base64,([A-Za-z0-9+/]+={0,2})$/;

/** Returns { mime, buf } for a JPEG, PNG or WebP data URL whose bytes match its declared type, or a reason string. */
export function decodePhoto(dataUrl) {
  if (typeof dataUrl !== 'string') return 'photo must be a data URL';
  const m = PHOTO_RE.exec(dataUrl);
  if (!m) return 'photo must be a base64 JPEG, PNG or WebP data URL';
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length === 0 || buf.length > MAX_PHOTO_BYTES) return `photo must be 1 byte to ${MAX_PHOTO_BYTES} bytes`;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const isWebp = buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  const ok = (m[1] === 'image/jpeg' && isJpeg) || (m[1] === 'image/png' && isPng) || (m[1] === 'image/webp' && isWebp);
  if (!ok) return 'photo bytes do not match the declared image type';
  return { mime: m[1], buf };
}
