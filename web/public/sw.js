// Service worker do SAMFLIX: shell offline e cache de assets estáticos.
// Nunca armazena /api/* (sessão, catálogo privado e streams) nem requisições não-GET.
const VERSION = "v2";
const MAX_ASSETS = 80;
const SHELL_CACHE = `samflix-shell-${VERSION}`;
const ASSET_CACHE = `samflix-assets-${VERSION}`;
const SHELL_ASSETS = [
  "/",
  "/index.html",
  "/logo.svg",
  "/icon.svg",
  "/site.webmanifest",
  "/fonts/inter-latin.woff2",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => Promise.allSettled(SHELL_ASSETS.map((url) => cache.add(url))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("samflix-") && !key.endsWith(VERSION))
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  // Cross-origin (imagens TMDB/Fanart, fontes do sistema) e API ficam com a rede.
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/sw.js") return;
  // Nunca intercepta vídeos MP4 nem requisições Range (206 Partial Content quebra no Safari/iOS).
  if (request.headers.has("range") || url.pathname.endsWith(".mp4")) return;

  // Navegações: rede primeiro; offline cai para o shell em cache.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put("/", copy));
          }
          return response;
        })
        .catch(() =>
          caches.match(request).then((hit) => hit || caches.match("/") || caches.match("/index.html")),
        ),
    );
    return;
  }

  // Assets com hash do Vite e fontes locais: cache primeiro.
  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/fonts/")) {
    event.respondWith(
      caches.match(request).then(
        (hit) =>
          hit ||
          fetch(request).then((response) => {
            // O fallback SPA responde 200 com HTML para arquivos ausentes: nunca cachear como asset.
            const isHtml = (response.headers.get("content-type") || "").includes("text/html");
            if (response.ok && !isHtml) {
              const copy = response.clone();
              event.waitUntil(
                caches.open(ASSET_CACHE).then(async (cache) => {
                  await cache.put(request, copy);
                  const keys = await cache.keys();
                  await Promise.all(keys.slice(0, -MAX_ASSETS).map((key) => cache.delete(key)));
                }),
              );
            }
            return response;
          }),
      ),
    );
    return;
  }

  // Demais arquivos estáticos do mesmo domínio: stale-while-revalidate.
  event.respondWith(
    caches.match(request).then((hit) => {
      const network = fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(SHELL_CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => hit);
      return hit || network;
    }),
  );
});
