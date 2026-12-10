import { isDashUrl, isYouTubeUrl } from './streamUtils';

export type StreamHealthStatus = 'ok' | 'dead';

export interface StreamHealth {
  status: StreamHealthStatus;
  /** Milliseconds the manifest took to answer, 0 when measured by playback error. */
  latencyMs: number;
  checkedAt: number;
}

/**
 * How long a verdict is trusted. Working streams are stable for hours,
 * dead ones come back often (server reboot, token rotation), so they
 * get rechecked much sooner. Playback success/failure always overwrites.
 */
export const OK_TTL_MS = 6 * 60 * 60 * 1000;
export const DEAD_TTL_MS = 30 * 60 * 1000;

const CACHE_KEY = 'yotv-stream-health-v1';
const MAX_CACHE_ENTRIES = 6000;
const PROBE_TIMEOUT_MS = 3500;
const HOST_DEAD_AFTER_FAILURES = 3;
const HOST_DEAD_MS = 60 * 1000;

export function isFreshHealth(
  health: StreamHealth | undefined,
  now = Date.now()
): health is StreamHealth {
  if (!health) return false;
  const ttl = health.status === 'ok' ? OK_TTL_MS : DEAD_TTL_MS;
  return now - health.checkedAt < ttl;
}

/** Health of one URL if a fresh verdict exists, otherwise undefined (unknown). */
export function freshHealth(
  cache: Map<string, StreamHealth>,
  url: string,
  now = Date.now()
): StreamHealth | undefined {
  const health = cache.get(url);
  return isFreshHealth(health, now) ? health : undefined;
}

export function loadHealthCache(): Map<string, StreamHealth> {
  const cache = new Map<string, StreamHealth>();
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return cache;
    const parsed = JSON.parse(raw) as Record<string, StreamHealth>;
    const now = Date.now();
    for (const [url, health] of Object.entries(parsed)) {
      if (health && isFreshHealth(health, now)) cache.set(url, health);
    }
  } catch {
    // Corrupt or unavailable storage: start empty, probing still works.
  }
  return cache;
}

export function saveHealthCache(cache: Map<string, StreamHealth>): void {
  try {
    let entries = [...cache.entries()];
    if (entries.length > MAX_CACHE_ENTRIES) {
      entries = entries
        .sort((a, b) => b[1].checkedAt - a[1].checkedAt)
        .slice(0, MAX_CACHE_ENTRIES);
    }
    localStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Storage full or blocked: health stays in memory for this session.
  }
}

// Dead-host shortcut, in memory only. IPTV catalogues list many channels
// per dead server; after 3 failures on one host we stop paying the full
// probe timeout for every sibling URL. HTTP errors (404 etc.) do not
// count: a bad path on a shared CDN must not condemn the whole host.
const hostFailures = new Map<string, number>();
const hostDeadUntil = new Map<string, number>();

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export interface ProbeResult {
  status: StreamHealthStatus;
  latencyMs: number;
}

/**
 * Probes one HLS/DASH manifest the way the player will fetch it: a GET
 * capped at 3.5s, reading only the first chunk, then checking the body
 * really is a playlist (#EXTM3U / <MPD). No segments are downloaded.
 *
 * A CORS or network failure counts as dead on purpose: HLS.js fetches
 * with the same browser rules, so a manifest the probe cannot read is
 * a manifest the player cannot play either. YouTube is never probed
 * (embeds cannot be checked this way); playback decides for those.
 */
export async function probeStreamUrl(
  url: string,
  timeoutMs = PROBE_TIMEOUT_MS
): Promise<ProbeResult> {
  if (!url || isYouTubeUrl(url)) return { status: 'ok', latencyMs: 0 };

  const host = hostOf(url);
  if ((hostDeadUntil.get(host) ?? 0) > Date.now()) {
    return { status: 'dead', latencyMs: 0 };
  }

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const start = performance.now();

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      credentials: 'omit',
      redirect: 'follow',
      headers: { Range: 'bytes=0-2047' },
    });
    if (!response.ok) {
      // A real HTTP answer is the server speaking: not a host failure.
      return { status: 'dead', latencyMs: performance.now() - start };
    }

    let head = '';
    if (response.body) {
      const reader = response.body.getReader();
      const chunk = await reader.read();
      if (chunk.value) {
        head = new TextDecoder().decode(chunk.value).slice(0, 2048);
      }
      reader.cancel().catch(() => {});
    } else {
      head = (await response.text()).slice(0, 2048);
    }

    const body = head.replace(/^\uFEFF\s*/, '').toLowerCase();
    const looksRight = isDashUrl(url)
      ? body.includes('<mpd')
      : body.includes('#extm3u');
    if (!looksRight) {
      return { status: 'dead', latencyMs: performance.now() - start };
    }

    hostFailures.delete(host);
    return { status: 'ok', latencyMs: performance.now() - start };
  } catch {
    const failures = (hostFailures.get(host) ?? 0) + 1;
    hostFailures.set(host, failures);
    if (failures >= HOST_DEAD_AFTER_FAILURES) {
      hostDeadUntil.set(host, Date.now() + HOST_DEAD_MS);
    }
    return { status: 'dead', latencyMs: performance.now() - start };
  } finally {
    window.clearTimeout(timer);
    controller.abort();
  }
}
