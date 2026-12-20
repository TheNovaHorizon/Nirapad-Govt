// Operational indicators (architecture 14). Computed from stored state at request time; nothing here is cached,
// so a stale figure cannot hide a failed job or an expired feed.
const TERMINAL = ['applied', 'rejected', 'withdrawn', 'expired'];
const H = 3600000;
const round = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 100) / 100);

export function indicators(data, { at = new Date().toISOString(), auditOk = null, windowHours = 24 } = {}) {
  const now = Date.parse(at);
  const since = now - windowHours * H;
  const ageH = (iso) => (iso ? round((now - Date.parse(iso)) / H) : null);

  const changes = data.changes ?? [];
  const open = changes.filter((c) => !TERMINAL.includes(c.status));
  const oldestOpenMs = open.reduce((m, c) => Math.max(m, now - Date.parse(c.createdAt ?? at)), 0);
  const byStatus = {};
  for (const c of changes) byStatus[c.status] = (byStatus[c.status] ?? 0) + 1;

  const versions = data.datasetVersions ?? [];
  const recent = versions.filter((v) => Date.parse(v.createdAt) >= since);
  const rows = recent.reduce((a, v) => a + (v.rowCount ?? 0), 0);
  const quarantined = recent.reduce((a, v) => a + (v.quarantineCount ?? 0), 0);

  const freshness = Object.values(data.datasets ?? {})
    .filter((d) => d.freshnessSlaHours != null)
    .map((d) => {
      const v = versions.find((x) => x.datasetId === d.id && x.number === d.currentVersion);
      const age = v?.publishedAt ? ageH(v.publishedAt) : null;
      return { dataset: d.id, name: d.name, slaHours: d.freshnessSlaHours, ageHours: age, stale: age == null || age > d.freshnessSlaHours };
    });

  const audit = data.audit ?? [];
  const failedSignIns = audit.filter((a) => (a.action === 'login.failed' || a.action === 'login.mfa_failed') && Date.parse(a.at) >= now - 15 * 60000).length;

  return {
    at,
    windowHours,
    changes: { open: open.length, byStatus, oldestOpenHours: round(oldestOpenMs / H) },
    uploads: {
      versionsInWindow: recent.length,
      rows,
      quarantined,
      quarantineRate: rows ? round(quarantined / rows) : null,
      pendingReview: versions.filter((v) => v.status === 'pending').length,
    },
    freshness,
    staleDatasets: freshness.filter((f) => f.stale).length,
    evaluation: { lastEvaluatedAt: data.lastEvaluatedAt ?? null, ageHours: ageH(data.lastEvaluatedAt) },
    audit: { entries: audit.length, chainOk: auditOk },
    security: { failedSignIns15m: failedSignIns, activeSessions: (data.sessions ?? []).filter((s) => Date.parse(s.expires) > now).length },
    units: { total: Object.keys(data.units ?? {}).length, withBoundary: Object.keys(data.geography?.boundaries ?? {}).length },
    controls: { activeStops: (data.scopedControls ?? []).filter((c) => c.active).length },
  };
}
