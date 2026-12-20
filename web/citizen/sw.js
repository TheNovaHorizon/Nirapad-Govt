// NIRAPAD citizen service worker. Build __BUILD_ID__ (filled in by the server).
// The shell is served network-first, so a new build is used as soon as the device is online; if the network is slow or
// absent, the last cached copy is used. Data is never cached: API responses bypass this worker entirely.
const BUILD = '__BUILD_ID__';
const CACHE_PREFIX = 'nirapad-citizen-shell-';
const CACHE = CACHE_PREFIX + BUILD;
const SHELL = __SHELL__;
const NETWORK_TIMEOUT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(SHELL.map(async (url) => {
      try {
        const res = await fetch(url, { credentials: 'same-origin', cache: 'no-cache' });
        if (res.ok && !res.redirected) await cache.put(url, res);
      } catch { /* offline during install: the shell is cached on the next visit */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    await Promise.all((await caches.keys()).filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout')), ms);
  promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || !SHELL.includes(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await withTimeout(fetch(event.request, { cache: 'no-cache' }), NETWORK_TIMEOUT_MS);
      if (res.ok && !res.redirected) cache.put(event.request, res.clone());
      return res;
    } catch {
      const hit = await cache.match(event.request);
      if (hit) return hit;
      return Response.error();
    }
  })());
});
