/* YoTV service worker.
 *
 * One job: the iptv-org catalogue JSON (channels/streams/logos and
 * friends, about 2.6 MB) carries only a 10 minute upstream cache, so
 * every visit used to re-download and re-parse all of it before the
 * first paint. Here it is stale-while-revalidate with a 6 hour trust
 * window: fresh cache is served instantly, stale cache is served
 * instantly too while a background fetch refreshes it for next time,
 * and a cold first visit populates the cache as it downloads.
 *
 * Bump CACHE_VERSION to invalidate everything (old caches are deleted
 * on activate). App assets are deliberately not cached here: hashed
 * JS/CSS plus a stale index.html is how users get pinned to old
 * deploys, and GitHub Pages serves those with short cache headers.
 */
const CACHE_VERSION = 'yotv-api-v1';
const TRUST_MS = 6 * 60 * 60 * 1000;
const API_ORIGIN = 'https://iptv-org.github.io';
const CACHED_AT_HEADER = 'x-yotv-cached-at';

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key !== CACHE_VERSION).map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

function stampedResponse(response) {
  const headers = new Headers(response.headers);
  headers.set(CACHED_AT_HEADER, String(Date.now()));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== API_ORIGIN || !url.pathname.startsWith('/api/')) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_VERSION);
      const cached = await cache.match(request);

      const network = fetch(request)
        .then((response) => {
          if (response.ok) {
            cache.put(request, stampedResponse(response.clone())).catch(() => {});
          }
          return response;
        })
        .catch(() => null);

      if (cached) {
        const cachedAt = Number(cached.headers.get(CACHED_AT_HEADER) || 0);
        if (Date.now() - cachedAt >= TRUST_MS) {
          // Serve stale now, refresh in the background for next visit.
          event.waitUntil(network);
        }
        return cached;
      }

      const fresh = await network;
      return fresh || Response.error();
    })()
  );
});
