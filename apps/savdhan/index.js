// Worker entry for the SAVDHAN fast path. Routes a reading to the Durable Object for its reach.
// Status: not deployed. See reach-object.js.
import { ReachObject, cfgFromLevels } from './reach-object.js';
import levels from '../../config/alert-protocol/levels.json';

export { ReachObject };

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/reach\/([a-z0-9][a-z0-9-]{1,62})\/readings$/);
    if (request.method !== 'POST' || !m) return new Response('not found', { status: 404 });
    // Same CSRF-style header rule as the server for state-changing requests.
    if (request.headers.get('X-Requested-With') !== 'nirapad') return new Response('missing request header', { status: 403 });
    const body = await request.json();
    const stub = env.REACH.get(env.REACH.idFromName(m[1]));
    return stub.fetch(new Request('https://reach.internal/ingest', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, unit_id: m[1] }),
    }));
  },
};

// Exposed for tests and for the binding that constructs the object.
export const CONFIG = cfgFromLevels(levels);
