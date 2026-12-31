const CACHE_NAME = 'amerikano-assets-v3';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

const ASSET_EXT_RE = /\.(glb|hdr|jpg|jpeg|png|webp|svg|js|css|bin|woff2)$/i;

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never intercept Vite dev paths
  if (
    url.pathname.includes('/@vite') ||
    url.pathname.includes('/src/') ||
    url.pathname.includes('/node_modules/')
  ) {
    return;
  }

  // Network-first for HTML navigations, manifest, and service worker itself
  const isNetworkFirst =
    req.mode === 'navigate' ||
    url.pathname.endsWith('.html') ||
    url.pathname.endsWith('/manifest.webmanifest') ||
    url.pathname.endsWith('/sw.js') ||
    url.pathname.endsWith('/1') ||
    url.pathname.endsWith('/1/');

  if (isNetworkFirst) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req)),
    );
    return;
  }

  // Cache-first for heavy 3D assets, textures, portraits, icons, and hashed JS/CSS chunks
  const isCacheableAsset =
    (url.pathname.includes('/models/') ||
      url.pathname.includes('/assets/') ||
      url.pathname.includes('/icons/')) &&
    ASSET_EXT_RE.test(url.pathname);

  if (isCacheableAsset) {
    event.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res && res.status === 200) {
              cache.put(req, res.clone()).catch(() => {});
            }
            return res;
          });
        }),
      ),
    );
  }
});
