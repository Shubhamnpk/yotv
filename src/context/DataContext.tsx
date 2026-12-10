import { createContext, useContext, useEffect, useState, useMemo, useRef, ReactNode, useCallback } from 'react';
import {
  fetchChannels,
  fetchStreams,
  fetchCategories,
  fetchLanguages,
  fetchCountries,
  fetchLogos,
} from '../api';
import type { Channel, Stream, Category, Language, Country } from '../types';
import { isValidStreamUrl } from '../utils/streamUtils';
import { filterChannels } from '../hooks/useSearchSuggestions';
import useStore from '../store/useStore';
import { applyTheme } from '../utils/themeUtils';
import youtubeSourcesData from '../data/youtube-sources.json';
import dashSourcesData from '../data/dash-sources.json';
import { fetchJiotvCatalog } from '../jiotv';
import {
  freshHealth,
  loadHealthCache,
  probeStreamUrl,
  saveHealthCache,
  type StreamHealth,
} from '../utils/streamHealth';
import { isYouTubeUrl } from '../utils/streamUtils';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const PROBE_WORKERS = 6;

interface DataContextValue {
  channels: Channel[];
  streams: Stream[];
  categories: Category[];
  languages: Language[];
  countries: Country[];
  loading: boolean;
  validChannels: Channel[];
  filteredChannels: Channel[];
  visibleChannels: Channel[];
  displayChannels: Channel[];
  hasMore: boolean;
  loadMoreChannels: () => void;
  getChannelById: (id: string) => Channel | undefined;
  getStreamsForChannel: (channelId: string) => Stream[];
  /** Fresh playback verdicts per stream URL. Missing entry means unchecked. */
  streamHealth: Map<string, StreamHealth>;
  /** Player reports its own outcome here: real playback beats any probe. */
  recordStreamResult: (url: string, ok: boolean, latencyMs?: number) => void;
  /** Forget verdicts (manual retry): the URL is probed/played afresh. */
  clearStreamHealth: (urls: string[]) => void;
  /** Queue channels for immediate background probing (watch-page suggestions). */
  probeChannelsNow: (channelIds: string[]) => void;
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  selectedCategory: string | null;
  setSelectedCategory: (category: string | null) => void;
  selectedLanguage: string | null;
  setSelectedLanguage: (language: string | null) => void;
}

const DataContext = createContext<DataContextValue | null>(null);

const PREVIEW_CHANNELS_PER_CATEGORY = 10;
const PAGE_SIZE = 50;

function limitChannelsByCategory(
  channels: Channel[],
  categories: Category[],
  limit: number
) {
  const selectedChannelIds = new Set<string>();
  const previewChannels: Channel[] = [];

  categories.forEach((category) => {
    let categoryCount = 0;

    for (const channel of channels) {
      if (categoryCount >= limit) break;
      if (selectedChannelIds.has(channel.id)) continue;
      if (!channel.categories.includes(category.id)) continue;

      selectedChannelIds.add(channel.id);
      previewChannels.push(channel);
      categoryCount += 1;
    }
  });

  return previewChannels;
}

export function DataProvider({ children }: { children: ReactNode }) {
  const [channels, setChannels] = useState<Channel[]>([]);
  const [streams, setStreams] = useState<Stream[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [languages, setLanguages] = useState<Language[]>([]);
  const [countries, setCountries] = useState<Country[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [selectedLanguage, setSelectedLanguage] = useState<string | null>(null);

  const [itemsToShow, setItemsToShow] = useState(PAGE_SIZE);
  const { settings } = useStore();

  // ── Stream health: probe verdicts, cached across visits ──────────────
  // The ref is the live copy the background workers write to; React state
  // is flushed from it a few times a second so probing never re-renders
  // the whole grid per result.
  const healthRef = useRef<Map<string, StreamHealth> | null>(null);
  if (healthRef.current === null) healthRef.current = loadHealthCache();
  const [streamHealth, setStreamHealth] = useState<Map<string, StreamHealth>>(
    () => healthRef.current as Map<string, StreamHealth>
  );
  const flushTimerRef = useRef<number | null>(null);
  const saveTimerRef = useRef<number | null>(null);

  const scheduleHealthFlush = useCallback(() => {
    if (flushTimerRef.current === null) {
      flushTimerRef.current = window.setTimeout(() => {
        flushTimerRef.current = null;
        setStreamHealth(new Map(healthRef.current as Map<string, StreamHealth>));
      }, 250);
    }
    if (saveTimerRef.current === null) {
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        saveHealthCache(healthRef.current as Map<string, StreamHealth>);
      }, 1000);
    }
  }, []);

  const recordStreamResult = useCallback(
    (url: string, ok: boolean, latencyMs = 0) => {
      if (!url) return;
      (healthRef.current as Map<string, StreamHealth>).set(url, {
        status: ok ? 'ok' : 'dead',
        latencyMs,
        checkedAt: Date.now(),
      });
      scheduleHealthFlush();
    },
    [scheduleHealthFlush]
  );

  const clearStreamHealth = useCallback(
    (urls: string[]) => {
      const cache = healthRef.current as Map<string, StreamHealth>;
      urls.forEach((url) => cache.delete(url));
      scheduleHealthFlush();
    },
    [scheduleHealthFlush]
  );

  useEffect(() => {
    applyTheme(settings.theme);
  }, [settings.theme]);

  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const q = urlParams.get('q');
    if (q && q !== searchQuery) {
      setSearchQuery(q);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const url = new URL(window.location.href);
    if (searchQuery) {
      url.searchParams.set('q', searchQuery);
    } else {
      url.searchParams.delete('q');
    }
    window.history.replaceState({}, '', url);
  }, [searchQuery]);

  useEffect(() => {
    const abortController = new AbortController();

    const fetchData = async () => {
      // Each fetch settles on its own: one dead endpoint (or a flaky
      // connection to one) used to blank the whole app. Phase 1 loads
      // only what the first paint needs; logos/languages/countries
      // enrich the grid afterwards instead of blocking it.
      const settle = async (promise: Promise<unknown>): Promise<unknown> => {
        try {
          return await promise;
        } catch (error) {
          console.error('Catalogue fetch failed, continuing without it:', error);
          return null;
        }
      };
      const apiChannelIds = new Set<string>();

      try {
        const [channelsRaw, streamsRaw, categoriesRaw] = await Promise.all([
          settle(fetchChannels()),
          settle(fetchStreams()),
          settle(fetchCategories()),
        ]);
        const channelsData = (channelsRaw as Channel[] | null) ?? [];
        const streamsData = (streamsRaw as Stream[] | null) ?? [];
        const categoriesData = (categoriesRaw as Category[] | null) ?? [];

        if (abortController.signal.aborted) return;

        const workingStreams = streamsData.filter(
          (stream: Stream) => stream.channel && isValidStreamUrl(stream.url)
        );
        // Keep ALL streams per channel so users can pick from multiple sources
        const streamByChannel = new Map<string, Stream[]>();
        workingStreams.forEach((stream: Stream) => {
          if (stream.channel) {
            const existing = streamByChannel.get(stream.channel) || [];
            existing.push(stream);
            streamByChannel.set(stream.channel, existing);
          }
        });
        const apiStreams = Array.from(streamByChannel.values()).flat();

        // Phase 1 enrichment maps start empty; phase 2 (below, after
        // first paint) fills them and merges the results into state.
        const countryCodeToName = new Map<string, string>();
        const countryLanguages = new Map<string, string[]>();
        const countryNameToCode = new Map<string, string>();
        const langCodeToName = new Map<string, string>();
        const logoByChannelId = new Map<string, string>();

        const channelsWithStreams = new Set(streamByChannel.keys());
        const apiChannels = channelsData
          .filter((channel: Channel) => channelsWithStreams.has(channel.id))
          .map((channel: Channel) => {
            const rawLangs = countryLanguages.get(channel.country) || [];
            const languageNames = rawLangs.map((code) => langCodeToName.get(code.toLowerCase()) || code);
            const countryName = countryCodeToName.get(channel.country.toUpperCase()) || channel.country;
            return {
              ...channel,
              countryName,
              languageNames,
              languages: rawLangs,
              logo: logoByChannelId.get(channel.id),
            };
          });
        apiChannels.forEach((channel) => apiChannelIds.add(channel.id));

        const youtubeChannels = youtubeSourcesData.sources.map((source) => {
          const countryCode = countryNameToCode.get(source.country) || source.country;
          const countryName = countryCodeToName.get(countryCode.toUpperCase()) || source.country;
          return {
            id: source.id,
            name: source.name,
            country: countryCode,
            countryName,
            languages: [source.lang.toLowerCase()],
            languageNames: [source.lang],
            categories: source.categories,
            logo: source.img,
          };
        });

        const youtubeStreams: Stream[] = youtubeSourcesData.sources.map((source) => ({
          channel: source.id,
          feed: null,
          title: source.name,
          url: source.url,
          referrer: null,
          user_agent: null,
          quality: null,
        }));

        const dashChannels = dashSourcesData.sources.map((source) => {
          const countryCode = countryNameToCode.get(source.country) || source.country_code || source.country;
          const countryName = countryCodeToName.get(countryCode.toUpperCase()) || source.country;
          return {
            id: source.id,
            name: source.name,
            country: countryCode,
            countryName,
            languages: [source.lang.toLowerCase()],
            languageNames: [source.lang],
            categories: source.categories,
            logo: source.img,
            matchInfo: source.matchInfo,
          };
        });

        const dashStreams: Stream[] = dashSourcesData.sources.flatMap((source: Record<string, unknown>) => {
          const src = source as { streams?: Array<Record<string, unknown>>; url?: string; drm?: { clearKeys?: Record<string, string> }; name: string; id: string };
          const streams = src.streams || [{
            url: src.url,
            quality: null,
            drm: src.drm,
            title: src.name,
          }];
          return streams
            .filter((s) => !(s as { disabled?: boolean }).disabled)
            .map((s) => ({
              channel: src.id,
              feed: null,
              title: s.title as string,
              url: s.url as string,
              referrer: null,
              user_agent: null,
              quality: (s.quality as string | null) || null,
              drm: s.drm as { clearKeys?: Record<string, string> } | undefined,
            }));
        });

        setChannels([...apiChannels, ...youtubeChannels, ...dashChannels]);
        setStreams([...apiStreams, ...youtubeStreams, ...dashStreams]);
        setCategories(categoriesData);
      } finally {
        if (!abortController.signal.aborted) {
          setLoading(false);
        }
      }

      // Phase 2: language/country metadata and the (large) logos file.
      // Merges into the already painted grid; failures simply leave the
      // phase 1 channels as they are.
      void (async () => {
        const [languagesRaw, countriesRaw, logosRaw] = await Promise.all([
          settle(fetchLanguages()),
          settle(fetchCountries()),
          settle(fetchLogos()),
        ]);
        if (abortController.signal.aborted) return;

        const languagesData = (languagesRaw as Language[] | null) ?? [];
        const countriesData = (countriesRaw as Country[] | null) ?? [];
        const logosData = (logosRaw as { channel: string; url: string }[] | null) ?? [];
        if (languagesData.length === 0 && countriesData.length === 0 && logosData.length === 0) {
          return;
        }
        if (languagesData.length > 0) setLanguages(languagesData);
        if (countriesData.length > 0) setCountries(countriesData);

        const countryCodeToName = new Map<string, string>();
        const countryLanguages = new Map<string, string[]>();
        const countryNameToCode = new Map<string, string>();
        countriesData.forEach((country: Country) => {
          countryCodeToName.set(country.code.toUpperCase(), country.name);
          countryLanguages.set(country.code, country.languages);
          countryNameToCode.set(country.name, country.code);
        });
        const langCodeToName = new Map<string, string>();
        languagesData.forEach((lang: Language) => {
          langCodeToName.set(lang.code.toLowerCase(), lang.name);
        });
        const logoByChannelId = new Map<string, string>();
        logosData.forEach((logo) => logoByChannelId.set(logo.channel, logo.url));

        setChannels((prev) =>
          prev.map((channel) => {
            if (apiChannelIds.has(channel.id)) {
              const rawLangs = countryLanguages.get(channel.country) || [];
              return {
                ...channel,
                countryName:
                  countryCodeToName.get(channel.country.toUpperCase()) || channel.country,
                languageNames: rawLangs.map(
                  (code) => langCodeToName.get(code.toLowerCase()) || code
                ),
                languages: rawLangs,
                logo: logoByChannelId.get(channel.id) || channel.logo,
              };
            }
            // Bundled/JioTV channels: only repair country code/name,
            // their own languages and logos are already correct.
            const code =
              countryNameToCode.get(channel.country) ||
              channel.country.toUpperCase();
            const name = countryCodeToName.get(code);
            if (!name) return channel;
            return { ...channel, country: code, countryName: name };
          })
        );
      })();
    };

    fetchData();

    return () => abortController.abort();
  }, []);

  // Optional JioTV Go source: runs after the main load so it can never block
  // or overwrite it, and stays silent when the server is not running.
  useEffect(() => {
    if (loading) return;
    let cancelled = false;

    fetchJiotvCatalog().then(({ channels: jioChannels, streams: jioStreams }) => {
      if (cancelled || jioChannels.length === 0) return;
      setChannels((prev) => [
        ...prev,
        ...jioChannels.filter((c) => !prev.some((p) => p.id === c.id)),
      ]);
      setStreams((prev) => [
        ...prev,
        ...jioStreams.filter((s) => !prev.some((p) => p.channel === s.channel && p.url === s.url)),
      ]);
    });

    return () => {
      cancelled = true;
    };
  }, [loading]);

  const streamsByChannel = useMemo(() => {
    const map = new Map<string, Stream[]>();
    streams.forEach((stream) => {
      if (!stream.channel) return;
      const existing = map.get(stream.channel);
      if (existing) existing.push(stream);
      else map.set(stream.channel, [stream]);
    });
    return map;
  }, [streams]);

  // Visible channels are ranked verified-first, then unchecked, and a
  // channel whose every probed stream is dead drops out entirely, so the
  // grid fills with streams known to play while the rest are still being
  // checked in the background. Favorites and recent history are never
  // hidden: they may just be having a bad half hour (dead verdicts expire
  // after 30 minutes), and the user picked them on purpose.
  const validChannels = useMemo(() => {
    const now = Date.now();
    const exempt = new Set<string>([
      ...settings.favorites,
      ...settings.watchHistory.map((item) => item.channelId),
    ]);

    const ranks = new Map<string, { rank: number; latency: number }>();
    channels.forEach((channel) => {
      const channelStreams = streamsByChannel.get(channel.id) || [];
      let bestLatency = Infinity;
      let sawDead = false;
      let sawUnknown = false;
      for (const stream of channelStreams) {
        const health = freshHealth(streamHealth, stream.url, now);
        if (health?.status === 'ok') {
          bestLatency = Math.min(bestLatency, health.latencyMs || Infinity);
        } else if (health?.status === 'dead') {
          sawDead = true;
        } else {
          sawUnknown = true;
        }
      }
      const rank =
        bestLatency !== Infinity ? 0 : sawDead && !sawUnknown ? 2 : 1;
      ranks.set(channel.id, { rank, latency: bestLatency });
    });

    return channels
      .filter((channel) => {
        if (!streamsByChannel.has(channel.id)) return false;
        if (exempt.has(channel.id)) return true;
        return (ranks.get(channel.id)?.rank ?? 1) < 2;
      })
      .sort((a, b) => {
        const ra = ranks.get(a.id) ?? { rank: 1, latency: Infinity };
        const rb = ranks.get(b.id) ?? { rank: 1, latency: Infinity };
        if (ra.rank !== rb.rank) return ra.rank - rb.rank;
        return ra.latency - rb.latency;
      });
  }, [channels, streamsByChannel, streamHealth, settings.favorites, settings.watchHistory]);

  const filteredChannels = useMemo(() => {
    let result = searchQuery ? filterChannels(validChannels, searchQuery) : validChannels;
    const workingOnly = settings.ui.workingOnly ?? false;
    result = result.filter((channel) => {
      const matchesCategory =
        !selectedCategory || channel.categories.includes(selectedCategory);
      const matchesLanguage =
        !selectedLanguage || (channel.languages && channel.languages.includes(selectedLanguage));
      const matchesWorking =
        !workingOnly ||
        (streamsByChannel.get(channel.id) || []).some(
          (stream) => freshHealth(streamHealth, stream.url)?.status === 'ok'
        );
      return matchesCategory && matchesLanguage && matchesWorking;
    });

    // Preferences used to hard-filter the catalogue, which silently
    // hid everything outside the onboarding picks. Now they only pull
    // matching channels to the front of their health rank group.
    const hasCategoryPrefs = settings.preferredCategories.length > 0;
    const hasCountryPrefs = settings.preferredCountries.length > 0;
    if (hasCategoryPrefs || hasCountryPrefs) {
      const matchesPreferences = (channel: Channel) =>
        (!hasCategoryPrefs ||
          channel.categories.some((cat) =>
            settings.preferredCategories.includes(cat)
          )) &&
        (!hasCountryPrefs ||
          settings.preferredCountries.includes(channel.country));
      const boosted = result.filter(matchesPreferences);
      if (boosted.length > 0 && boosted.length < result.length) {
        const boostedIds = new Set(boosted.map((channel) => channel.id));
        result = [...boosted, ...result.filter((channel) => !boostedIds.has(channel.id))];
      }
    }
    return result;
  }, [
    validChannels,
    searchQuery,
    selectedCategory,
    selectedLanguage,
    settings.preferredCategories,
    settings.preferredCountries,
    settings.ui.workingOnly,
    streamsByChannel,
    streamHealth,
  ]);

  // ── Background stream prober ─────────────────────────────────────────
  // Probing thousands of streams up front would take minutes, so workers
  // check channels in priority order: favorites and history first, then
  // whatever the user is looking at (search/filter hits jump the queue),
  // then the rest of the catalogue while the tab stays visible. One
  // working stream per channel is enough to list it, so probing stops at
  // the first ok; the player page still ranks the channel's other sources.
  const probeQueueRef = useRef<string[]>([]);
  const queuedRef = useRef<Set<string>>(new Set());
  const probingRef = useRef<Set<string>>(new Set());
  const workersStartedRef = useRef(false);
  const streamsByChannelRef = useRef(streamsByChannel);
  streamsByChannelRef.current = streamsByChannel;

  const channelNeedsProbe = useCallback((channelId: string) => {
    const channelStreams = streamsByChannelRef.current.get(channelId);
    if (!channelStreams) return false;
    const cache = healthRef.current as Map<string, StreamHealth>;
    const now = Date.now();
    return channelStreams.some(
      (stream) =>
        !isYouTubeUrl(stream.url) && !freshHealth(cache, stream.url, now)
    );
  }, []);

  const enqueueChannels = useCallback(
    (ids: string[], front = false) => {
      const wanted = ids.filter(
        (id) => !probingRef.current.has(id) && channelNeedsProbe(id)
      );
      if (wanted.length === 0) return;
      const wantedSet = new Set(wanted);
      const fresh = wanted.filter((id) => !queuedRef.current.has(id));
      fresh.forEach((id) => queuedRef.current.add(id));
      if (front) {
        // New and already-queued ids alike move to the front, in order.
        probeQueueRef.current = [
          ...wantedSet,
          ...probeQueueRef.current.filter((id) => !wantedSet.has(id)),
        ];
      } else {
        probeQueueRef.current = [...probeQueueRef.current, ...fresh];
      }
    },
    [channelNeedsProbe]
  );

  const probeChannelsNow = useCallback(
    (ids: string[]) => enqueueChannels(ids, true),
    [enqueueChannels]
  );

  useEffect(() => {
    if (workersStartedRef.current) return;
    workersStartedRef.current = true;

    const probeChannel = async (channelId: string) => {
      const channelStreams = streamsByChannelRef.current.get(channelId) || [];
      for (const stream of channelStreams) {
        if (isYouTubeUrl(stream.url)) continue;
        const cache = healthRef.current as Map<string, StreamHealth>;
        if (freshHealth(cache, stream.url)) continue;
        const result = await probeStreamUrl(stream.url);
        recordStreamResult(stream.url, result.status === 'ok', result.latencyMs);
        if (result.status === 'ok') break;
      }
    };

    const worker = async () => {
      // Runs for the app's lifetime; pauses itself when the tab hides.
      for (;;) {
        if (document.hidden) {
          await sleep(1000);
          continue;
        }
        const channelId = probeQueueRef.current.shift();
        if (!channelId) {
          await sleep(400);
          continue;
        }
        queuedRef.current.delete(channelId);
        if (!channelNeedsProbe(channelId)) continue;
        probingRef.current.add(channelId);
        try {
          await probeChannel(channelId);
        } finally {
          probingRef.current.delete(channelId);
        }
      }
    };

    for (let i = 0; i < PROBE_WORKERS; i++) void worker();
  }, [channelNeedsProbe, recordStreamResult]);

  // Catalogue load (and the later JioTV append): favorites/history first,
  // then the catalogue in stored order, which is homepage preview order.
  useEffect(() => {
    if (channels.length === 0) return;
    enqueueChannels([
      ...settings.favorites,
      ...settings.watchHistory.map((item) => item.channelId),
      ...channels.map((channel) => channel.id),
    ]);
  }, [channels, settings.favorites, settings.watchHistory, enqueueChannels]);

  // Whatever the user searches or filters to gets checked next.
  useEffect(() => {
    enqueueChannels(
      filteredChannels.map((channel) => channel.id),
      true
    );
  }, [filteredChannels, enqueueChannels]);

  const visibleChannels = useMemo(() => {
    const shouldShowFullList = Boolean(selectedCategory || searchQuery.trim() || selectedLanguage);

    if (shouldShowFullList) {
      return filteredChannels;
    }

    return limitChannelsByCategory(
      filteredChannels,
      categories,
      PREVIEW_CHANNELS_PER_CATEGORY
    );
  }, [filteredChannels, categories, searchQuery, selectedCategory, selectedLanguage]);

  const displayChannels = useMemo(() => {
    return visibleChannels.slice(0, itemsToShow);
  }, [visibleChannels, itemsToShow]);

  const hasMore = itemsToShow < visibleChannels.length;

  const loadMoreChannels = useCallback(() => {
    setItemsToShow((prev) => prev + PAGE_SIZE);
  }, []);

  // Reset paging only when the user changes what they are looking at.
  // (Depending on visibleChannels here fought infinite scroll: every
  // background health flush produced a new list and reset the count.)
  useEffect(() => {
    setItemsToShow(PAGE_SIZE);
  }, [searchQuery, selectedCategory, selectedLanguage, settings.ui.workingOnly]);

  const getChannelById = useCallback((id: string) => {
    return channels.find((c) => c.id === id);
  }, [channels]);

  const getStreamsForChannel = useCallback((channelId: string) => {
    return streamsByChannel.get(channelId) || [];
  }, [streamsByChannel]);

  const value = useMemo(() => ({
    channels,
    streams,
    categories,
    languages,
    countries,
    loading,
    validChannels,
    filteredChannels,
    visibleChannels,
    displayChannels,
    hasMore,
    loadMoreChannels,
    getChannelById,
    getStreamsForChannel,
    streamHealth,
    recordStreamResult,
    clearStreamHealth,
    probeChannelsNow,
    searchQuery,
    setSearchQuery,
    selectedCategory,
    setSelectedCategory,
    selectedLanguage,
    setSelectedLanguage,
  }), [
    channels, streams, categories, languages, countries, loading,
    validChannels, filteredChannels, visibleChannels, displayChannels, hasMore, loadMoreChannels,
    getChannelById, getStreamsForChannel,
    streamHealth, recordStreamResult, clearStreamHealth, probeChannelsNow,
    searchQuery, selectedCategory, selectedLanguage,
  ]);

  return (
    <DataContext.Provider value={value}>
      {children}
    </DataContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useData() {
  const context = useContext(DataContext);
  if (!context) {
    throw new Error('useData must be used within a DataProvider');
  }
  return context;
}