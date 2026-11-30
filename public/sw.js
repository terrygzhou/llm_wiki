/* LLM Wiki PWA service worker (EYWA-53 §7/§9).
 *
 * Strategy:
 *  - App shell (navigations): network-first, cache-first fallback to the
 *    cached shell when offline ("Offline — showing cached wiki").
 *  - Static assets (hashed /assets/*, icons, manifest): cache-first.
 *  - Wiki markdown / API GETs: network-first with a 24h opaque cache so the
 *    wiki stays readable offline.
 * No writes are queued in v1 (spec §4: online-first, no offline writes).
 */
const VERSION = "llm-wiki-v1"
const SHELL_CACHE = `${VERSION}-shell`
const RUNTIME_CACHE = `${VERSION}-runtime`
const MARKDOWN_TTL_MS = 24 * 60 * 60 * 1000

const SHELL_URLS = ["/", "/index.html", "/manifest.webmanifest", "/favicon.svg"]

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  )
})

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith("llm-wiki-") && !key.startsWith(VERSION))
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  )
})

function isMarkdownRequest(url) {
  return /\.(md|markdown|mdx)(\?|$)/i.test(url.pathname) || url.pathname.includes("/wiki/")
}

function isStaticAsset(url) {
  return /^\/(assets|icons)\//.test(url.pathname) || url.pathname === "/manifest.webmanifest" || url.pathname === "/favicon.svg"
}

async function cacheWithTtl(cacheName, request, ttlMs) {
  const cache = await caches.open(cacheName)
  const cached = await cache.match(request)
  if (cached) {
    const cachedAt = Number(cached.headers.get("x-cached-at") || 0)
    if (cachedAt && Date.now() - cachedAt < ttlMs) return cached
  }
  try {
    const response = await fetch(request)
    if (response && (response.ok || response.type === "opaque")) {
      const headers = new Headers(response.headers)
      headers.set("x-cached-at", String(Date.now()))
      const copy = new Response(await response.clone().blob(), {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
      await cache.put(request, copy)
      return response
    }
    return response
  } catch (err) {
    if (cached) return cached
    throw err
  }
}

self.addEventListener("fetch", (event) => {
  const { request } = event
  if (request.method !== "GET") return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  // Navigations: network-first, fall back to cached shell.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone()
          caches.open(SHELL_CACHE).then((cache) => cache.put("/index.html", copy))
          return response
        })
        .catch(async () => {
          const cached = await caches.match("/index.html")
          return cached || Response.error()
        })
    )
    return
  }

  // Static assets: cache-first.
  if (isStaticAsset(url)) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            if (response && response.ok) {
              const copy = response.clone()
              caches.open(RUNTIME_CACHE).then((cache) => cache.put(request, copy))
            }
            return response
          })
      )
    )
    return
  }

  // Wiki markdown / API GETs: network-first with 24h TTL.
  if (isMarkdownRequest(url)) {
    event.respondWith(cacheWithTtl(RUNTIME_CACHE, request, MARKDOWN_TTL_MS))
    return
  }

  // Everything else: network-first, no caching.
  event.respondWith(fetch(request))
})
