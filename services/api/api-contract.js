// API contract (architecture 12): an OpenAPI 3.0 description generated from the live route table, so the document
// cannot drift from the routes. Each operation records the permission it needs.
export function openapiDocument(routes, { title = 'NIRAPAD API', version = '0.3.0' } = {}) {
  const paths = {};
  for (const r of routes) {
    const path = r.pattern.replace(/:(\w+)/g, '{$1}');
    const params = [...r.pattern.matchAll(/:(\w+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    const method = r.method.toLowerCase();
    paths[path] ??= {};
    paths[path][method] = {
      operationId: `${method}_${path.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '')}`,
      summary: r.perm === 'public' ? 'Public' : `Requires permission ${r.perm}`,
      'x-permission': r.perm,
      security: r.perm === 'public' ? [] : [{ sessionCookie: [] }],
      parameters: params,
      responses: {
        200: { description: 'OK' },
        400: { description: 'Invalid input' },
        401: { description: 'Not signed in' },
        403: { description: 'Permission or scope refused' },
        404: { description: 'Not found in your scope' },
        409: { description: 'Conflict with current state' },
        412: { description: 'Unit changed since it was read (If-Match)' },
        426: { description: 'Client app version is below the supported minimum' },
        429: { description: 'Too many attempts' },
      },
    };
  }
  return {
    openapi: '3.0.3',
    info: { title, version, description: 'Generated from the route table. Writes go through change requests.' },
    paths,
    components: { securitySchemes: { sessionCookie: { type: 'apiKey', in: 'cookie', name: 'nirapad_session' } } },
  };
}

// Stable error codes: clients branch on `code`, not on the message text.
export const ERROR_CODES = {
  400: 'invalid_request',
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  412: 'precondition_failed',
  422: 'unprocessable',
  426: 'upgrade_required',
  429: 'rate_limited',
};

export function errorCode(status) {
  return ERROR_CODES[status] ?? (status >= 500 ? 'internal_error' : 'error');
}

/**
 * Paging for list routes. Optional `q` filters items whose JSON contains the text (case-insensitive).
 * Without limit or offset the route returns up to `max` items, so existing clients keep working;
 * nextOffset tells a client where the next page starts.
 */
export function paginate(url, items, { max = 500 } = {}) {
  const q = (url?.searchParams?.get('q') ?? '').trim().toLowerCase();
  const filtered = q ? items.filter((it) => JSON.stringify(it).toLowerCase().includes(q)) : items;
  const limitRaw = Number(url?.searchParams?.get('limit'));
  const limit = Math.min(max, Math.max(1, Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : max));
  const offsetRaw = Number(url?.searchParams?.get('offset'));
  const offset = Math.max(0, Number.isFinite(offsetRaw) ? offsetRaw : 0);
  return {
    items: filtered.slice(offset, offset + limit),
    total: filtered.length,
    limit,
    offset,
    nextOffset: offset + limit < filtered.length ? offset + limit : null,
  };
}
