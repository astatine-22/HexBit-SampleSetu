/* sample_setu service worker — true offline reload support.
   Cache-first for same-origin GETs; precaches the app shell so a PHC device
   reloads and operates fully with the network OFF after the first visit. */
const CACHE = 'sample_setu-v1';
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
  e.respondWith(
    caches.match(request).then(cached => {
      const network = fetch(request).then(resp => {
        if (resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE).then(c => c.put(request, copy));
        }
        return resp;
      }).catch(() => null);
      // Navigations: cached shell wins offline; otherwise fresh network copy.
      if (request.mode === 'navigate') {
        return network.then(resp => resp || caches.match('/index.html'));
      }
      return cached || network.then(resp => resp || caches.match('/index.html'));
    })
  );
});
