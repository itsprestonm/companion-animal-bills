const CACHE_NAME = "bill-tracker-shell-v5";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css?v=20270101-reference",
  "./app.js?v=20270101-reference",
  "./features.js?v=20270101-reference",
  "./batch3.js?v=20270101-reference",
  "./batch5.js?v=20270101-reference",
  "./reference.js?v=20270101-reference",
  "./data/law_landscape.json",
  "./data/reference_mapping.json",
  "./data/known_allies.json",
  "./manifest.webmanifest",
  "./icons/icon-192.svg",
  "./icons/icon-512.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // Never cache Google Apps Script sync requests
  if (url.origin !== self.location.origin) return;
  // Network-first for encrypted ciphertext data/tracker.enc.json so online users get fresh data
  // and offline users can still unlock the last-loaded encrypted bundle with their password.
  if (url.pathname.endsWith("/data/tracker.enc.json") ||
      /\/data\/(law_landscape|reference_mapping|known_allies)\.json$/.test(url.pathname)) {
    event.respondWith(
      fetch(req).then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone));
        }
        return res;
      }).catch(() => caches.match(req))
    );
    return;
  }
  // Cache-first with background refresh for static shell assets
  event.respondWith(
    caches.match(req).then((cached) => {
      const net = fetch(req).then((res) => {
        if (res && res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone));
        }
        return res;
      }).catch(() => cached);
      return cached || net;
    })
  );
});
