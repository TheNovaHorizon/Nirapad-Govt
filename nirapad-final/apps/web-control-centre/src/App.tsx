import { useEffect, useState } from 'react';
import { fetchHealth, type ApiHealth } from './api';

type Status =
  | { kind: 'loading' }
  | { kind: 'ready'; health: ApiHealth }
  | { kind: 'error'; message: string };

export function App() {
  const [status, setStatus] = useState<Status>({ kind: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    fetchHealth(controller.signal)
      .then((health) => setStatus({ kind: 'ready', health }))
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setStatus({
            kind: 'error',
            message: error instanceof Error ? error.message : 'API health check failed',
          });
        }
      });
    return () => controller.abort();
  }, []);

  return (
    <main>
      <header>
        <p className="eyebrow">NIRAPAD / CONTROL CENTRE</p>
        <h1>Governed resilience information</h1>
      </header>
      <section aria-labelledby="system-status">
        <h2 id="system-status">System status</h2>
        {status.kind === 'loading' && <p role="status">Checking API availability…</p>}
        {status.kind === 'error' && <p role="alert">{status.message}</p>}
        {status.kind === 'ready' && (
          <dl>
            <dt>API</dt>
            <dd>{status.health.status}</dd>
            <dt>Phase</dt>
            <dd>{status.health.phase}</dd>
            <dt>External alert dispatch</dt>
            <dd>{status.health.dispatch_enabled ? 'Enabled' : 'Disabled'}</dd>
          </dl>
        )}
      </section>
      <p className="notice">
        This isolated client is a foundation. It does not display operational or
        geographic data until the governed API, authorization and provenance
        flows have been ported.
      </p>
    </main>
  );
}

