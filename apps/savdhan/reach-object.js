// SAVDHAN fast path for one reach, as a Cloudflare Durable Object (architecture section 10).
// Holds the hot state for one monitored reach and evaluates each reading in memory with the same
// pure state machine as the server (packages/core). Transitions are emitted once; a replayed
// or out-of-order reading cannot emit a second transition.
//
// Status: written and contract-tested in Node with an in-memory storage stub. NOT deployed.
// The Cloudflare runtime, its SQLite storage and the queue binding are untested here.
import * as core from '../../packages/core/index.js';

/** Builds the state-machine config from config/alert-protocol/levels.json. */
export function cfgFromLevels(levels) {
  return {
    thresholds: levels.defaultThresholds,
    hysteresisM: levels.hysteresisM,
    dwellUpMinutes: levels.dwellUpMinutes,
    dwellDownMinutes: levels.dwellDownMinutes,
  };
}

const EMPTY = () => ({ level: 'NORMAL', candidate: null, candidateSince: null, lastAt: null, lastTransitionId: null, lastStage: null });

export class ReachObject {
  /**
   * state: Durable Object state with .storage (get/put). cfg: from cfgFromLevels().
   * The unit id comes with each reading, so the same class serves every reach.
   */
  constructor(state, cfg) {
    this.storage = state.storage;
    this.cfg = cfg;
    this.s = null;
  }

  async load() {
    if (!this.s) this.s = (await this.storage.get('state')) ?? EMPTY();
    return this.s;
  }

  /** One reading in. Returns the new level and any transition this reading caused. */
  async ingest({ unit_id, observed_at, stage_m }) {
    if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(unit_id || '')) throw new Error('invalid unit_id');
    if (Number.isNaN(Date.parse(observed_at))) throw new Error('invalid observed_at');
    const stage = stage_m === null || stage_m === undefined || stage_m === '' ? null : Number(stage_m);
    if (stage !== null && !Number.isFinite(stage)) throw new Error('invalid stage_m');
    const s = await this.load();
    if (s.lastAt && Date.parse(observed_at) <= Date.parse(s.lastAt)) {
      return { status: 'ignored', reason: 'not newer than the last reading', level: s.level, transitions: [] };
    }
    const res = core.evaluate({
      unitId: unit_id,
      prev: { level: s.level, candidate: s.candidate, candidateSince: s.candidateSince },
      stage,
      at: observed_at,
      cfg: this.cfg,
    });
    const transitions = [];
    if (res.transition && res.transition.id !== s.lastTransitionId) {
      transitions.push(res.transition);
      s.lastTransitionId = res.transition.id;
    }
    Object.assign(s, {
      level: res.next.level,
      candidate: res.next.candidate,
      candidateSince: res.next.candidateSince,
      lastAt: observed_at,
      lastStage: stage ?? s.lastStage,
    });
    await this.storage.put('state', s);
    return { status: 'ok', stale: res.stale, level: s.level, transitions };
  }

  async snapshot() {
    return { ...(await this.load()) };
  }

  /** Durable Object entry: POST /ingest with a JSON reading. */
  async fetch(request) {
    const body = await request.json();
    try {
      return Response.json(await this.ingest(body));
    } catch (e) {
      return Response.json({ error: e.message }, { status: 400 });
    }
  }
}
