// Kerala Near Me service worker (v3.12, P1 offline + P6 map tiles).
// - App shell and JSON: network first (4 s timeout), cached copy when offline or slow.
// - Cache keys ignore the query string, so ?v= (self-updater) and ?t= never create extra entries.
// - Requests made with cache:"no-store" (checkUpdate) always go to the network and are never cached.
// - Icons/photos: cache first, at most 400 entries. OSM tiles: cache first, at most 120.
// - Kill switch: open the app with ?sw=off (the page also unregisters and clears nearme-* caches).
const SW_VER = "2026-12-31-v6.7";
const APP_CACHE = "nearme-app-" + SW_VER;
const ASSET_CACHE = "nearme-assets-v1";
const TILE_CACHE = "nearme-tiles-v1";
const MAX_ASSETS = 400;
const MAX_TILES = 120;
const NET_TIMEOUT_MS = 4000;

const CORE_URLS = ["./", "./index.html", "./places.json", "./photos_index.json", "./menus.json", "./words.json", "./extra.json", "./manifest.json", "./icons/icon-192.png", "./icons/icon-512.png", "./fonts/anek-latin.woff2", "./fonts/anek-latin-ext.woff2"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(APP_CACHE)
      .then((cache) => Promise.allSettled(CORE_URLS.map((u) => cache.add(new Request(u, { cache: "reload" })))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("nearme-app-") && k !== APP_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function killAll() {
  return caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith("nearme-")).map((k) => caches.delete(k))))
    .then(() => self.registration.unregister());
}

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SW_KILL") event.waitUntil(killAll());
});

// Same path without the query string: one cache entry per file.
function cacheKey(url) {
  return url.origin + url.pathname;
}

async function trimCache(cacheName, maxItems) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length > maxItems) await Promise.all(keys.slice(0, keys.length - maxItems).map((k) => cache.delete(k)));
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

async function cacheFirst(req, cacheName, maxItems) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req, { ignoreSearch: true });
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res && res.ok) {
      await cache.put(cacheKey(new URL(req.url)), res.clone());
      trimCache(cacheName, maxItems);
    }
    return res;
  } catch (_) {
    return new Response("", { status: 503, statusText: "Offline" });
  }
}

async function networkFirst(req, url) {
  const cache = await caches.open(APP_CACHE);
  const key = cacheKey(url);
  const isShell = req.mode === "navigate" || url.pathname.endsWith("/") || url.pathname.endsWith("/index.html");
  const fallback = async () =>
    (await cache.match(key)) ||
    (await caches.match(req, { ignoreSearch: true })) ||
    (isShell ? (await cache.match(new URL("./index.html", self.registration.scope).href)) || (await cache.match(self.registration.scope)) : undefined) ||
    new Response("", { status: 503, statusText: "Offline" });
  const net = fetch(req).then((res) => {
    if (res && res.ok && res.type === "basic") cache.put(key, res.clone());
    return res;
  });
  try {
    return await withTimeout(net, NET_TIMEOUT_MS);
  } catch (_) {
    const cached = await fallback();
    if (cached.status !== 503) return cached;
    try { return await net; } catch (__) { return cached; }  // slow but online: wait for the network
  }
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin && url.searchParams.get("sw") === "off") {
    event.respondWith(killAll().then(() => fetch(req)));
    return;
  }
  if (url.hostname.endsWith("tile.openstreetmap.org")) {
    event.respondWith(cacheFirst(req, TILE_CACHE, MAX_TILES));
    return;
  }
  if (url.origin !== self.location.origin) return;            // weather APIs, Apps Script, Gemini: untouched
  if (req.cache === "no-store") return;                       // checkUpdate(): always live, never cached
  if (url.pathname.includes("/icons/") || url.pathname.includes("/photos/") || url.pathname.includes("/cards/")) {
    event.respondWith(cacheFirst(req, ASSET_CACHE, MAX_ASSETS));
    return;
  }
  event.respondWith(networkFirst(req, url));
});
