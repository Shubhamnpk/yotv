import type { Channel, Stream } from './types';

// Optional JioTV Go source (https://github.com/JioTV-Go/jiotv_go).
// JioTV Go is a separate server the user runs (default http://localhost:5001,
// needs their own Jio number + OTP login there). It sends CORS "*", so YoTV
// can fetch its playlist directly, no proxy needed.
//
// Enable by setting VITE_JIOTV_BASE_URL (e.g. http://localhost:5001) in
// .env.local. In dev it defaults to http://localhost:5001. In production it
// stays off unless the env var is set, because an https page cannot fetch
// an http://localhost server (mixed content): point it at an https URL
// that proxies to the JioTV Go server instead.
export const JIOTV_BASE_URL: string =
  (import.meta.env.VITE_JIOTV_BASE_URL as string | undefined)?.replace(/\/+$/, '') ||
  (import.meta.env.DEV ? 'http://localhost:5001' : '');

// JioTV genre names (tvg-type) mapped to iptv-org category ids used by YoTV.
const GENRE_TO_CATEGORY: Record<string, string> = {
  Entertainment: 'entertainment',
  Movies: 'movies',
  Kids: 'kids',
  Sports: 'sports',
  Lifestyle: 'lifestyle',
  Infotainment: 'documentary',
  News: 'news',
  Music: 'music',
  Devotional: 'religious',
  Business: 'business',
  Educational: 'education',
  Shopping: 'shop',
  JioDarshan: 'religious',
};

// JioTV language names (tvg-language) mapped to iptv-org language codes.
const LANGUAGE_TO_CODE: Record<string, string> = {
  Hindi: 'hi',
  Marathi: 'mr',
  Punjabi: 'pa',
  Urdu: 'ur',
  Bengali: 'bn',
  English: 'en',
  Malayalam: 'ml',
  Tamil: 'ta',
  Gujarati: 'gu',
  Odia: 'or',
  Telugu: 'te',
  Bhojpuri: 'bh',
  Kannada: 'kn',
  Assamese: 'as',
  Nepali: 'ne',
  French: 'fr',
};

function parseAttrs(line: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of line.matchAll(/([\w-]+)="([^"]*)"/g)) {
    attrs[match[1]] = match[2];
  }
  return attrs;
}

// Keep only path + query from a playlist URL and rebase it onto the
// configured base, so logos/streams still work behind a proxy host.
function rebaseUrl(raw: string, base: string): string {
  try {
    const url = new URL(raw, base);
    return `${base}${url.pathname}${url.search}`;
  } catch {
    return raw;
  }
}

export function parseJiotvPlaylist(text: string, base: string): { channels: Channel[]; streams: Stream[] } {
  const channels: Channel[] = [];
  const streams: Stream[] = [];
  const seen = new Set<string>();

  let pending: { attrs: Record<string, string>; name: string; licenseUrl?: string } | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF')) {
      const attrs = parseAttrs(line);
      const name = line.slice(line.lastIndexOf(',') + 1).trim() || attrs['tvg-name'] || '';
      pending = { attrs, name };
      continue;
    }

    // DRM lines look like:
    // #KODIPROP:inputstream.adaptive.license_key=http://host/live/key/123
    if (line.startsWith('#KODIPROP') && pending) {
      const match = line.match(/license_key=(\S+)/);
      if (match) pending.licenseUrl = rebaseUrl(match[1], base);
      continue;
    }

    if (line.startsWith('#') || !pending) continue;

    const { attrs, name, licenseUrl } = pending;
    pending = null;

    const jioId = attrs['tvg-id'];
    if (!jioId || !name || seen.has(jioId)) continue;
    seen.add(jioId);

    const category = GENRE_TO_CATEGORY[attrs['tvg-type']] || 'entertainment';
    const languageName = attrs['tvg-language'];
    const languageCode = languageName
      ? LANGUAGE_TO_CODE[languageName] || languageName.slice(0, 2).toLowerCase()
      : null;

    const id = `jiotv-${jioId}`;
    channels.push({
      id,
      name,
      alt_names: [],
      network: 'JioTV',
      owners: [],
      country: 'IN',
      categories: [category],
      is_nsfw: false,
      launched: null,
      closed: null,
      replaced_by: null,
      website: null,
      languages: languageCode ? [languageCode] : [],
      logo: attrs['tvg-logo'] ? rebaseUrl(attrs['tvg-logo'], base) : undefined,
      countryName: 'India',
      languageNames: languageName ? [languageName] : [],
    });
    streams.push({
      channel: id,
      feed: null,
      title: name,
      url: rebaseUrl(line, base),
      referrer: null,
      user_agent: null,
      quality: null,
      licenseUrl,
    });
  }

  return { channels, streams };
}

export async function fetchJiotvCatalog(): Promise<{ channels: Channel[]; streams: Stream[] }> {
  if (!JIOTV_BASE_URL) return { channels: [], streams: [] };

  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(`${JIOTV_BASE_URL}/playlist.m3u`, { signal: controller.signal });
    if (!response.ok) return { channels: [], streams: [] };
    const text = await response.text();
    if (!text.includes('#EXTINF')) return { channels: [], streams: [] };
    return parseJiotvPlaylist(text, JIOTV_BASE_URL);
  } catch {
    // JioTV Go is not running (or not logged in): YoTV just carries on
    // with the iptv-org catalogue as before.
    return { channels: [], streams: [] };
  } finally {
    window.clearTimeout(timeout);
  }
}
