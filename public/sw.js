/* sample_setu service worker — true offline reload support.
   Cache-first for same-origin GETs; precaches the app shell so a PHC device
   reloads and operates fully with the network OFF after the first visit.
   FIX (offline-reload race): non-navigation asset requests NEVER fall back to
   index.html — serving HTML for a .js/.css request breaks module loading
   (MIME mismatch) intermittently when an asset is not yet cached. Only
   navigations may fall back to the cached shell. */
const CACHE = 'sample_setu-v2';
const PRECACHE = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;
  const isNavigation = request.mode === 'navigate';
  e.respondWith(
    caches.match(request).then(cached => {
      const network = fetch(request).then(resp => {
        if (resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE).then(c => c.put(request, copy));
        }
        return resp;
      }).catch(() => null);
      if (isNavigation) {
        // Shell only as fallback for documents — never for assets.
        return network.then(resp => resp || caches.match('/index.html'));
      }
      // Assets: cache or network; on a miss offline, fail AS THE ASSET (browser
      // handles it) — never substitute index.html.
      return cached || network;
    })
  );
});
