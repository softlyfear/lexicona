/* global publicFiles, version */
const cachePrefix = 'lexicona-shell-'
const cacheName = cachePrefix + version
const spaPaths = new Set(['/', '/training', '/statistics', '/sounds', '/account', '/settings'])
const publicPaths = new Set(publicFiles)

self.addEventListener('install', (event) => {
  // Install the complete release before the worker can control a page.
  event.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName)
      await cache.addAll(
        publicFiles.map(
          (path) => new Request(path, { cache: 'reload', credentials: 'omit', redirect: 'error' }),
        ),
      )
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      const stale = keys.filter((key) => key.startsWith(cachePrefix) && key !== cacheName)
      await Promise.all(stale.map((key) => caches.delete(key)))
      await self.clients.claim()
      if (stale.length === 0) return
      const windows = await self.clients.matchAll({ type: 'window' })
      await Promise.all(
        windows.map(async (client) => {
          try {
            await client.navigate(client.url)
          } catch {
            // The client may be gone or refuse navigation during activation.
          }
        }),
      )
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || request.method !== 'GET') return
  // Only the build allowlist and known SPA navigations use Cache Storage.
  const path = url.pathname.replace(/\/$/, '') || '/'
  const file =
    request.mode === 'navigate' && spaPaths.has(path)
      ? '/index.html'
      : publicPaths.has(url.pathname)
        ? url.pathname
        : null
  if (file) {
    event.respondWith(
      caches
        .open(cacheName)
        .then((cache) => cache.match(file))
        .catch(() => undefined)
        .then((cached) => cached ?? fetch(request)),
    )
  }
})
