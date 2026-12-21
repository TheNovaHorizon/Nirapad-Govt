import { FormEvent, useEffect, useRef, useState } from 'react';
import maplibregl, { type StyleSpecification } from 'maplibre-gl';
import {
  fetchChanges,
  fetchAlerts,
  fetchHealth,
  fetchMe,
  fetchRecommendations,
  fetchRecommendationReviewQueue,
  fetchReportArtifact,
  fetchReports,
  fetchUnits,
  submitDecision,
  submitAlertDecision,
  submitRecommendation,
  submitRecommendationReview,
  submitReport,
  type ApiHealth,
  type ApiUser,
  type ChangeRequest,
  type Recommendation,
  type ReportFormat,
  type ReportRequest,
  type ShadowAlert,
  type UnitFeatureCollection,
} from './api';

type AsyncState = 'idle' | 'working';

export function App() {
  const [health, setHealth] = useState<ApiHealth | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [sessionToken, setSessionToken] = useState('');
  const [tokenInput, setTokenInput] = useState('');
  const [user, setUser] = useState<ApiUser | null>(null);
  const [recommendations, setRecommendations] = useState<Recommendation[]>([]);
  const [recommendationReviewQueue, setRecommendationReviewQueue] = useState<Recommendation[]>([]);
  const [recommendationReviewReasons, setRecommendationReviewReasons] = useState<
    Record<string, string>
  >({});
  const [changes, setChanges] = useState<ChangeRequest[]>([]);
  const [alerts, setAlerts] = useState<ShadowAlert[]>([]);
  const [reports, setReports] = useState<ReportRequest[]>([]);
  const [changeRejectionReasons, setChangeRejectionReasons] = useState<Record<string, string>>({});
  const [alertRejectionReasons, setAlertRejectionReasons] = useState<Record<string, string>>({});
  const [requestState, setRequestState] = useState<AsyncState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [unitId, setUnitId] = useState('');
  const [category, setCategory] = useState('water');
  const [recommendationBody, setRecommendationBody] = useState('');
  const [recommendationClientId, setRecommendationClientId] = useState(() => crypto.randomUUID());
  const [reportUnitId, setReportUnitId] = useState('');
  const [reportFormat, setReportFormat] = useState<ReportFormat>('csv');
  const [reportRequestKey, setReportRequestKey] = useState(() =>
    crypto.randomUUID().replaceAll('-', ''),
  );

  useEffect(() => {
    const controller = new AbortController();
    fetchHealth(controller.signal)
      .then(setHealth)
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setHealthError(cause instanceof Error ? cause.message : 'API health check failed');
        }
      });
    return () => controller.abort();
  }, []);

  async function loadWorkspace(token: string) {
    const identity = await fetchMe(token);
    const canReview =
      identity.permissions.includes('recommend:review') || identity.roles.includes('admin');
    const [
      userRecommendations,
      reviewQueue,
      userChanges,
      userAlerts,
      userReports,
    ] = await Promise.all([
      fetchRecommendations(token),
      canReview ? fetchRecommendationReviewQueue(token) : Promise.resolve([]),
      fetchChanges(token),
      fetchAlerts(token),
      fetchReports(token),
    ]);
    setUser(identity);
    setRecommendations(userRecommendations);
    setRecommendationReviewQueue(reviewQueue);
    setChanges(userChanges);
    setAlerts(userAlerts);
    setReports(userReports);
  }

  async function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRequestState('working');
    setError(null);
    setNotice(null);
    try {
      await loadWorkspace(tokenInput);
      setSessionToken(tokenInput);
      setTokenInput('');
      setNotice('Authenticated session connected. The token remains in memory only.');
    } catch (cause) {
      setUser(null);
      setSessionToken('');
      setTokenInput('');
      setError(cause instanceof Error ? cause.message : 'Could not load the workspace');
    } finally {
      setRequestState('idle');
    }
  }

  async function refresh() {
    setRequestState('working');
    setError(null);
    try {
      await loadWorkspace(sessionToken);
      setNotice('Workspace refreshed.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not refresh the workspace');
    } finally {
      setRequestState('idle');
    }
  }

  async function sendRecommendation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRequestState('working');
    setError(null);
    setNotice(null);
    try {
      const recommendation = await submitRecommendation(sessionToken, {
        client_id: recommendationClientId,
        unit_id: unitId.trim(),
        category,
        body: recommendationBody.trim(),
      });
      setRecommendations((current) => [recommendation, ...current]);
      setRecommendationBody('');
      setRecommendationClientId(crypto.randomUUID());
      setNotice('Recommendation submitted for human review.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Recommendation could not be submitted');
    } finally {
      setRequestState('idle');
    }
  }

  async function decide(change: ChangeRequest, decision: 'approve' | 'reject') {
    setRequestState('working');
    setError(null);
    setNotice(null);
    try {
      const reason = changeRejectionReasons[change.id]?.trim();
      await submitDecision(sessionToken, change.id, decision, reason);
      await loadWorkspace(sessionToken);
      setChangeRejectionReasons((current) => {
        const next = { ...current };
        delete next[change.id];
        return next;
      });
      setNotice(`Change ${decision} recorded.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Decision could not be recorded');
    } finally {
      setRequestState('idle');
    }
  }

  async function reviewRecommendation(
    recommendation: Recommendation,
    decision: 'reviewed' | 'dismissed',
  ) {
    setRequestState('working');
    setError(null);
    setNotice(null);
    try {
      await submitRecommendationReview(sessionToken, recommendation.id, {
        decision,
        reason: recommendationReviewReasons[recommendation.id]?.trim() ?? '',
      });
      await loadWorkspace(sessionToken);
      setRecommendationReviewReasons((current) => {
        const next = { ...current };
        delete next[recommendation.id];
        return next;
      });
      setNotice(`Recommendation ${decision === 'reviewed' ? 'reviewed' : 'dismissed'}.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Recommendation review failed');
    } finally {
      setRequestState('idle');
    }
  }

  async function decideAlert(alert: ShadowAlert, decision: 'approve' | 'reject') {
    setRequestState('working');
    setError(null);
    setNotice(null);
    try {
      const reason = alertRejectionReasons[alert.id]?.trim();
      await submitAlertDecision(sessionToken, alert.id, decision, reason);
      await loadWorkspace(sessionToken);
      setAlertRejectionReasons((current) => {
        const next = { ...current };
        delete next[alert.id];
        return next;
      });
      setNotice(`Shadow alert ${decision} recorded. No alert was dispatched.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Alert decision could not be recorded');
    } finally {
      setRequestState('idle');
    }
  }

  async function queueReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setRequestState('working');
    setError(null);
    setNotice(null);
    try {
      const report = await submitReport(
        sessionToken,
        reportRequestKey,
        reportFormat,
        reportUnitId.trim(),
      );
      setReports((current) => [report, ...current]);
      setReportRequestKey(crypto.randomUUID().replaceAll('-', ''));
      setNotice('Report request queued. Processing is performed by a governed worker.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Report request could not be queued');
    } finally {
      setRequestState('idle');
    }
  }

  async function downloadReport(report: ReportRequest) {
    setRequestState('working');
    setError(null);
    try {
      const artifact = await fetchReportArtifact(sessionToken, report.id);
      const url = URL.createObjectURL(artifact);
      const link = document.createElement('a');
      link.href = url;
      link.download = `nirapad-report-${report.id}.${report.format}`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Report download failed');
    } finally {
      setRequestState('idle');
    }
  }

  function disconnect() {
    setSessionToken('');
    setUser(null);
    setRecommendations([]);
    setRecommendationReviewQueue([]);
    setRecommendationReviewReasons({});
    setChanges([]);
    setAlerts([]);
    setReports([]);
    setChangeRejectionReasons({});
    setAlertRejectionReasons({});
    setError(null);
    setNotice('Disconnected. The session token was discarded.');
  }

  const canRecommend = user?.permissions.includes('recommend:submit') ?? false;
  const canReviewRecommendations =
    user?.permissions.includes('recommend:review') || user?.roles.includes('admin') || false;
  const canRequestReport =
    user?.roles.includes('admin') || user?.permissions.includes('read:public') || false;

  return (
    <main>
      <header className="topbar">
        <div>
          <p className="eyebrow">NIRAPAD / CONTROL CENTRE</p>
          <h1>Governed resilience information</h1>
          <p className="lede">
            Shadow-phase workspace for scoped recommendations and human-governed changes.
          </p>
        </div>
        <span className="phase-badge">Phase 0 · no alert dispatch</span>
      </header>

      <section aria-labelledby="system-status">
        <h2 id="system-status">System status</h2>
        {healthError && <p role="alert">{healthError}</p>}
        {!health && !healthError && <p role="status">Checking API availability…</p>}
        {health && (
          <dl>
            <dt>API</dt>
            <dd>{health.status}</dd>
            <dt>Phase</dt>
            <dd>{health.phase}</dd>
            <dt>External alert dispatch</dt>
            <dd>{health.dispatch_enabled ? 'Enabled' : 'Disabled'}</dd>
          </dl>
        )}
      </section>

      {!user ? (
        <section aria-labelledby="session-title" className="session-panel">
          <h2 id="session-title">Connect an authenticated session</h2>
          <p>
            Paste a session token issued by the configured identity provider. The
            token is held in memory only and is discarded when disconnected.
          </p>
          <form onSubmit={connect}>
            <label htmlFor="session-token">Bearer session token</label>
            <input
              id="session-token"
              type="password"
              autoComplete="off"
              value={tokenInput}
              onChange={(event) => setTokenInput(event.target.value)}
              required
            />
            <button type="submit" disabled={requestState === 'working'}>
              {requestState === 'working' ? 'Connecting…' : 'Connect'}
            </button>
          </form>
        </section>
      ) : (
        <section aria-labelledby="identity-title" className="identity-panel">
          <div>
            <h2 id="identity-title">Authenticated workspace</h2>
            <p className="identity-id">User {user.id}</p>
            <p>Roles: {user.roles.join(', ') || 'none'}</p>
            <p>Permissions: {user.permissions.join(', ') || 'none'}</p>
          </div>
          <div className="button-row">
            <button type="button" onClick={refresh} disabled={requestState === 'working'}>
              Refresh
            </button>
            <button type="button" className="secondary" onClick={disconnect}>
              Disconnect
            </button>
          </div>
        </section>
      )}

      {error && <p role="alert" className="feedback error">{error}</p>}
      {notice && <p role="status" className="feedback success">{notice}</p>}

      {user && (
        <section aria-labelledby="map-title" className="map-panel">
          <h2 id="map-title">Geographic units in your scope</h2>
          <ScopedMap token={sessionToken} />
        </section>
      )}

      {user && (
        <div className="workspace-grid">
          <section aria-labelledby="recommendations-title">
            <h2 id="recommendations-title">Citizen recommendations</h2>
            {canRecommend ? (
              <form className="stacked-form" onSubmit={sendRecommendation}>
                <label htmlFor="unit-id">Geographic unit ID</label>
                <input
                  id="unit-id"
                  value={unitId}
                  onChange={(event) => setUnitId(event.target.value)}
                  placeholder="UUID"
                  required
                />
                <label htmlFor="category">Category</label>
                <select
                  id="category"
                  value={category}
                  onChange={(event) => setCategory(event.target.value)}
                >
                  <option value="water">Water</option>
                  <option value="shelter">Shelter</option>
                  <option value="health">Health</option>
                  <option value="access">Access</option>
                  <option value="other">Other</option>
                </select>
                <label htmlFor="recommendation">Recommendation</label>
                <textarea
                  id="recommendation"
                  value={recommendationBody}
                  onChange={(event) => setRecommendationBody(event.target.value)}
                  minLength={10}
                  maxLength={2000}
                  rows={4}
                  required
                />
                <button type="submit" disabled={requestState === 'working'}>
                  Submit for review
                </button>
                <p className="fine-print">
                  Submissions are not published automatically and never affect
                  hazard or index calculations.
                </p>
              </form>
            ) : (
              <p>This session does not have permission to submit recommendations.</p>
            )}
            <ul className="record-list">
              {recommendations.map((recommendation) => (
                <li key={recommendation.id}>
                  <div className="record-heading">
                    <strong>{recommendation.category}</strong>
                    <span className="status">{recommendation.status}</span>
                  </div>
                  <p>{recommendation.body}</p>
                  <small>Unit {recommendation.unit_id}</small>
                </li>
              ))}
              {recommendations.length === 0 && <li>No recommendations submitted.</li>}
            </ul>
            {canReviewRecommendations && (
              <>
                <h3>Scoped review queue</h3>
                <ul className="record-list">
                  {recommendationReviewQueue.map((recommendation) => (
                    <li key={recommendation.id}>
                      <div className="record-heading">
                        <strong>{recommendation.category}</strong>
                        <span className="status">pending review</span>
                      </div>
                      <p>{recommendation.body}</p>
                      <small>Unit {recommendation.unit_id}</small>
                      <label htmlFor={`recommendation-review-${recommendation.id}`}>
                        Review reason (at least 5 characters)
                      </label>
                      <textarea
                        id={`recommendation-review-${recommendation.id}`}
                        value={recommendationReviewReasons[recommendation.id] ?? ''}
                        onChange={(event) =>
                          setRecommendationReviewReasons((current) => ({
                            ...current,
                            [recommendation.id]: event.target.value,
                          }))
                        }
                        rows={2}
                      />
                      <div className="button-row">
                        <button
                          type="button"
                          disabled={
                            requestState === 'working' ||
                            (recommendationReviewReasons[recommendation.id]?.trim().length ?? 0) < 5
                          }
                          onClick={() => reviewRecommendation(recommendation, 'reviewed')}
                        >
                          Mark reviewed
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          disabled={
                            requestState === 'working' ||
                            (recommendationReviewReasons[recommendation.id]?.trim().length ?? 0) < 5
                          }
                          onClick={() => reviewRecommendation(recommendation, 'dismissed')}
                        >
                          Dismiss
                        </button>
                      </div>
                    </li>
                  ))}
                  {recommendationReviewQueue.length === 0 && (
                    <li>No scoped recommendations awaiting review.</li>
                  )}
                </ul>
              </>
            )}
          </section>

          <section aria-labelledby="changes-title">
            <h2 id="changes-title">Governed changes</h2>
            <p className="fine-print">
              Approvals record a decision only. Scheduled changes are not applied
              automatically, and the requester cannot approve their own request.
            </p>
            <ul className="record-list">
              {changes.map((change) => (
                <li key={change.id}>
                  <div className="record-heading">
                    <strong>{change.kind}</strong>
                    <span className="status">{change.status}</span>
                  </div>
                  <p>{change.reason}</p>
                  <small>
                    {change.risk} risk · {change.approval_count}/{change.approvals_required}{' '}
                    approvals
                  </small>
                  <small>Request {change.id}</small>
                  {change.status === 'submitted' &&
                    change.requested_by !== user.id &&
                    (user.roles.includes('admin') ||
                      change.approver_roles.some((role) => user.roles.includes(role))) && (
                      <>
                        <label htmlFor={`change-reason-${change.id}`}>
                          Rejection reason (required to reject)
                        </label>
                        <textarea
                          id={`change-reason-${change.id}`}
                          value={changeRejectionReasons[change.id] ?? ''}
                          onChange={(event) =>
                            setChangeRejectionReasons((current) => ({
                              ...current,
                              [change.id]: event.target.value,
                            }))
                          }
                          rows={2}
                        />
                        <div className="button-row">
                          <button
                            type="button"
                            disabled={requestState === 'working'}
                            onClick={() => decide(change, 'approve')}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            disabled={
                              requestState === 'working' ||
                              (changeRejectionReasons[change.id]?.trim().length ?? 0) < 5
                            }
                            onClick={() => decide(change, 'reject')}
                          >
                            Reject
                          </button>
                        </div>
                      </>
                    )}
                </li>
              ))}
              {changes.length === 0 && <li>No visible change requests.</li>}
            </ul>
          </section>

          <section aria-labelledby="alerts-title">
            <h2 id="alerts-title">Shadow alerts</h2>
            <p className="fine-print">
              Approved alerts remain in shadow state. This system does not dispatch
              public or operational notifications.
            </p>
            <ul className="record-list">
              {alerts.map((alert) => {
                const canDecideAlert =
                  user.id !== alert.requested_by &&
                  (user.roles.includes('admin') || user.roles.includes('alert_approver'));
                return (
                  <li key={alert.id}>
                    <div className="record-heading">
                      <strong>{alert.level}</strong>
                      <span className="status">{alert.status}</span>
                    </div>
                    <small>
                      Unit {alert.unit_id} · {alert.approval_count}/{alert.approvals_required} approvals
                    </small>
                    <small>Alert {alert.id}</small>
                    {canDecideAlert && alert.status === 'pending_approval' && (
                      <>
                        <label htmlFor={`alert-reason-${alert.id}`}>
                          Rejection reason (required to reject)
                        </label>
                        <textarea
                          id={`alert-reason-${alert.id}`}
                          value={alertRejectionReasons[alert.id] ?? ''}
                          onChange={(event) =>
                            setAlertRejectionReasons((current) => ({
                              ...current,
                              [alert.id]: event.target.value,
                            }))
                          }
                          rows={2}
                        />
                        <div className="button-row">
                          <button
                            type="button"
                            disabled={requestState === 'working'}
                            onClick={() => decideAlert(alert, 'approve')}
                          >
                            Approve in shadow
                          </button>
                          <button
                            type="button"
                            className="secondary"
                            disabled={
                              requestState === 'working' ||
                              (alertRejectionReasons[alert.id]?.trim().length ?? 0) < 5
                            }
                            onClick={() => decideAlert(alert, 'reject')}
                          >
                            Reject
                          </button>
                        </div>
                      </>
                    )}
                  </li>
                );
              })}
              {alerts.length === 0 && <li>No visible shadow alerts.</li>}
            </ul>
          </section>

          <section aria-labelledby="reports-title">
            <h2 id="reports-title">Scoped report requests</h2>
            {canRequestReport ? (
              <form className="stacked-form" onSubmit={queueReport}>
                <label htmlFor="report-unit">Geographic unit ID</label>
                <input
                  id="report-unit"
                  value={reportUnitId}
                  onChange={(event) => setReportUnitId(event.target.value)}
                  placeholder="UUID"
                  required
                />
                <label htmlFor="report-format">Format</label>
                <select
                  id="report-format"
                  value={reportFormat}
                  onChange={(event) => {
                    if (event.target.value === 'csv' || event.target.value === 'geojson') {
                      setReportFormat(event.target.value);
                    }
                  }}
                >
                  <option value="csv">CSV</option>
                  <option value="geojson">GeoJSON</option>
                </select>
                <button type="submit" disabled={requestState === 'working'}>
                  Queue report
                </button>
                <p className="fine-print">
                  Requests are restricted to the selected in-scope unit. The
                  background worker creates scoped CSV and GeoJSON artifacts.
                </p>
              </form>
            ) : (
              <p>This session does not have permission to request public reports.</p>
            )}
            <ul className="record-list">
              {reports.map((report) => (
                <li key={report.id}>
                  <div className="record-heading">
                    <strong>{report.format.toUpperCase()}</strong>
                    <span className="status">{report.status}</span>
                  </div>
                  <small>Request {report.id}</small>
                  <small>Unit {String(report.filters.unit_id ?? '')}</small>
                  {report.status === 'succeeded' && report.output_sha256 && (
                    <button
                      type="button"
                      disabled={requestState === 'working'}
                      onClick={() => downloadReport(report)}
                    >
                      Download {report.format.toUpperCase()}
                    </button>
                  )}
                </li>
              ))}
              {reports.length === 0 && <li>No report requests.</li>}
            </ul>
          </section>
        </div>
      )}

      <p className="notice">
        This isolated client uses bearer sessions; passkey issuance, recovery,
        step-up verification, dedicated field/recommendation review screens, maps,
        and generated API binding integration remain separate implementation work.
        External alert dispatch stays disabled.
      </p>
    </main>
  );
}

function ScopedMap({ token }: { token: string }) {
  const container = useRef<HTMLDivElement>(null);
  const [units, setUnits] = useState<UnitFeatureCollection | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchUnits(token, controller.signal)
      .then(setUnits)
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setError(cause instanceof Error ? cause.message : 'Scoped geographic units could not be loaded');
        }
      });
    return () => controller.abort();
  }, [token]);

  useEffect(() => {
    if (!container.current || !units) return;
    const style: StyleSpecification = {
      version: 8,
      sources: {},
      layers: [
        {
          id: 'background',
          type: 'background',
          paint: { 'background-color': '#edf3ef' },
        },
      ],
    };
    const map = new maplibregl.Map({
      container: container.current,
      style,
      center: [90.4, 23.8],
      zoom: 5,
      attributionControl: false,
    });
    map.addControl(new maplibregl.NavigationControl(), 'top-right');
    map.once('load', () => {
      map.addSource('scoped-units', { type: 'geojson', data: units });
      map.addLayer({
        id: 'scoped-unit-fill',
        type: 'fill',
        source: 'scoped-units',
        paint: {
          'fill-color': '#24734b',
          'fill-opacity': 0.18,
        },
      });
      map.addLayer({
        id: 'scoped-unit-boundary',
        type: 'line',
        source: 'scoped-units',
        paint: {
          'line-color': '#145a3b',
          'line-width': 1.5,
        },
      });
      map.on('click', 'scoped-unit-fill', (event) => {
        const properties = event.features?.[0]?.properties;
        if (!properties) return;
        const popup = document.createElement('div');
        popup.textContent = `${String(properties.name ?? '')} (${String(properties.code ?? '')})`;
        new maplibregl.Popup()
          .setLngLat(event.lngLat)
          .setDOMContent(popup)
          .addTo(map);
      });
      map.on('mouseenter', 'scoped-unit-fill', () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', 'scoped-unit-fill', () => {
        map.getCanvas().style.cursor = '';
      });
    });
    return () => map.remove();
  }, [units]);

  return (
    <>
      {error && <p role="alert">{error}</p>}
      {!units && !error && <p role="status">Loading scoped boundaries…</p>}
      {units && units.features.length === 0 && <p>No geographic boundaries are assigned to this session.</p>}
      <div className="map-canvas" ref={container} aria-label="Map of in-scope geographic boundaries" />
      {units && (
        <ul className="unit-list">
          {units.features.map((feature) => (
            <li key={String(feature.id ?? feature.properties.code)}>
              {feature.properties.name} ({feature.properties.code}) · {feature.properties.kind}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
