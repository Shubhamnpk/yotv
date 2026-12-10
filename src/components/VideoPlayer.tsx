import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import Hls from 'hls.js';
import ReactPlayer from 'react-player/lazy';
import {
  Play, Pause, Volume2, Volume1, VolumeX, Maximize, Minimize, Loader2, Radio,
  PictureInPicture2, Settings2, SkipForward, SkipBack, ArrowRightToLine,
  Check, Camera, Link2, Share2, Gauge, Captions, Sparkles, Rewind, FastForward, Airplay,
} from 'lucide-react';
import { isYouTubeUrl, isDashUrl } from '../utils/streamUtils';
import useStore from '../store/useStore';
import { cn } from '../utils/cn';

interface VideoPlayerProps {
  src: string;
  /** Channel name, shown on lock screens and browser media controls. */
  title?: string;
  artist?: string;
  artworkUrl?: string;
  onReady?: () => void;
  onError?: (message: string) => void;
  drmConfig?: { clearKeys?: Record<string, string>; licenseUrl?: string };
}

interface QualityOption { index: number; height: number; name: string; bitrate: number }
interface TrackOption { id: string; label: string; language?: string }
interface StatsInfo {
  resolution: string; bitrate: string; buffer: string;
  dropped: number; totalFrames: number; behindLive: string;
}
type FlashKind = 'back' | 'forward';
type ShakaPlayerInstance = InstanceType<(typeof import('shaka-player'))['Player']>;

interface ShakaVariantTrack {
  height: number | null; bandwidth: number; audioLanguage?: string; active?: boolean;
  [key: string]: unknown;
}
interface ShakaTextTrack { id: string; language: string; label: string; kind: string }
interface ShakaPlayerLike {
  getVariantTracks(): ShakaVariantTrack[];
  selectVariantTrack(track: ShakaVariantTrack, clearBuffer?: boolean): void;
  getTextTracks(): ShakaTextTrack[];
  selectTextTrack(track: ShakaTextTrack): void;
  setTextTrackVisibility(visible: boolean): void;
  configure(config: unknown): void;
  selectAudioLanguage?: (language: string) => void;
}

const MAX_RETRIES = 3;
const LIVE_EDGE_TOLERANCE = 10;
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const qualityHeightMap = { low: 360, medium: 540, high: 720, ultra: 1080 } as const;

function formatTime(seconds: number): string {
  if (!isFinite(seconds) || seconds < 0) return '0:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const mm = h > 0 ? `${h}:${m.toString().padStart(2, '0')}` : `${m}`;
  return `${mm}:${s.toString().padStart(2, '0')}`;
}

function formatBitrate(bps: number): string {
  if (!bps || !isFinite(bps)) return '-';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bps / 1000)} kbps`;
}

function qualityName(height: number): string {
  if (height >= 1080) return '1080p';
  if (height >= 720) return '720p';
  if (height >= 540) return '540p';
  if (height >= 480) return '480p';
  if (height >= 360) return '360p';
  if (height >= 240) return '240p';
  if (height >= 144) return '144p';
  return `${height}p`;
}

function qualitySettingForHeight(height: number): 'low' | 'medium' | 'high' | 'ultra' {
  if (height >= 1080) return 'ultra';
  if (height >= 720) return 'high';
  if (height >= 480) return 'medium';
  return 'low';
}

// Module-level on purpose: components defined inside VideoPlayer get a
// new identity every render, so React remounted the whole settings
// panel on each 250ms progress tick (rows detached mid-click, scroll
// reset, hover/focus lost). That was the buggy settings panel.
function MenuRow({
  label, hint, active, onClick, icon: RowIcon,
}: {
  label: string;
  hint?: string;
  active?: boolean;
  onClick: () => void;
  icon?: typeof Check;
}) {
  return (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      className={cn(
        'flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors',
        active ? 'bg-primary/25 font-semibold text-white' : 'text-white/80 hover:bg-white/10 hover:text-white'
      )}
    >
      {RowIcon && <RowIcon className="h-4 w-4 shrink-0" />}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="text-[11px] text-white/45">{hint}</span>}
      {active && <Check className="h-4 w-4 shrink-0 text-primary" />}
    </button>
  );
}

function PanelHeading({ children }: { children: string }) {
  return (
    <p className="px-3 pb-1 pt-2 text-[10px] font-bold uppercase tracking-widest text-white/40">{children}</p>
  );
}

/**
 * YoTV player, rebuilt 2026-12-10.
 *
 * One component, four engines behind it: HLS.js, native HLS (Safari),
 * Shaka for DASH (imported on demand), ReactPlayer for YouTube.
 * PlayerSection owns source failover; this component reports the first
 * unrecoverable error immediately (pre-manifest it means the source is
 * dead) and lets the parent switch sources.
 *
 * Feature bar: adaptive + manual quality, audio tracks, subtitles
 * (remembered), playback speed, live-edge tracking with DVR window,
 * stats overlay, screenshot, share, copy link, PiP (manual and auto
 * when scrolled away), fullscreen with landscape lock, AirPlay where
 * the browser offers it, Media Session lock-screen controls, screen
 * wake lock while playing, full keyboard map, touch gestures
 * (tap toggles controls, double-tap sides seek, double-tap center
 * fullscreen), delayed spinner so brief buffers never flash.
 */
function VideoPlayer({ src, title, artist, artworkUrl, onReady, onError, drmConfig }: VideoPlayerProps) {
  const { settings, updatePlayerSettings } = useStore();
  const isYouTube = isYouTubeUrl(src);
  const isDASH = !isYouTube && isDashUrl(src);

  const [coarsePointer] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
  );

  // Playback state
  const [playing, setPlaying] = useState(settings.player?.autoplay ?? true);
  const [muted, setMuted] = useState(settings.player?.muted ?? false);
  const [volume, setVolume] = useState(settings.player?.volume ?? 0.8);
  const [rate, setRate] = useState(1);

  // UI state
  const [showControls, setShowControls] = useState(coarsePointer);
  const [controlsNonce, setControlsNonce] = useState(0);
  const [panelOpen, setPanelOpen] = useState(false);
  const [statsOn, setStatsOn] = useState(false);
  const [ambientGlow, setAmbientGlow] = useState(true);
  const [isLoading, setIsLoading] = useState(true);
  const [showSpinner, setShowSpinner] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPip, setIsPip] = useState(false);
  const [canAirPlay, setCanAirPlay] = useState(false);
  const [flash, setFlash] = useState<{ kind: FlashKind; id: number } | null>(null);
  const [toast, setToast] = useState<{ msg: string; id: number } | null>(null);

  // Progress state
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [seekStart, setSeekStart] = useState(0);
  const [seekEnd, setSeekEnd] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [hoverTip, setHoverTip] = useState<{ pct: number; label: string } | null>(null);
  const [stats, setStats] = useState<StatsInfo | null>(null);

  // Tracks
  const [qualities, setQualities] = useState<QualityOption[]>([]);
  const [currentQualityIdx, setCurrentQualityIdx] = useState(-1);
  const [qualitySelection, setQualitySelection] = useState<string>('auto');
  const [audioTracks, setAudioTracks] = useState<TrackOption[]>([]);
  const [audioId, setAudioId] = useState<string | null>(null);
  const [subTracks, setSubTracks] = useState<TrackOption[]>([]);
  const [subId, setSubId] = useState<string | null>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const playerRef = useRef<ReactPlayer>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const shakaRef = useRef<ShakaPlayerInstance | null>(null);
  const dashTracksRef = useRef<ShakaVariantTrack[]>([]);
  const shakaTextRef = useRef<ShakaTextTrack[]>([]);
  const nativeRef = useRef(false);
  const playingRef = useRef(playing);
  const mutedRef = useRef(muted);
  const rateRef = useRef(rate);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  playingRef.current = playing;
  mutedRef.current = muted;
  rateRef.current = rate;
  const cbRef = useRef({ onReady, onError });
  cbRef.current = { onReady, onError };
  const drmRef = useRef(drmConfig);
  drmRef.current = drmConfig;
  const lastPokeRef = useRef(0);
  const ytProgressRef = useRef({ playedSeconds: 0, timestamp: 0 });
  const gestureRef = useRef<{ x: number; y: number; t: number } | null>(null);
  const lastTapRef = useRef<{ t: number; zone: string } | null>(null);
  const pendingTapRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => setToast({ msg, id: Date.now() }), []);

  const pokeControls = useCallback(() => {
    setShowControls(true);
    const now = Date.now();
    if (now - lastPokeRef.current > 800) {
      lastPokeRef.current = now;
      setControlsNonce((n) => n + 1);
    }
  }, []);

  // No center flash on play/pause: the big center button (when paused)
  // and the bottom bar already show the state. A flash there stacked
  // two icons in the same spot and looked like a duplicate.
  const togglePlay = useCallback(() => {
    setPlaying((prev) => !prev);
    pokeControls();
  }, [pokeControls]);

  const getRatio = useCallback((clientX: number): number | null => {
    const el = progressRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return null;
    return Math.max(0, Math.min((clientX - rect.left) / rect.width, 1));
  }, []);

  const getTimeAtRatio = useCallback((ratio: number): number | null => {
    if (isYouTube) {
      return duration > 0 && isFinite(duration) ? ratio * duration : null;
    }
    const video = videoRef.current;
    if (!video) return null;
    if (video.seekable.length > 0) {
      const start = video.seekable.start(0);
      const end = video.seekable.end(video.seekable.length - 1);
      return start + ratio * (end - start);
    }
    const d = video.duration;
    return isFinite(d) && d > 0 ? ratio * d : null;
  }, [isYouTube, duration]);

  const seekToAbs = useCallback((time: number) => {
    if (isYouTube && playerRef.current) {
      playerRef.current.seekTo(time);
      ytProgressRef.current = { playedSeconds: time, timestamp: Date.now() };
    } else if (videoRef.current) {
      videoRef.current.currentTime = time;
    }
    setCurrentTime(time);
  }, [isYouTube]);

  const seekBy = useCallback((delta: number) => {
    const cur = isYouTube ? ytProgressRef.current.playedSeconds || currentTime : (videoRef.current?.currentTime ?? currentTime);
    let target = Math.max(0, cur + delta);
    if (!isYouTube && videoRef.current?.seekable.length) {
      const end = videoRef.current.seekable.end(videoRef.current.seekable.length - 1);
      target = Math.min(target, end);
    }
    seekToAbs(target);
    setFlash({ kind: delta < 0 ? 'back' : 'forward', id: Date.now() });
    pokeControls();
  }, [isYouTube, currentTime, seekToAbs, pokeControls]);

  const jumpToLive = useCallback(() => {
    if (!isYouTube && videoRef.current?.seekable.length) {
      const end = videoRef.current.seekable.end(videoRef.current.seekable.length - 1);
      seekToAbs(end);
    } else if (isYouTube && duration > 0) {
      seekToAbs(duration);
    }
    pokeControls();
  }, [isYouTube, duration, seekToAbs, pokeControls]);

  const toggleFullscreen = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    if (!document.fullscreenElement) {
      if (container.requestFullscreen) {
        container.requestFullscreen()
          .then(() => {
            setIsFullscreen(true);
            const orientation = screen.orientation as ScreenOrientation & {
              lock?: (o: string) => Promise<void>;
            };
            orientation.lock?.('landscape').catch(() => {
              // Portrait lock is refused on some phones; fine.
            });
          })
          .catch((err) => console.error('Error entering fullscreen:', err));
      } else {
        const video = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
        video?.webkitEnterFullscreen?.();
      }
    } else {
      document.exitFullscreen().then(() => setIsFullscreen(false)).catch(() => {});
      const orientation = screen.orientation as ScreenOrientation & { unlock?: () => void };
      orientation.unlock?.();
    }
  }, []);

  const togglePiP = useCallback(async () => {
    const video = videoRef.current;
    if (!video) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else {
        await video.requestPictureInPicture();
      }
    } catch (err) {
      console.error('PiP error:', err);
    }
  }, []);

  const persistVolume = useCallback((vol: number, isMuted: boolean) => {
    updatePlayerSettings({ volume: vol, muted: isMuted });
  }, [updatePlayerSettings]);

  const selectAudio = useCallback((track: TrackOption) => {
    setAudioId(track.id);
    setPanelOpen(false);
    pokeControls();
    if (nativeRef.current) return; // native HLS exposes no audio-track API
    if (hlsRef.current) {
      hlsRef.current.audioTrack = Number(track.id);
      return;
    }
    const player = shakaRef.current as unknown as ShakaPlayerLike | null;
    if (player && track.language) {
      if (player.selectAudioLanguage) {
        player.selectAudioLanguage(track.language);
      } else {
        const variant = player.getVariantTracks().find((t) => t.audioLanguage === track.language);
        if (variant) player.selectVariantTrack(variant, true);
      }
    }
  }, [pokeControls]);

  const selectSubtitle = useCallback((track: TrackOption | null) => {
    setSubId(track ? track.id : null);
    setPanelOpen(false);
    pokeControls();
    updatePlayerSettings({
      subtitles: !!track,
      subtitlesLanguage: track?.language || settingsRef.current.player.subtitlesLanguage,
    });
    if (isYouTube) return;
    const video = videoRef.current;
    if (nativeRef.current && video) {
      Array.from(video.textTracks).forEach((textTrack) => {
        const match = track && textTrack.language === track.language && textTrack.label === track.label;
        textTrack.mode = match ? 'showing' : 'hidden';
      });
      return;
    }
    if (hlsRef.current) {
      if (track) {
        hlsRef.current.subtitleTrack = Number(track.id);
        hlsRef.current.subtitleDisplay = true;
      } else {
        hlsRef.current.subtitleDisplay = false;
      }
      return;
    }
    const player = shakaRef.current as unknown as ShakaPlayerLike | null;
    if (player) {
      const found = track ? shakaTextRef.current.find((t) => t.id === track.id) : undefined;
      if (found) player.selectTextTrack(found);
      player.setTextTrackVisibility(!!found);
    }
  }, [isYouTube, pokeControls, updatePlayerSettings]);

  const cycleCaptions = useCallback(() => {
    if (subTracks.length === 0) return;
    if (subId) {
      selectSubtitle(null);
    } else {
      const lang = settingsRef.current.player.subtitlesLanguage;
      const preferred = subTracks.find((t) => (t.language || '').toLowerCase().startsWith(lang)) || subTracks[0];
      selectSubtitle(preferred);
    }
  }, [subTracks, subId, selectSubtitle]);

  const selectQuality = useCallback((option: QualityOption | null) => {
    setPanelOpen(false);
    pokeControls();
    if (!option) {
      setQualitySelection('auto');
      if (hlsRef.current) hlsRef.current.currentLevel = -1;
      const player = shakaRef.current as unknown as ShakaPlayerLike | null;
      player?.configure({ abr: { enabled: true } });
      updatePlayerSettings({ quality: 'auto' });
      return;
    }
    updatePlayerSettings({ quality: qualitySettingForHeight(option.height) });
    if (hlsRef.current) {
      setQualitySelection(`hls:${option.index}`);
      hlsRef.current.currentLevel = option.index;
      setCurrentQualityIdx(option.index);
    } else {
      const player = shakaRef.current as unknown as ShakaPlayerLike | null;
      const track = dashTracksRef.current[option.index];
      if (player && track) {
        setQualitySelection(`dash:${option.index}`);
        player.configure({ abr: { enabled: false } });
        player.selectVariantTrack(track, true);
        setCurrentQualityIdx(option.index);
      }
    }
  }, [pokeControls, updatePlayerSettings]);

  const takeScreenshot = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.videoWidth === 0) {
      showToast('Nothing to capture yet');
      return;
    }
    try {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const link = document.createElement('a');
      link.href = canvas.toDataURL('image/png');
      link.download = `yotv-${title || 'stream'}-${Date.now()}.png`;
      link.click();
      showToast('Screenshot saved');
    } catch {
      showToast('This stream blocks screenshots');
    }
  }, [showToast, title]);

  const copyStreamUrl = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(src);
      showToast('Stream link copied');
    } catch {
      showToast('Copy not available here');
    }
  }, [src, showToast]);

  const shareChannel = useCallback(async () => {
    const data = { title: title || 'YoTV', text: title || 'Watch on YoTV', url: window.location.href };
    try {
      if (navigator.share) {
        await navigator.share(data);
      } else {
        await navigator.clipboard.writeText(data.url);
        showToast('Page link copied');
      }
    } catch {
      // User dismissed the share sheet; nothing to do.
    }
  }, [title, showToast]);

  const seekByRef = useRef(seekBy);
  seekByRef.current = seekBy;
  const jumpLiveRef = useRef(jumpToLive);
  jumpLiveRef.current = jumpToLive;
  const volumeRef = useRef(volume);
  volumeRef.current = volume;

  // Sync volume, mute, and rate onto the media element. YouTube gets
  // these via ReactPlayer props instead.
  useEffect(() => {
    if (!videoRef.current || isYouTube) return;
    videoRef.current.volume = volume;
    videoRef.current.muted = muted;
    videoRef.current.playbackRate = rate;
  }, [volume, muted, rate, isYouTube]);

  // Play/pause, with a muted-autoplay fallback: browsers that refuse
  // audible autoplay still allow starting silent, which beats a dead
  // paused frame. The user can unmute with the volume button.
  useEffect(() => {
    if (!videoRef.current || isYouTube) return;
    const video = videoRef.current;
    if (playing) {
      if (video.readyState >= 1) {
        video.play().catch((err: unknown) => {
          const name = err && typeof err === 'object' && 'name' in err ? String((err as { name: unknown }).name) : '';
          if (name === 'NotAllowedError' && !mutedRef.current) {
            video.muted = true;
            setMuted(true);
            video.play().catch(() => setPlaying(false));
          } else {
            setPlaying(false);
          }
        });
      }
    } else {
      video.pause();
    }
  }, [playing, isYouTube, isDASH]);

  // Delayed spinner: brief rebuffers (under ~700ms) should not flash.
  useEffect(() => {
    if (!isLoading) {
      setShowSpinner(false);
      return;
    }
    const timer = window.setTimeout(() => setShowSpinner(true), 700);
    return () => window.clearTimeout(timer);
  }, [isLoading]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(null), 650);
    return () => window.clearTimeout(timer);
  }, [flash]);

  // Auto-hide controls while playing, unless a menu is open or the
  // user is scrubbing. Touch starts visible, so tap-to-hide matters.
  useEffect(() => {
    if (!showControls || !playing || panelOpen || isDragging) return;
    const timer = window.setTimeout(() => {
      setShowControls(false);
      setPanelOpen(false);
    }, 3200);
    return () => window.clearTimeout(timer);
  }, [showControls, playing, panelOpen, isDragging, controlsNonce]);

  // Keyboard map. Guarded against form fields. L goes live, C cycles
  // captions, arrows seek 10s and steer volume.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      switch (e.key.toLowerCase()) {
        case ' ':
        case 'k':
          e.preventDefault();
          togglePlay();
          pokeControls();
          break;
        case 'm': {
          e.preventDefault();
          const next = !mutedRef.current;
          setMuted(next);
          persistVolume(volumeRef.current, next);
          pokeControls();
          break;
        }
        case 'f':
          e.preventDefault();
          toggleFullscreen();
          break;
        case 'p':
          if (!isYouTube) {
            e.preventDefault();
            void togglePiP();
          }
          break;
        case 'l':
          e.preventDefault();
          jumpLiveRef.current();
          break;
        case 'c':
          e.preventDefault();
          cycleCaptions();
          break;
        case 'arrowup':
          e.preventDefault();
          setVolume((v) => Math.min(1, parseFloat((v + 0.05).toFixed(2))));
          setMuted(false);
          pokeControls();
          break;
        case 'arrowdown':
          e.preventDefault();
          setVolume((v) => Math.max(0, parseFloat((v - 0.05).toFixed(2))));
          pokeControls();
          break;
        case 'arrowright':
          e.preventDefault();
          seekByRef.current(10);
          break;
        case 'arrowleft':
          e.preventDefault();
          seekByRef.current(-10);
          break;
        case 'escape':
          e.preventDefault();
          setPanelOpen(false);
          break;
        default:
          break;
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [togglePlay, pokeControls, toggleFullscreen, togglePiP, jumpLiveRef, cycleCaptions, persistVolume, isYouTube]);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(!!document.fullscreenElement);
    const onPipChange = () => setIsPip(!!document.pictureInPictureElement);
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('enterpictureinpicture', onPipChange);
    document.addEventListener('leavepictureinpicture', onPipChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('enterpictureinpicture', onPipChange);
      document.removeEventListener('leavepictureinpicture', onPipChange);
    };
  }, []);

  // Media Session: lock screen and OS media controls get the channel
  // name, artwork, play/pause, and 10s skips.
  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const session = navigator.mediaSession;
    try {
      session.metadata = new MediaMetadata({
        title: title || 'YoTV Live',
        artist: artist || 'Live TV',
        album: 'YoTV',
        artwork: artworkUrl ? [{ src: artworkUrl, sizes: '512x512', type: 'image/png' }] : undefined,
      });
    } catch {
      // Metadata is a nice-to-have; never break playback over it.
    }
    const onAction = (action: MediaSessionAction) => (details: MediaSessionActionDetails) => {
      if (action === 'play') setPlaying(true);
      if (action === 'pause') setPlaying(false);
      if (action === 'seekbackward') seekByRef.current(-(details.seekOffset ?? 10));
      if (action === 'seekforward') seekByRef.current(details.seekOffset ?? 10);
      if (action === 'seekto' && typeof details.seekTime === 'number') seekToAbs(details.seekTime);
    };
    (['play', 'pause', 'seekbackward', 'seekforward', 'seekto'] as MediaSessionAction[]).forEach((action) => {
      try {
        session.setActionHandler(action, onAction(action));
      } catch {
        // Unsupported action in this browser; skip it.
      }
    });
    return () => {
      (['play', 'pause', 'seekbackward', 'seekforward', 'seekto'] as MediaSessionAction[]).forEach((action) => {
        try {
          session.setActionHandler(action, null);
        } catch {
          // Ignore cleanup failures.
        }
      });
    };
  }, [title, artist, artworkUrl, src, seekToAbs]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
    } catch {
      // Ignore.
    }
  }, [playing]);

  // Screen wake lock while playing, so live TV does not dim mid-match.
  useEffect(() => {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
    };
    if (!nav.wakeLock) return;
    let sentinel: { release: () => Promise<void> } | null = null;
    let cancelled = false;
    const acquire = async () => {
      if (cancelled || !playingRef.current) return;
      try {
        sentinel = await nav.wakeLock?.request('screen');
      } catch {
        // Denied (low battery, background tab); playback continues.
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void acquire();
    };
    if (playing) void acquire();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibility);
      sentinel?.release().catch(() => {});
    };
  }, [playing]);

  // Progress ticker (position, duration, buffered, seekable window)
  // plus Media Session position state for scrubbing-capable surfaces.
  useEffect(() => {
    const tick = () => {
      if (isYouTube) {
        const r = ytProgressRef.current;
        if (r.timestamp > 0 && playingRef.current) {
          setCurrentTime(r.playedSeconds + (Date.now() - r.timestamp) / 1000);
        }
        return;
      }
      const video = videoRef.current;
      if (!video) return;
      setCurrentTime(video.currentTime);
      const d = video.duration;
      setDuration(isFinite(d) && d > 0 ? d : 0);
      if (video.buffered.length > 0) setBuffered(video.buffered.end(video.buffered.length - 1));
      if (video.seekable.length > 0) {
        setSeekStart(video.seekable.start(0));
        setSeekEnd(video.seekable.end(video.seekable.length - 1));
      }
      if ('mediaSession' in navigator && isFinite(d) && d > 0) {
        try {
          navigator.mediaSession.setPositionState({
            duration: d,
            position: Math.min(video.currentTime, d),
            playbackRate: rateRef.current,
          });
        } catch {
          // Live windows and Infinity durations reject position state.
        }
      }
    };
    const id = window.setInterval(tick, 250);
    return () => window.clearInterval(id);
  }, [isYouTube]);

  // Stats overlay ticker: resolution, bitrate, buffer health, dropped
  // frames, and distance behind the live edge.
  useEffect(() => {
    if (!statsOn) {
      setStats(null);
      return;
    }
    const tick = () => {
      const video = videoRef.current;
      if (!video || isYouTube) return;
      let bitrate = 0;
      if (hlsRef.current && hlsRef.current.currentLevel >= 0) {
        bitrate = hlsRef.current.levels[hlsRef.current.currentLevel]?.bitrate || 0;
      }
      const player = shakaRef.current as unknown as ShakaPlayerLike | null;
      if (player) {
        const active = player.getVariantTracks().find((t) => t.active);
        bitrate = active?.bandwidth || bitrate;
      }
      let bufferAhead = 0;
      if (video.buffered.length > 0) {
        for (let i = 0; i < video.buffered.length; i++) {
          if (video.currentTime >= video.buffered.start(i) && video.currentTime <= video.buffered.end(i)) {
            bufferAhead = video.buffered.end(i) - video.currentTime;
          }
        }
      }
      const pq = (video as HTMLVideoElement & {
        getVideoPlaybackQuality?: () => { droppedVideoFrames: number; totalVideoFrames: number };
      }).getVideoPlaybackQuality?.();
      const behind = video.seekable.length > 0
        ? Math.max(0, video.seekable.end(video.seekable.length - 1) - video.currentTime)
        : 0;
      setStats({
        resolution: video.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : '-',
        bitrate: formatBitrate(bitrate),
        buffer: `${bufferAhead.toFixed(1)}s`,
        dropped: pq?.droppedVideoFrames ?? 0,
        totalFrames: pq?.totalVideoFrames ?? 0,
        behindLive: behind > 0.5 ? `${behind.toFixed(0)}s` : 'at live edge',
      });
    };
    tick();
    const id = window.setInterval(tick, 600);
    return () => window.clearInterval(id);
  }, [statsOn, isYouTube, isDASH]);

  // Auto picture-in-picture: when the player scrolls well out of view
  // while playing, pop it into PiP once. Browsers may refuse without a
  // user gesture; that failure is silent by design.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || isYouTube || !('pictureInPictureEnabled' in document) || !document.pictureInPictureEnabled) return;
    let attempted = false;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        if (entry.intersectionRatio > 0.25) {
          attempted = false;
          return;
        }
        if (attempted || !playingRef.current || document.pictureInPictureElement) return;
        attempted = true;
        videoRef.current?.requestPictureInPicture?.().catch(() => {});
      },
      { threshold: [0, 0.25] }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [isYouTube, src]);

  const handleYouTubeReady = useCallback(() => {
    setIsLoading(false);
    cbRef.current.onReady?.();
  }, []);
  const handleYouTubeProgress = useCallback((state: { playedSeconds: number; loadedSeconds: number }) => {
    ytProgressRef.current = { playedSeconds: state.playedSeconds, timestamp: Date.now() };
    setCurrentTime(state.playedSeconds);
    setBuffered(state.loadedSeconds);
  }, []);
  const handleYouTubeDuration = useCallback((d: number) => setDuration(d), []);
  const handleYouTubeError = useCallback(() => {
    setIsLoading(false);
    cbRef.current.onError?.('This YouTube stream is unavailable or blocked.');
  }, []);
  const handleYouTubeBuffer = useCallback(() => setIsLoading(true), []);
  const handleYouTubeBufferEnd = useCallback(() => setIsLoading(false), []);

  // HLS engine: HLS.js where supported, native playback on Safari.
  useEffect(() => {
    if (!videoRef.current || isYouTube || isDASH) return;
    const video = videoRef.current;
    let hls: Hls | null = null;
    let destroyed = false;
    let manifestParsed = false;
    let fatalRetries = 0;
    let lastRecoverAt = 0;
    let stallTimer: number | null = null;
    let stallRecoveries = 0;
    let nativeTrackTimer: number | null = null;
    let startupWatchdog: number | null = null;
    let autoSubApplied = false;
    nativeRef.current = false;
    setIsLoading(true);

    const handleReady = () => {
      if (destroyed) return;
      setIsLoading(false);
      cbRef.current.onReady?.();
      if (playingRef.current) video.play().catch(() => {});
    };
    const handleError = (message: string) => {
      if (destroyed) return;
      setIsLoading(false);
      cbRef.current.onError?.(message);
    };

    const clearStallTimer = () => {
      if (stallTimer !== null) {
        window.clearTimeout(stallTimer);
        stallTimer = null;
      }
    };
    const armStallTimer = () => {
      clearStallTimer();
      stallTimer = window.setTimeout(() => {
        if (destroyed || !playingRef.current) return;
        stallRecoveries++;
        if (stallRecoveries >= 2) {
          handleError('This stream stalled and could not recover.');
          return;
        }
        if (hls) {
          hls.startLoad(-1);
        } else {
          const pos = video.currentTime;
          video.load();
          video.currentTime = pos;
        }
      }, 12000);
    };

    const buildQualities = (instance: Hls) => {
      const byHeight = new Map<number, QualityOption>();
      instance.levels.forEach((level, index) => {
        const height = level.height || 0;
        if (!height) return;
        const existing = byHeight.get(height);
        if (!existing || (level.bitrate || 0) > existing.bitrate) {
          byHeight.set(height, {
            index,
            height,
            name: qualityName(height),
            bitrate: level.bitrate || 0,
          });
        }
      });
      setQualities([...byHeight.values()].sort((a, b) => b.height - a.height));
    };

    const applySettingsQuality = (instance: Hls) => {
      const quality = settingsRef.current.player?.quality ?? 'auto';
      if (quality === 'auto' || instance.levels.length === 0) return;
      const target = qualityHeightMap[quality];
      let best = 0;
      let bestDelta = Infinity;
      instance.levels.forEach((level, index) => {
        const delta = Math.abs((level.height || target) - target);
        if (delta < bestDelta) {
          bestDelta = delta;
          best = index;
        }
      });
      instance.currentLevel = best;
      setCurrentQualityIdx(best);
      setQualitySelection(`hls:${best}`);
    };

    const refreshAudioTracks = (instance: Hls) => {
      const tracks = instance.audioTracks || [];
      setAudioTracks(
        tracks.map((track, i) => ({
          id: String(i),
          label: track.name || track.lang || `Audio ${i + 1}`,
          language: track.lang || undefined,
        }))
      );
      if (tracks.length > 0) setAudioId(String(instance.audioTrack));
    };

    const refreshSubTracks = (instance: Hls) => {
      const tracks = instance.subtitleTracks || [];
      setSubTracks(
        tracks.map((track, i) => ({
          id: String(i),
          label: track.name || track.lang || `Subtitles ${i + 1}`,
          language: track.lang || undefined,
        }))
      );
      if (!autoSubApplied && tracks.length > 0 && settingsRef.current.player?.subtitles) {
        autoSubApplied = true;
        const lang = settingsRef.current.player.subtitlesLanguage || 'en';
        const preferredIdx = tracks.findIndex((t) => (t.lang || '').toLowerCase().startsWith(lang));
        const pick = preferredIdx >= 0 ? preferredIdx : 0;
        instance.subtitleTrack = pick;
        instance.subtitleDisplay = true;
        setSubId(String(pick));
      }
    };

    const refreshNativeTracks = () => {
      const list = Array.from(video.textTracks).filter(
        (t) => t.kind === 'subtitles' || t.kind === 'captions'
      );
      if (list.length === 0) return;
      setSubTracks(
        list.map((t, i) => ({ id: String(i), label: t.label || t.language || `Subtitles ${i + 1}`, language: t.language || undefined }))
      );
      const showingIdx = list.findIndex((t) => t.mode === 'showing');
      if (showingIdx >= 0) {
        setSubId(String(showingIdx));
        autoSubApplied = true;
        return;
      }
      if (!autoSubApplied && settingsRef.current.player?.subtitles) {
        autoSubApplied = true;
        const lang = settingsRef.current.player.subtitlesLanguage || 'en';
        const pickIdx = list.findIndex((t) => (t.language || '').toLowerCase().startsWith(lang));
        const pick = list[pickIdx >= 0 ? pickIdx : 0];
        if (pick) {
          pick.mode = 'showing';
          setSubId(String(list.indexOf(pick)));
        }
      }
    };

    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      // Native HLS (Safari): nothing errors in good time for a hanging
      // server, so watch startup ourselves.
      nativeRef.current = true;
      const picker = (video as HTMLVideoElement & { webkitShowPlaybackTargetPicker?: () => void })
        .webkitShowPlaybackTargetPicker;
      if (typeof picker === 'function') setCanAirPlay(true);
      startupWatchdog = window.setTimeout(() => {
        if (!destroyed && video.readyState < 2) handleError('This stream could not be played in the browser.');
      }, 8000);
      video.src = src;
      video.addEventListener('loadedmetadata', () => {
        const d = video.duration;
        setDuration(isFinite(d) && d > 0 ? d : 0);
        handleReady();
      });
      nativeTrackTimer = window.setTimeout(refreshNativeTracks, 1500);
      if (playingRef.current && video.readyState >= 1) video.play().catch(() => {});
    } else if (Hls.isSupported()) {
      hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        backBufferLength: 30,
        liveDurationInfinity: false,
        capLevelToPlayerSize: true,
        // Short startup timeouts: PlayerSection owns failover and
        // every extra second here is spinner time on a dead source.
        manifestLoadingTimeOut: 8000,
        levelLoadingTimeOut: 8000,
        fragLoadingTimeOut: 15000,
        startLevel: -1,
        debug: false,
      });
      hlsRef.current = hls;
      const instance = hls;
      instance.loadSource(src);
      instance.attachMedia(video);

      instance.on(Hls.Events.MANIFEST_PARSED, () => {
        if (destroyed) return;
        manifestParsed = true;
        setIsLoading(false);
        const d = video.duration;
        setDuration(isFinite(d) && d > 0 ? d : 0);
        buildQualities(instance);
        refreshAudioTracks(instance);
        refreshSubTracks(instance);
        applySettingsQuality(instance);
        if (playingRef.current) video.play().catch(() => {});
      });
      instance.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
        if (!destroyed) setCurrentQualityIdx(data.level);
      });
      instance.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
        if (!destroyed) refreshAudioTracks(instance);
      });
      instance.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_event, data) => {
        if (!destroyed && typeof data?.id === 'number') setAudioId(String(data.id));
      });
      instance.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
        if (!destroyed) refreshSubTracks(instance);
      });
      instance.on(Hls.Events.SUBTITLE_TRACK_SWITCH, (_event, data) => {
        if (!destroyed) setSubId(typeof data?.id === 'number' && data.id >= 0 ? String(data.id) : null);
      });
      instance.on(Hls.Events.ERROR, (_event, data) => {
        if (destroyed) return;
        if (!data.fatal) return;
        // Pre-manifest fatal means dead source: fail over at once.
        if (!manifestParsed) {
          handleError('This stream could not be played in the browser.');
          return;
        }
        fatalRetries++;
        if (fatalRetries > MAX_RETRIES) {
          handleError('This stream could not be played in the browser.');
          return;
        }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          instance.startLoad(-1);
          return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          const now = Date.now();
          if (now - lastRecoverAt > 5000) {
            lastRecoverAt = now;
            instance.recoverMediaError();
          }
          return;
        }
        handleError('This stream could not be played in the browser.');
      });
    } else {
      handleError('This stream could not be played in the browser.');
      return;
    }

    const onLoadStart = () => { if (!destroyed) setIsLoading(true); };
    const onCanPlay = () => {
      if (destroyed) return;
      if (startupWatchdog !== null) {
        window.clearTimeout(startupWatchdog);
        startupWatchdog = null;
      }
      clearStallTimer();
      stallRecoveries = 0;
      if (!hls || manifestParsed) handleReady();
    };
    const onWaiting = () => {
      if (destroyed) return;
      setIsLoading(true);
      if (manifestParsed || nativeRef.current) armStallTimer();
    };
    const onPlaying = () => {
      if (destroyed) return;
      setIsLoading(false);
      clearStallTimer();
      stallRecoveries = 0;
    };
    const onVideoError = () => {
      if (!destroyed && !hls) handleError('This stream could not be played in the browser.');
    };

    video.addEventListener('loadstart', onLoadStart);
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('playing', onPlaying);
    video.addEventListener('error', onVideoError);

    return () => {
      destroyed = true;
      clearStallTimer();
      if (startupWatchdog !== null) window.clearTimeout(startupWatchdog);
      if (nativeTrackTimer !== null) window.clearTimeout(nativeTrackTimer);
      video.removeEventListener('loadstart', onLoadStart);
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('playing', onPlaying);
      video.removeEventListener('error', onVideoError);
      if (hls) {
        hls.destroy();
        hlsRef.current = null;
      }
    };
    // Settings and callbacks are read through refs so changing them
    // never tears down and rebuilds the engine mid-stream.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src, isYouTube, isDASH]);

  // DASH engine via Shaka, imported on demand (largest dependency,
  // only a few channels need it).
  useEffect(() => {
    if (!videoRef.current || !isDASH) return;
    const video = videoRef.current;
    let destroyed = false;
    let stallTimer: number | null = null;
    setIsLoading(true);

    const onWaiting = () => {
      if (destroyed) return;
      setIsLoading(true);
      if (stallTimer !== null) window.clearTimeout(stallTimer);
      stallTimer = window.setTimeout(() => {
        if (!destroyed) cbRef.current.onError?.('This DASH stream stalled.');
      }, 15000);
    };
    const onPlaying = () => {
      if (destroyed) return;
      setIsLoading(false);
      if (stallTimer !== null) {
        window.clearTimeout(stallTimer);
        stallTimer = null;
      }
    };
    video.addEventListener('waiting', onWaiting);
    video.addEventListener('playing', onPlaying);

    const initShaka = async () => {
      try {
        const { default: shaka } = await import('shaka-player');
        if (destroyed) return;
        if (!shaka.Player.isBrowserSupported()) {
          cbRef.current.onError?.('DASH playback is not supported in this browser.');
          return;
        }
        const player = new shaka.Player();
        shakaRef.current = player;
        const like = player as unknown as ShakaPlayerLike & {
          attach: (el: HTMLVideoElement) => Promise<void>;
          load: (uri: string) => Promise<void>;
          getNetworkingEngine: () => {
            registerRequestFilter: (fn: (type: unknown, request: { headers: Record<string, string> }) => void) => void;
          };
          destroy: () => Promise<void>;
        };
        await like.attach(video);

        const drm = drmRef.current;
        if (drm?.clearKeys || drm?.licenseUrl) {
          like.configure({
            drm: {
              ...(drm.clearKeys ? { clearKeys: drm.clearKeys } : {}),
              ...(drm.licenseUrl ? { servers: { 'com.widevine.alpha': drm.licenseUrl } } : {}),
            },
          });
        }
        like.getNetworkingEngine().registerRequestFilter((_type, request) => {
          request.headers['Referer'] = 'https://www.cricbuzz.com/';
          request.headers['User-Agent'] =
            'Mozilla/5.0 (Linux; Android 10; SM-G973F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';
        });
        like.configure({
          streaming: { bufferingGoal: 15, rebufferingGoal: 5, jumpLargeGaps: true },
        });

        await like.load(src);
        if (destroyed) return;

        setIsLoading(false);
        cbRef.current.onReady?.();
        const d = video.duration;
        setDuration(isFinite(d) && d > 0 ? d : 0);

        // Quality variants, deduped by height at the best bitrate.
        const variants = like.getVariantTracks();
        const byHeight = new Map<number, ShakaVariantTrack>();
        variants.forEach((track) => {
          if (track.height === null) return;
          const existing = byHeight.get(track.height);
          if (!existing || track.bandwidth > existing.bandwidth) byHeight.set(track.height, track);
        });
        const unique = [...byHeight.values()].sort((a, b) => (b.height || 0) - (a.height || 0));
        dashTracksRef.current = unique;
        setQualities(
          unique.map((track, i) => ({
            index: i,
            height: track.height || 0,
            name: qualityName(track.height || 0),
            bitrate: track.bandwidth,
          }))
        );

        // Audio languages actually present in the manifest.
        const languages = [...new Set(variants.map((t) => t.audioLanguage).filter((l): l is string => !!l))];
        if (languages.length > 1) {
          setAudioTracks(
            languages.map((lang) => {
              let label = lang.toUpperCase();
              try {
                label = new Intl.DisplayNames(['en'], { type: 'language' }).of(lang) || label;
              } catch {
                // Keep the code as the label.
              }
              return { id: lang, label, language: lang };
            })
          );
          const active = variants.find((t) => t.active && t.audioLanguage);
          if (active?.audioLanguage) setAudioId(active.audioLanguage);
        }

        // Text tracks plus the remembered subtitle preference.
        const textTracks = like.getTextTracks();
        shakaTextRef.current = textTracks;
        if (textTracks.length > 0) {
          setSubTracks(textTracks.map((t) => ({ id: t.id, label: t.label || t.language, language: t.language })));
          if (settingsRef.current.player?.subtitles) {
            const lang = settingsRef.current.player.subtitlesLanguage || 'en';
            const pick =
              textTracks.find((t) => (t.language || '').toLowerCase().startsWith(lang)) || textTracks[0];
            like.selectTextTrack(pick);
            like.setTextTrackVisibility(true);
            setSubId(pick.id);
          }
        }

        // Remembered quality preference.
        const quality = settingsRef.current.player?.quality ?? 'auto';
        if (quality !== 'auto' && unique.length > 0) {
          const target = qualityHeightMap[quality];
          let best = 0;
          let bestDelta = Infinity;
          unique.forEach((track, i) => {
            const delta = Math.abs((track.height || target) - target);
            if (delta < bestDelta) {
              bestDelta = delta;
              best = i;
            }
          });
          like.configure({ abr: { enabled: false } });
          like.selectVariantTrack(unique[best], true);
          setCurrentQualityIdx(best);
          setQualitySelection(`dash:${best}`);
        }

        if (playingRef.current) video.play().catch(() => {});
      } catch {
        if (destroyed) return;
        setIsLoading(false);
        cbRef.current.onError?.('This DASH stream could not be played.');
      }
    };

    void initShaka();

    return () => {
      destroyed = true;
      if (stallTimer !== null) window.clearTimeout(stallTimer);
      video.removeEventListener('waiting', onWaiting);
      video.removeEventListener('playing', onPlaying);
      if (shakaRef.current) {
        shakaRef.current.destroy().catch(() => {});
        shakaRef.current = null;
      }
    };
  }, [src, isDASH]);

  const hasLiveSeek = seekEnd > seekStart;
  const behindLiveSec = hasLiveSeek ? Math.max(0, seekEnd - currentTime) : 0;
  const isBehindLive = behindLiveSec > LIVE_EDGE_TOLERANCE;
  const effectiveDuration = hasLiveSeek ? seekEnd - seekStart : (isFinite(duration) && duration > 0 ? duration : 0);
  const effectiveCurrent = hasLiveSeek ? Math.max(0, currentTime - seekStart) : currentTime;
  const liveEdgeOnly = !hasLiveSeek && effectiveDuration === 0 && !isYouTube;
  const progressPct = liveEdgeOnly ? 100 : effectiveDuration > 0 ? Math.min(100, (effectiveCurrent / effectiveDuration) * 100) : 0;
  const bufferedPct = effectiveDuration > 0 ? Math.min(100, (buffered / effectiveDuration) * 100) : 0;
  const canShare = typeof navigator !== 'undefined' && 'share' in navigator;
  const currentQualityOption = qualities.find((q) => q.index === currentQualityIdx);
  const qualityBadge = qualitySelection.startsWith('hls:') || qualitySelection.startsWith('dash:')
    ? currentQualityOption?.name
    : undefined;

  const volumeIcon = muted || volume === 0 ? <VolumeX className="h-5 w-5" /> : volume < 0.4 ? <Volume1 className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />;

  // Drag-seek with pointer events so mouse and finger share one path.
  useEffect(() => {
    if (!isDragging) return;
    const onMove = (e: PointerEvent) => {
      const ratio = getRatio(e.clientX);
      if (ratio === null) return;
      const time = getTimeAtRatio(ratio);
      if (time !== null) seekToAbs(time);
    };
    const onUp = () => setIsDragging(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [isDragging, getRatio, getTimeAtRatio, seekToAbs]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('.controls-overlay-element')) return;
    if (!coarsePointer) return;
    gestureRef.current = { x: e.clientX, y: e.clientY, t: Date.now() };
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!coarsePointer) return;
    const start = gestureRef.current;
    gestureRef.current = null;
    if (!start) return;
    const moved = Math.hypot(e.clientX - start.x, e.clientY - start.y);
    if (moved > 14 || Date.now() - start.t > 400) return;
    if ((e.target as HTMLElement).closest('.controls-overlay-element')) return;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const relX = (e.clientX - rect.left) / rect.width;
    const zone = relX < 0.35 ? 'left' : relX > 0.65 ? 'right' : 'center';
    const now = Date.now();
    const prev = lastTapRef.current;
    if (prev && now - prev.t < 320 && prev.zone === zone) {
      if (pendingTapRef.current !== null) {
        window.clearTimeout(pendingTapRef.current);
        pendingTapRef.current = null;
      }
      lastTapRef.current = null;
      setPanelOpen(false);
      if (zone === 'left') seekBy(-10);
      else if (zone === 'right') seekBy(10);
      else toggleFullscreen();
      return;
    }
    lastTapRef.current = { t: now, zone };
    if (pendingTapRef.current !== null) window.clearTimeout(pendingTapRef.current);
    pendingTapRef.current = window.setTimeout(() => {
      pendingTapRef.current = null;
      lastTapRef.current = null;
      // A tap while the settings panel is open just closes the panel;
      // it should not also hide the controls underneath it.
      if (panelOpen) setPanelOpen(false);
      else setShowControls((v) => !v);
    }, 300);
  };

  const handleContainerClick = (e: React.MouseEvent) => {
    if (coarsePointer) return; // pointer gestures own touch taps
    if ((e.target as HTMLElement).closest('.controls-overlay-element')) return;
    setPanelOpen(false);
    togglePlay();
  };

  const handleProgressPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    pokeControls();
    setIsDragging(true);
    const ratio = getRatio(e.clientX);
    if (ratio !== null) {
      const time = getTimeAtRatio(ratio);
      if (time !== null) seekToAbs(time);
    }
  };

  const handleProgressPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const ratio = getRatio(e.clientX);
    if (ratio === null) return;
    const time = getTimeAtRatio(ratio);
    if (time !== null) {
      setHoverTip({ pct: ratio * 100, label: formatTime(hasLiveSeek ? time - seekStart : time) });
    }
  };

  return (
    <div
      ref={containerRef}
      onMouseMove={() => { if (!coarsePointer) pokeControls(); }}
      onMouseLeave={() => {
        if (!coarsePointer && playingRef.current) {
          setShowControls(false);
          setPanelOpen(false);
        }
      }}
      onClick={handleContainerClick}
      onDoubleClick={(e) => {
        if (coarsePointer) return;
        if ((e.target as HTMLElement).closest('.controls-overlay-element')) return;
        toggleFullscreen();
      }}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onContextMenu={(e) => e.preventDefault()}
      className={cn(
        'group relative aspect-video w-full cursor-pointer touch-manipulation select-none overflow-hidden rounded-2xl border border-border/40 bg-black shadow-2xl [-webkit-touch-callout:none]',
        !showControls && playing && 'cursor-none'
      )}
    >
      {ambientGlow && <div className="ambient-glow-layer ambient-glow-pulse" />}

      {isYouTube ? (
        <div className="absolute inset-0">
          <ReactPlayer
            ref={playerRef}
            url={src}
            width="100%"
            height="100%"
            controls={false}
            playing={playing}
            volume={volume}
            muted={muted}
            playbackRate={rate}
            loop={settings.player?.loop ?? false}
            style={{ pointerEvents: 'none' }}
            config={{
              youtube: {
                playerVars: {
                  showinfo: 0, modestbranding: 1, rel: 0, controls: 0,
                  iv_load_policy: 3, fs: 0, disablekb: 1, autoplay: 0,
                  playsinline: 1, origin: window.location.origin,
                },
              },
            }}
            onReady={handleYouTubeReady}
            onProgress={handleYouTubeProgress}
            onDuration={handleYouTubeDuration}
            onBuffer={handleYouTubeBuffer}
            onBufferEnd={handleYouTubeBufferEnd}
            onError={handleYouTubeError}
          />
          <div className="absolute inset-0 z-10" />
        </div>
      ) : (
        <video
          ref={videoRef}
          className="h-full w-full bg-black object-contain"
          playsInline
          autoPlay={playing}
          muted={muted}
          loop={settings.player?.loop ?? false}
          preload="auto"
        />
      )}

      {showSpinner && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/45 backdrop-blur-[2px]">
          <div className="flex flex-col items-center gap-3">
            <Loader2 className="h-12 w-12 animate-spin text-primary" />
            <span className="text-xs font-medium tracking-wide text-white/65">Buffering stream…</span>
          </div>
        </div>
      )}

      <AnimatePresence>
        {flash && (
          <div
            className={cn(
              'pointer-events-none absolute top-1/2 z-20 -translate-y-1/2',
              flash.kind === 'back' ? 'left-[8%]' : 'right-[8%]'
            )}
          >
            <motion.div
              key={flash.id}
              initial={{ opacity: 0, scale: 0.8 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 1.15 }}
              transition={{ duration: 0.18 }}
              className="flex flex-col items-center gap-1.5"
            >
              <span className="flex h-16 w-16 items-center justify-center rounded-full bg-black/60 text-white backdrop-blur-sm">
                {flash.kind === 'back' && <Rewind className="h-7 w-7 fill-current" />}
                {flash.kind === 'forward' && <FastForward className="h-7 w-7 fill-current" />}
              </span>
              <span className="text-xs font-bold text-white/90">10s</span>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {!playing && !showSpinner && (
        <div className="absolute inset-0 z-20 flex items-center justify-center">
          <motion.button
            type="button"
            aria-label="Play"
            whileTap={{ scale: 0.92 }}
            onClick={(e) => { e.stopPropagation(); setPlaying(true); pokeControls(); }}
            onPointerDown={(e) => e.stopPropagation()}
            className="controls-overlay-element relative flex h-20 w-20 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-2xl shadow-primary/40 transition-transform hover:scale-105"
          >
            <span className="absolute inset-0 animate-ping rounded-full bg-primary/30" />
            <Play className="relative ml-1.5 h-9 w-9 fill-current" />
          </motion.button>
        </div>
      )}

      {statsOn && stats && (
        <div className="pointer-events-none absolute left-4 top-16 z-20 space-y-0.5 rounded-xl border border-white/10 bg-black/70 px-3 py-2 font-mono text-[11px] text-white/85 backdrop-blur-md">
          <p className="pb-1 text-[9px] font-bold uppercase tracking-widest text-white/40">Stream stats</p>
          <p>Resolution <span className="float-right pl-4 text-white">{stats.resolution}</span></p>
          <p>Bitrate <span className="float-right pl-4 text-white">{stats.bitrate}</span></p>
          <p>Buffer <span className="float-right pl-4 text-white">{stats.buffer}</span></p>
          <p>Dropped <span className="float-right pl-4 text-white">{stats.dropped}/{stats.totalFrames}</span></p>
          <p>Live edge <span className="float-right pl-4 text-white">{stats.behindLive}</span></p>
        </div>
      )}

      <div
        className={cn(
          'absolute inset-0 z-20 flex flex-col justify-end transition-all duration-300 ease-out',
          showControls ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-4 opacity-0'
        )}
      >
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/90 via-black/25 to-black/35" />

        <div className="controls-overlay-element relative flex items-start justify-between px-4 pt-4">
          <div className="flex items-center gap-2">
            <span className="flex items-center gap-1.5 rounded-lg bg-red-600/90 px-2.5 py-1 text-xs font-bold uppercase tracking-wider text-white shadow-lg backdrop-blur-sm">
              <Radio className="h-3 w-3 animate-pulse" />
              Live
            </span>
            {isBehindLive && (
              <button
                type="button"
                onClick={() => jumpToLive()}
                className="flex min-h-11 items-center gap-1.5 rounded-lg bg-white/20 px-3 text-xs font-bold text-white shadow-lg backdrop-blur-sm transition-colors hover:bg-white/30"
                title="Go to live (L)"
              >
                <ArrowRightToLine className="h-3.5 w-3.5" />
                Go live
                <span className="hidden font-medium text-white/70 sm:inline">({formatTime(behindLiveSec)} behind)</span>
              </button>
            )}
            {rate !== 1 && (
              <span className="rounded-lg bg-black/50 px-2 py-1 font-mono text-[11px] font-bold text-white/85 backdrop-blur-sm">
                {rate}×
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {canAirPlay && !isYouTube && (
              <button
                type="button"
                aria-label="AirPlay"
                onClick={() => {
                  const video = videoRef.current as (HTMLVideoElement & { webkitShowPlaybackTargetPicker?: () => void }) | null;
                  video?.webkitShowPlaybackTargetPicker?.();
                }}
                className="flex min-h-11 min-w-11 items-center justify-center rounded-xl border border-white/10 bg-black/40 text-white/85 shadow-lg backdrop-blur-md transition-colors hover:bg-black/60 hover:text-white"
              >
                <Airplay className="h-4 w-4" />
              </button>
            )}
            <button
              type="button"
              aria-label="Player settings"
              aria-expanded={panelOpen}
              onClick={() => { setPanelOpen((v) => !v); pokeControls(); }}
              className={cn(
                'relative flex min-h-11 min-w-11 items-center justify-center rounded-xl border border-white/10 shadow-lg backdrop-blur-md transition-all',
                panelOpen ? 'bg-primary text-primary-foreground' : 'bg-black/40 text-white/85 hover:bg-black/60 hover:text-white'
              )}
            >
              <Settings2 className="h-4 w-4" />
              {qualityBadge && (
                <span className="absolute -right-1.5 -top-1.5 rounded-full bg-primary px-1.5 py-px text-[9px] font-extrabold text-primary-foreground shadow">
                  {qualityBadge}
                </span>
              )}
            </button>
          </div>
        </div>

        <div className="flex-1" />

        {panelOpen && (
          <div
            className="controls-overlay-element absolute right-3 top-16 z-30 max-h-[68%] w-[min(300px,calc(100vw-1.5rem))] overflow-y-auto overscroll-contain rounded-2xl border border-white/10 bg-black/85 p-2 shadow-2xl backdrop-blur-xl"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {qualities.length > 0 && (
              <div>
                <PanelHeading>Quality</PanelHeading>
                <MenuRow label="Auto (recommended)" active={qualitySelection === 'auto'} onClick={() => selectQuality(null)} />
                {qualities.map((q) => (
                  <MenuRow
                    key={`${q.index}-${q.height}`}
                    label={q.name}
                    hint={formatBitrate(q.bitrate)}
                    active={qualitySelection !== 'auto' && q.index === currentQualityIdx}
                    onClick={() => selectQuality(q)}
                  />
                ))}
              </div>
            )}

            {audioTracks.length > 1 && (
              <div>
                <PanelHeading>Audio</PanelHeading>
                {audioTracks.map((track) => (
                  <MenuRow
                    key={track.id}
                    label={track.label}
                    hint={track.language}
                    active={audioId === track.id}
                    onClick={() => selectAudio(track)}
                  />
                ))}
              </div>
            )}

            {subTracks.length > 0 && (
              <div>
                <PanelHeading>Subtitles</PanelHeading>
                <MenuRow label="Off" active={!subId} onClick={() => selectSubtitle(null)} />
                {subTracks.map((track) => (
                  <MenuRow
                    key={track.id}
                    label={track.label}
                    hint={track.language}
                    active={subId === track.id}
                    onClick={() => selectSubtitle(track)}
                  />
                ))}
              </div>
            )}

            <div>
              <PanelHeading>Speed</PanelHeading>
              {SPEEDS.map((speed) => (
                <MenuRow
                  key={speed}
                  label={speed === 1 ? 'Normal' : `${speed}×`}
                  active={rate === speed}
                  onClick={() => { setRate(speed); setPanelOpen(false); pokeControls(); }}
                />
              ))}
            </div>

            <div className="my-1 border-t border-white/10" />
            <MenuRow label="Stream stats" icon={Gauge} hint={statsOn ? 'On' : 'Off'} active={statsOn} onClick={() => setStatsOn((v) => !v)} />
            <MenuRow label="Ambient glow" icon={Sparkles} hint={ambientGlow ? 'On' : 'Off'} active={ambientGlow} onClick={() => setAmbientGlow((v) => !v)} />
            <div className="my-1 border-t border-white/10" />
            <MenuRow label="Screenshot" icon={Camera} onClick={() => { setPanelOpen(false); takeScreenshot(); }} />
            <MenuRow label="Copy stream link" icon={Link2} onClick={() => { setPanelOpen(false); void copyStreamUrl(); }} />
            {canShare && <MenuRow label="Share channel" icon={Share2} onClick={() => { setPanelOpen(false); void shareChannel(); }} />}
          </div>
        )}

        <div className="controls-overlay-element relative px-4 pb-4 pt-2">
          <div className="relative">
            {hoverTip && (
              <span
                className="pointer-events-none absolute -top-9 z-10 -translate-x-1/2 rounded-md bg-black/85 px-2 py-1 font-mono text-[11px] font-bold text-white shadow-lg"
                style={{ left: `${hoverTip.pct}%` }}
              >
                {hoverTip.label}
              </span>
            )}
            <div
              ref={progressRef}
              className={cn('group/progress cursor-pointer touch-none py-2', isDragging && 'cursor-grabbing')}
              onPointerDown={handleProgressPointerDown}
              onPointerMove={handleProgressPointerMove}
              onPointerLeave={() => setHoverTip(null)}
              role="slider"
              aria-label="Seek"
              aria-valuemin={0}
              aria-valuemax={Math.round(effectiveDuration)}
              aria-valuenow={Math.round(effectiveCurrent)}
            >
              <div
                className={cn(
                  'relative overflow-hidden rounded-full bg-white/20 transition-all duration-150',
                  isDragging ? 'h-3' : coarsePointer ? 'h-2.5' : 'h-1.5 group-hover/progress:h-2.5'
                )}
              >
                <div
                  className="absolute inset-y-0 left-0 rounded-full bg-white/25 transition-all duration-200"
                  style={{ width: `${bufferedPct}%` }}
                />
                <div
                  className={cn(
                    'absolute inset-y-0 left-0 rounded-full transition-all duration-200',
                    liveEdgeOnly ? 'bg-red-500/70' : 'bg-primary'
                  )}
                  style={{ width: `${progressPct}%` }}
                >
                  <div
                    className={cn(
                      'absolute right-0 top-1/2 h-3.5 w-3.5 -translate-y-1/2 translate-x-1/2 rounded-full bg-primary shadow-[0_0_10px_2px] shadow-primary/60 transition-all duration-150',
                      isDragging || coarsePointer ? 'scale-110 opacity-100' : 'opacity-0 group-hover/progress:opacity-100'
                    )}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label={playing ? 'Pause' : 'Play'}
                onClick={() => togglePlay()}
                className="flex min-h-11 min-w-11 items-center justify-center text-white/90 transition-transform hover:scale-110 hover:text-white"
                title={playing ? 'Pause (Space)' : 'Play (Space)'}
              >
                {playing ? <Pause className="h-5 w-5 fill-current" /> : <Play className="ml-0.5 h-5 w-5 fill-current" />}
              </button>

              <button
                type="button"
                aria-label="Back 10 seconds"
                onClick={() => seekBy(-10)}
                className="hidden min-h-11 min-w-11 items-center justify-center text-white/70 transition-transform hover:scale-110 hover:text-white sm:flex"
                title="Back 10s (Left arrow)"
              >
                <SkipBack className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="Forward 10 seconds"
                onClick={() => seekBy(10)}
                className="hidden min-h-11 min-w-11 items-center justify-center text-white/70 transition-transform hover:scale-110 hover:text-white sm:flex"
                title="Forward 10s (Right arrow)"
              >
                <SkipForward className="h-4 w-4" />
              </button>

              <div className="group/vol flex items-center gap-1">
                <button
                  type="button"
                  aria-label={muted ? 'Unmute' : 'Mute'}
                  onClick={() => {
                    const next = !muted;
                    setMuted(next);
                    persistVolume(volume, next);
                  }}
                  className="flex min-h-11 min-w-11 items-center justify-center text-white/85 transition-transform hover:scale-110 hover:text-white"
                  title="Mute (M)"
                >
                  {volumeIcon}
                </button>
                <div
                  className={cn(
                    'overflow-hidden transition-all duration-200',
                    coarsePointer ? 'w-16' : 'w-0 group-hover/vol:w-20'
                  )}
                >
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.05"
                    value={muted ? 0 : volume}
                    aria-label="Volume"
                    onChange={(e) => {
                      setVolume(parseFloat(e.target.value));
                      setMuted(false);
                    }}
                    onPointerUp={(e) => persistVolume(parseFloat(e.currentTarget.value), false)}
                    onKeyUp={(e) => persistVolume(parseFloat(e.currentTarget.value), false)}
                    className="premium-range w-16 accent-primary sm:w-20"
                  />
                </div>
              </div>

              <span className="ml-1 hidden font-mono text-[11px] text-white/70 min-[420px]:block">
                {formatTime(effectiveCurrent)}
                {effectiveDuration > 0 ? ` / ${formatTime(effectiveDuration)}` : ''}
              </span>
            </div>

            <div className="flex items-center gap-1">
              {rate !== 1 && (
                <button
                  type="button"
                  aria-label="Playback speed"
                  onClick={() => setPanelOpen(true)}
                  className="flex min-h-11 min-w-11 items-center justify-center rounded-lg font-mono text-xs font-bold text-white/85 transition-colors hover:bg-white/10 hover:text-white"
                >
                  {rate}×
                </button>
              )}

              {subTracks.length > 0 && !isYouTube && (
                <button
                  type="button"
                  aria-label="Subtitles"
                  aria-pressed={!!subId}
                  onClick={() => cycleCaptions()}
                  className={cn(
                    'flex min-h-11 min-w-11 items-center justify-center rounded-lg transition-colors',
                    subId ? 'bg-primary/25 text-white' : 'text-white/75 hover:bg-white/10 hover:text-white'
                  )}
                  title="Subtitles (C)"
                >
                  <Captions className="h-4 w-4" />
                </button>
              )}

              {!isYouTube && document.pictureInPictureEnabled && (
                <button
                  type="button"
                  aria-label="Picture in picture"
                  onClick={() => void togglePiP()}
                  className={cn(
                    'flex min-h-11 min-w-11 items-center justify-center transition-all hover:scale-110',
                    isPip ? 'text-primary' : 'text-white/75 hover:text-white'
                  )}
                  title="Picture-in-picture (P)"
                >
                  <PictureInPicture2 className="h-4 w-4" />
                </button>
              )}

              <button
                type="button"
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                onClick={() => toggleFullscreen()}
                className="flex min-h-11 min-w-11 items-center justify-center text-white/85 transition-transform hover:scale-110 hover:text-white"
                title="Fullscreen (F)"
              >
                {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
              </button>
            </div>
          </div>
        </div>

        {toast && (
          <div
            key={toast.id}
            className="pointer-events-none absolute bottom-28 left-1/2 z-40 -translate-x-1/2 whitespace-nowrap rounded-full border border-white/15 bg-black/85 px-4 py-2 text-xs font-semibold text-white shadow-2xl backdrop-blur-md"
          >
            {toast.msg}
          </div>
        )}
      </div>
    </div>
  );
}
export default memo(VideoPlayer);
