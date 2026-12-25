/*
 * Offline support for the store (service worker).
 * The build fills in __VERSION__, __BASE__ and __PRECACHE__ (see serviceWorkerPlugin in vite.config.ts).
 *
 * Rules:
 *  - Pages: network first, so prices stay current whenever the connection works. If the network fails,
 *    or takes longer than NAV_TIMEOUT_MS on a weak connection, the last saved copy is shown and marked
 *    with data-saved-copy so the store can tell the shopper that prices may have changed.
 *  - Built files under assets/ have unique names: cache first.
 *  - Product photos and brand images: show the saved copy, refresh it in the background.
 *
 * Emergency stop: publish a sw.js that only calls self.registration.unregister().
 */
const VERSION = "44fd1f4936c9";
const BASE = "/DXN/";
const PRECACHE = ["/DXN/index.html","/DXN/brand/aos-emblem-transparent.svg","/DXN/assets/index-DV0W5t1-.js","/DXN/assets/index-eQoCwDYE.css"];

const SHELL_CACHE = `sas-shell-${VERSION}`;
const MEDIA_CACHE = 'sas-media';
const SHELL_KEY = `${BASE}index.html`;
const NAV_TIMEOUT_MS = 7000;
// Module scripts are requested with an Origin header, and some servers answer with `Vary: Origin`;
// the saved copy is the same file either way.
const MATCH = { ignoreVary: true };

const inScope = (url) => url.origin === self.location.origin && url.pathname.startsWith(BASE);
const isAsset = (url) => url.pathname.startsWith(`${BASE}assets/`);
const isMedia = (url) => url.pathname.startsWith(`${BASE}products/`) || url.pathname.startsWith(`${BASE}brand/`);

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      await cache.addAll(PRECACHE);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n.startsWith('sas-shell-') && n !== SHELL_CACHE).map((n) => caches.delete(n)));
      await self.clients.claim();
    })(),
  );
});

/** The page sends the files it loaded before this worker took control, so they work offline too. */
self.addEventListener('message', (event) => {
  if (event.data?.type !== 'cache-urls' || !Array.isArray(event.data.urls)) return;
  event.waitUntil(
    (async () => {
      for (const href of event.data.urls.slice(0, 200)) {
        let url;
        try {
          url = new URL(href);
        } catch {
          continue;
        }
        if (!inScope(url) || !(isAsset(url) || isMedia(url))) continue;
        const cache = await caches.open(isMedia(url) ? MEDIA_CACHE : SHELL_CACHE);
        if (await cache.match(url.href, MATCH)) continue;
        try {
          const res = await fetch(url.href);
          if (res.ok) await cache.put(url.href, res);
        } catch {
          // Offline right now: it will be cached on the next visit.
        }
      }
    })(),
  );
});

async function savedPage() {
  const cache = await caches.open(SHELL_CACHE);
  const res = (await cache.match(SHELL_KEY, MATCH)) ?? (await caches.match(SHELL_KEY, MATCH));
  if (!res) return null;
  const html = (await res.text()).replace('<html', '<html data-saved-copy="1"');
  return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

async function handleNavigation(request) {
  const network = (async () => {
    const res = await fetch(request);
    // GitHub Pages answers shared product links with 404.html, which is the same app page.
    if ((res.headers.get('content-type') ?? '').includes('text/html')) {
      const html = await res.clone().text();
      const cache = await caches.open(SHELL_CACHE);
      await cache.put(SHELL_KEY, new Response(html, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
    }
    return res;
  })();
  const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), NAV_TIMEOUT_MS));
  try {
    const first = await Promise.race([network, timeout]);
    if (first !== 'timeout') return first;
    const saved = await savedPage();
    if (saved) {
      network.catch(() => {}); // keep updating the saved copy in the background
      return saved;
    }
    return await network;
  } catch {
    return (await savedPage()) ?? Response.error();
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, MATCH);
  if (hit) return hit;
  const res = await fetch(request);
  if (res.ok) await cache.put(request, res.clone());
  return res;
}

async function savedThenRefresh(request, event) {
  const cache = await caches.open(MEDIA_CACHE);
  const hit = await cache.match(request, MATCH);
  const refresh = fetch(request)
    .then(async (res) => {
      if (res.ok) await cache.put(request, res.clone());
      return res;
    })
    .catch(() => null);
  if (hit) {
    event.waitUntil(refresh);
    return hit;
  }
  return (await refresh) ?? Response.error();
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (!inScope(url)) return;
  if (url.pathname === `${BASE}sw.js`) return;
  if (request.mode === 'navigate') event.respondWith(handleNavigation(request));
  else if (isAsset(url)) event.respondWith(cacheFirst(request, SHELL_CACHE));
  else if (isMedia(url)) event.respondWith(savedThenRefresh(request, event));
});
