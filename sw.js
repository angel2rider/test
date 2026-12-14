/**
 * Pichost Service Worker
 * Caches static frontend assets — uses Network-First for shell assets to ensure instant deployment updates.
 */
const CACHE_NAME = 'pichost-static-v14';

const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.json'
];

self.addEventListener('install', function(event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function(cache) {
      return cache.addAll(PRECACHE_URLS);
    }).then(function() {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function(event) {
  event.waitUntil(
    caches.keys().then(function(cacheNames) {
      return Promise.all(
        cacheNames.filter(function(name) {
          return name !== CACHE_NAME;
        }).map(function(name) {
          return caches.delete(name);
        })
      );
    }).then(function() {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function(event) {
  var url = new URL(event.request.url);

  // Only handle same-origin requests
  if (url.origin !== self.location.origin) return;

  // Never intercept API routes or media proxying. /view/ and /thumb/ were missing here,
  // so their responses could be served from the static-asset cache, handing back a stale
  // page or an image for a media item that had since changed.
  if (url.pathname.startsWith('/api') || url.pathname === '/login' || url.pathname === '/logout' ||
      url.pathname === '/register' || url.pathname === '/google-login' || url.pathname === '/me' ||
      url.pathname === '/list' || url.pathname.startsWith('/raw/') ||
      url.pathname.startsWith('/delete/') || url.pathname.startsWith('/download/') ||
      url.pathname.startsWith('/thumb/') || url.pathname.startsWith('/view/') ||
      url.pathname.startsWith('/upload') || url.pathname === '/rename' ||
      url.pathname === '/preferences') {
    return;
  }

  // Network-first for static shell assets (index.html, manifest.json)
  event.respondWith(
    fetch(event.request).then(function(response) {
      if (response && response.status === 200) {
        var clone = response.clone();
        caches.open(CACHE_NAME).then(function(cache) {
          cache.put(event.request, clone);
        });
      }
      return response;
    }).catch(function() {
      return caches.match(event.request);
    })
  );
});
