// Cache versioning is automated: the GitHub Pages workflow stamps the commit
// SHA over __SETWISE_BUILD__ before uploading, so every deploy gets a fresh
// cache and no manual version bump can be forgotten. Locally (unstamped) the
// cache is simply "setwise-shell-dev".
const BUILD = "__SETWISE_BUILD__";
const CACHE = "setwise-shell-" + (BUILD.startsWith("__") ? "dev" : BUILD);

// Required shell. cache.addAll() is atomic: if any one of these fails, install
// rejects and the app gets NO offline support at all. Keep this list to files
// that are committed to the repository and therefore always present.
const REQUIRED = ["./app.html", "./styles.css", "./exercise-guide.js", "./i18n-fr.js", "./i18n.js", "./app.js", "./manifest.webmanifest",
  "./assets/fonts/dm-sans-var.woff2", "./assets/fonts/manrope-var.woff2", "./assets/fonts/dm-mono-400.woff2", "./assets/fonts/dm-mono-500.woff2"];

// Optional extras. These are either generated at build time (bundled-guides.js)
// or non-essential (icons), so they are cached individually and allowed to fail
// without taking the whole install down with them.
const OPTIONAL = ["./", "./index.html", "./landing.css", "./landing.js", "./privacy.html", "./terms.html", "./contact.html", "./bundled-guides.js", "./icon.svg", "./icon-192.png", "./apple-touch-icon.png", "./icon-512.png", "./icon-maskable-512.png"];

self.addEventListener("install", event => event.waitUntil(
  caches.open(CACHE).then(cache => cache.addAll(REQUIRED).then(() =>
    Promise.all(OPTIONAL.map(url => cache.add(url).catch(() => {})))
  ))
));
self.addEventListener("activate", event => event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))));
self.addEventListener("fetch", event => {
  if (event.request.method !== "GET") return;
  const requestUrl = new URL(event.request.url);
  if (event.request.headers.has("range") || requestUrl.pathname.toLowerCase().endsWith(".mp4")) return;
  // Guide images under assets/guides/ are not precached. The same-origin runtime
  // caching below stores each one the first time it is viewed, so guides work
  // offline after first view without a 1.7 MB upfront download.
  event.respondWith(caches.match(event.request).then(cached => cached || fetch(event.request).then(response => {
    if (response.ok && new URL(event.request.url).origin === self.location.origin) {
      const copy = response.clone();
      caches.open(CACHE).then(cache => cache.put(event.request, copy));
    }
    return response;
  }).catch(() => caches.match(offlineFallback(event.request, requestUrl)))));
});

// Offline and not cached: a navigation to the app opens the app; a navigation anywhere
// else (e.g. an older install still launching "./") gets the landing page, whose head
// script forwards a returning user straight into the app. Anything that is not a
// navigation falls back to the app shell, as before.
function offlineFallback(request, url) {
  if (request.mode === "navigate" && !/\/app\.html$/.test(url.pathname)) return "./index.html";
  return "./app.html";
}
