/* Service Worker for Trades Mileage Log */
// Bump the version whenever ASSETS_TO_CACHE changes so old caches get removed.
const CACHE_NAME = 'mileage-v2';

// Every file index.html needs to start offline. cache.addAll() fails the whole
// install if any one of these is missing, so keep this list in sync with the
// repo (tests/sw.test.mjs checks it).
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './styles.css',
  './db.js',
  './analytics.js',
  './export.js',
  './app.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];

// 1. Install Event: Cache app shell assets locally
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE);
    }).then(() => self.skipWaiting())
  );
});

// 2. Activate Event: Clean up old caches if version changes
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

// 3. Fetch Event: Stale-while-revalidate.
// Serve from the local cache right away (works offline), and refresh the cached
// copy from the network in the background so edits to the app show up on the
// next load without having to bump CACHE_NAME.
self.addEventListener('fetch', (event) => {
  const request = event.request;

  // Only handle our own GET requests; let the browser deal with anything else.
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) {
    return;
  }

  const isNavigation = request.mode === 'navigate';

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      // Page loads like ./index.html?source=pwa should still hit the cached page.
      const cachedResponse = await cache.match(request, { ignoreSearch: isNavigation });

      // 'no-cache' revalidates with the server instead of reusing the
      // browser's HTTP cache, so the refresh actually picks up new files.
      const networkResponse = fetch(request, { cache: 'no-cache' }).then(async (response) => {
        if (response.ok) {
          await cache.put(request, response.clone());
        }
        return response;
      });

      if (cachedResponse) {
        // Keep the worker alive until the background refresh finishes.
        event.waitUntil(networkResponse.catch(() => {}));
        return cachedResponse;
      }

      try {
        return await networkResponse;
      } catch (error) {
        // Offline and not cached: fall back to the app shell for page loads.
        if (isNavigation) {
          const shell = await cache.match('./index.html');
          if (shell) {
            return shell;
          }
        }
        throw error;
      }
    })
  );
});
