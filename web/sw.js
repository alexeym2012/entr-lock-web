// Keeps the whole site in the browser, so it opens with no internet. Files come from the saved copy first:
// a slow or dead connection never holds the page up. A new version is saved as a whole in the background.

// Bump together with APP_VERSION in app.js: that's what makes browsers save the new files.
const VERSION = "1.0.6";
const PREFIX = "entr-lock-";
const CACHE = PREFIX + VERSION;
const FILES = [
  "./", "app.js", "entr.js", "i18n.js", "manifest.webmanifest",
  "icon.svg", "icon-180.png", "icon-192.png", "icon-512.png",
  "help.html", "help-ru.html", "help-he.html", "help.css",
];

async function save() {
  const cache = await caches.open(CACHE);
  // All or nothing: if one file fails, this version isn't installed and the previous one stays in use.
  await Promise.all(FILES.map(async (file) => {
    // ?v= and "reload" get past copies of the previous version kept by GitHub Pages and the browser.
    const response = await fetch(`${file}?v=${VERSION}`, { cache: "reload" });
    if (!response.ok) throw new Error(`${file}: HTTP ${response.status}`);
    await cache.put(file, response);
  }));
}

async function removeOld() {
  const names = await caches.keys();
  await Promise.all(names.filter((name) => name.startsWith(PREFIX) && name !== CACHE).map((name) => caches.delete(name)));
}

async function respond(request) {
  const url = new URL(request.url);
  if (url.pathname.endsWith("/index.html")) url.pathname = url.pathname.slice(0, -"index.html".length);
  const cache = await caches.open(CACHE);
  // The address may carry ?demo, ?lang= or ?v=: the file is the same.
  return (await cache.match(url.href, { ignoreSearch: true })) ?? fetch(request);
}

self.addEventListener("install", (event) => event.waitUntil(save()));
self.addEventListener("activate", (event) => event.waitUntil(removeOld()));
self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method === "GET" && request.url.startsWith(self.registration.scope)) event.respondWith(respond(request));
});
// A new version waits until the open pages are closed, or until "Update" is tapped, so a page never mixes two versions.
self.addEventListener("message", (event) => {
  if (event.data === "update") self.skipWaiting();
});
