/* hermes-lan-chat service worker — PWA shell + web push (mirrors the
 * tapo-viewer PWA pattern, 11-15).
 * Hard rule: NEVER touches /api, /ws, /gate, voice paths — every byte of
 * session/voice/auth traffic stays network-direct. Only the static shell is
 * cached; navigations are network-first with a cached-index offline fallback.
 * v2 adds push + notificationclick + SKIP_WAITING. */
const CACHE = 'hermes-chat-v2';
const SHELL_URLS = [
  '/',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
  '/vendor/marked.min.js',
  '/vendor/highlight.min.js',
  '/vendor/hljs.css',
];
const OFFLINE_HTML = '<!doctype html><html><head><meta charset="utf-8">'
  + '<meta name="viewport" content="width=device-width,initial-scale=1">'
  + '<title>Hermes Chat</title></head><body style="background:#0b0e14;color:#e6edf6;'
  + 'font-family:system-ui,sans-serif;padding:24px"><p>\u26a0\ufe0f Offline — the chat '
  + 'server is not reachable from here.</p></body></html>';

const LIVE_PREFIXES = ['/api', '/ws', '/gate'];
function swRouteKind(pathname, mode) {
  const p = String(pathname || '/');
  if (p === '/sw.js') return 'passthrough';            // never serve the SW from cache
  if (LIVE_PREFIXES.some((x) => p === x || p.startsWith(x))) return 'passthrough';
  if (mode === 'navigate') return 'navigation';
  if (SHELL_URLS.includes(p)) return 'shell';
  return 'passthrough';
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.all(SHELL_URLS.map((u) => c.add(u).catch(() => {})));  // best effort
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) { try { await caches.delete(k); } catch (_) {} }
    await self.clients.claim();
  })());
});
self.addEventListener('message', (e) => { if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting(); });

async function swHandleFetch(request) {
  if (request.method !== 'GET') return fetch(request);
  let url; try { url = new URL(request.url); } catch { return fetch(request); }
  if (url.origin !== self.location.origin) return fetch(request);
  const kind = swRouteKind(url.pathname, request.mode);
  if (kind === 'passthrough') return fetch(request);
  if (kind === 'navigation') {
    try {
      const res = await fetch(request);
      if (res && res.ok) { const c = await caches.open(CACHE); try { await c.put('/', res.clone()); } catch (_) {} }
      return res;
    } catch {
      const c = await caches.open(CACHE);
      return (await c.match('/')) || new Response(OFFLINE_HTML, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
  }
  // shell: cache-first, network fills misses
  const c = await caches.open(CACHE);
  const hit = (await c.match(request.url)) || (await c.match(url.pathname));
  if (hit) return hit;
  const res = await fetch(request);
  if (res && res.ok) { try { await c.put(request.url, res.clone()); } catch (_) {} }
  return res;
}
self.addEventListener('fetch', (e) => { e.respondWith(swHandleFetch(e.request).catch(() => fetch(e.request))); });

/* ---------------- web push ----------------
 * Server payload: {title, body, url, tag}. tag = session id so a newer reply
 * in the same chat REPLACES the older notification instead of stacking.
 * iOS ignores image/actions; nothing here relies on them. */
self.addEventListener('push', (e) => {
  let p = {};
  try { p = e.data ? e.data.json() : {}; } catch { p = {}; }
  const opts = {
    body: String(p.body || ''),
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: String(p.tag || 'hermes'),
    renotify: true,
    data: { url: p.url || '/' },
  };
  e.waitUntil(Promise.resolve()
    .then(() => self.registration.showNotification(String(p.title || 'Hermes'), opts))
    .catch(() => {}));   // permission revoked mid-flight: stay silent
});

self.addEventListener('notificationclick', (e) => {
  try { e.notification.close(); } catch (_) {}
  const url = String((e.notification && e.notification.data && e.notification.data.url) || '/');
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of (wins || [])) {
      if (!('focus' in c)) continue;
      try { if (c.navigate) await c.navigate(url); } catch (_) { /* opaque origin */ }
      return c.focus().catch(() => c);
    }
    return self.clients.openWindow(url);
  })());
});
