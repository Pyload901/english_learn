// The app needs the network for everything it does (accounts, the live voice
// session), so nothing of it is kept for offline use. This worker only makes
// sure that opening the installed app without a connection shows a page of our
// own instead of the browser's error.
const CACHE = 'offline-v2';
const OFFLINE = '/offline';
// What the offline page is drawn with.
const LOOK = ['/style.css', '/theme.js', '/fonts/Figtree-Variable.woff2', '/fonts/Gabarito-Variable.woff2'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll([OFFLINE, ...LOOK])));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  // The stylesheet, theme and fonts come from the network when there is one, so a new
  // version is never held back; the kept copies are only for the offline page.
  if (request.method === 'GET' && LOOK.includes(new URL(request.url).pathname)) {
    return event.respondWith(fetch(request).catch(async () => (await caches.match(request)) || Response.error()));
  }
  if (request.mode !== 'navigate') return; // everything else goes to the network as usual
  event.respondWith(fetch(request).catch(async () => {
    const cache = await caches.open(CACHE);
    return (await cache.match(OFFLINE)) || Response.error();
  }));
});
