// The playground's service worker: keeps the built app shell so the pages open with no network.
// The build (see precacheServiceWorker in vite.config.ts) puts `BUILD_ID` and `PRECACHE` in front of this
// file: the id changes with the build, and PRECACHE lists every built file as a path relative to the scope.
//
// - Listed HTML pages: network first, so a reload gets the newest page; the copy saved at install is used
//   when the network fails. A fetched page is never saved: install stores each build's pages and assets
//   together, and a new page saved beside old assets would open blank offline.
// - Other listed files (hashed scripts, styles): cache first.
// - Everything else is left to the browser and never stored: other origins, non-GET requests, WebSockets
//   (the collaboration socket is not a fetch at all), API responses (/unfurl, /image, ...) and uploads.

const cachePrefix = "molat-playground-";
const cacheName = `${cachePrefix}${BUILD_ID}`;
const scope = new URL(self.registration.scope);

/** The cache key (an absolute URL) of each listed file, by the path it is requested at. */
const shellKeys = new Map();
for (const file of PRECACHE) {
  const key = new URL(file, scope);
  shellKeys.set(key.pathname, key.href);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      .then((cache) => cache.addAll([...shellKeys.values()].map((href) => new Request(href, { cache: "reload" }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((name) => name.startsWith(cachePrefix) && name !== cacheName).map((name) => caches.delete(name))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname.endsWith("/") ? `${url.pathname}index.html` : url.pathname;
  const key = shellKeys.get(path);
  if (key === undefined) return;
  event.respondWith(path.endsWith(".html") ? networkFirst(key, request) : cacheFirst(key, request));
});

async function networkFirst(key, request) {
  const cache = await caches.open(cacheName);
  try {
    return await fetch(request);
  } catch (error) {
    const cached = await cache.match(key);
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(key, request) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(key);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) await cache.put(key, response.clone());
  return response;
}
