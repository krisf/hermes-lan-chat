/* hermes-lan-chat service worker — shell cache so an installed PWA opens
 * instantly and calls survive backgrounding on iOS home-screen builds.
 * NEVER touches /api or /ws: every byte of voice/session traffic stays
 * network-direct. Network-first for everything else. */
const CACHE = 'hermes-chat-v1';
self.addEventListener('install', (e) => self.skipWaiting());
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== self.location.origin) return;
  if (u.pathname.startsWith('/api') || u.pathname === '/ws') return;
  e.respondWith(
    fetch(e.request).then((r) => {
      if (r.ok) { const cp = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, cp)); }
      return r;
    }).catch(() => caches.match(e.request))
  );
});
