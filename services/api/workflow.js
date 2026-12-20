// Upload workflow states (PDF section 5). Every dataset version moves through these states as recorded data;
// an illegal move is refused, and the full history is kept so no failure is silently discarded.
// Terminal states: rejected, withdrawn, superseded, rolled_back. Pure functions.

export const STATES = [
  'uploaded', 'scanning', 'schema_mapping', 'validation', 'quarantined', 'ready_for_review',
  'submitted', 'approved', 'processing', 'published', 'superseded', 'rejected', 'withdrawn', 'rolled_back',
];

const NEXT = {
  uploaded: ['scanning', 'rejected'],
  scanning: ['schema_mapping', 'rejected'],
  schema_mapping: ['validation', 'rejected'],
  validation: ['quarantined', 'ready_for_review', 'rejected'],
  quarantined: ['ready_for_review', 'submitted', 'rejected', 'withdrawn'],
  ready_for_review: ['submitted', 'withdrawn'],
  submitted: ['approved', 'rejected', 'withdrawn'],
  approved: ['processing'],
  processing: ['published', 'rejected'],
  published: ['superseded', 'rolled_back'],
  superseded: ['published'],
  rolled_back: [],
  rejected: [],
  withdrawn: [],
};

export class WorkflowError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorkflowError';
  }
}

export function newWorkflow(at, by) {
  return [{ state: 'uploaded', at, by: by ?? null, reason: null }];
}

export function currentState(version) {
  const h = version.workflow ?? [];
  return h.length ? h[h.length - 1].state : null;
}

export function canMove(from, to) {
  return (NEXT[from] ?? []).includes(to);
}

/** Moves a version to a new state. Refuses an illegal move and never rewrites history. */
export function move(version, to, { at, by = null, reason = null } = {}) {
  if (!STATES.includes(to)) throw new WorkflowError(`unknown state ${to}`);
  const from = currentState(version);
  if (!from) throw new WorkflowError('version has no workflow history');
  if (!canMove(from, to)) throw new WorkflowError(`a version cannot move from ${from} to ${to}`);
  version.workflow = [...(version.workflow ?? []), { state: to, at, by, reason }];
  return version.workflow[version.workflow.length - 1];
}

/** Runs a new upload through the checking states. Quarantined rows make the version quarantined, not ready. */
export function checkUpload(version, { at, by, quarantined }) {
  move(version, 'scanning', { at, by });
  move(version, 'schema_mapping', { at, by });
  move(version, 'validation', { at, by });
  return move(version, quarantined > 0 ? 'quarantined' : 'ready_for_review', { at, by, reason: quarantined > 0 ? `${quarantined} row(s) quarantined` : null });
}

/** Publication path: a version that is ready or quarantined (partial, labelled) is processed and published. */
// A submitted version is published only by the change engine's apply, which runs after the approvals are met;
// the approval is recorded here so the history shows it.
export function publish(version, { at, by }) {
  const from = currentState(version);
  if (from !== 'ready_for_review' && from !== 'quarantined' && from !== 'approved' && from !== 'submitted') {
    throw new WorkflowError(`a version in state ${from} cannot be published`);
  }
  if (from === 'ready_for_review' || from === 'quarantined') {
    move(version, 'submitted', { at, by });
  }
  if (currentState(version) === 'submitted') move(version, 'approved', { at, by, reason: 'approved by the change engine' });
  move(version, 'processing', { at, by });
  return move(version, 'published', { at, by });
}
