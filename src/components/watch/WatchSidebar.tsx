import { useEffect, useMemo, useState, type ComponentType, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { useNavigate } from 'react-router-dom';
import { Tv2, Heart, Clock, Sparkles, BadgeCheck, Loader2 } from 'lucide-react';
import type { Channel } from '../../types';
import useStore from '../../store/useStore';
import { useData } from '../../context/DataContext';
import { freshHealth } from '../../utils/streamHealth';
import { isYouTubeUrl } from '../../utils/streamUtils';
import { cn } from '../../utils/cn';

interface WatchSidebarProps {
  channels: Channel[];
  categories: { id: string; name: string }[];
  currentChannel: Channel;
  relatedChannels: Channel[];
}

function channelInitials(name: string): string {
  return (
    name
      .split(/\s+/)
      .slice(0, 2)
      .map((word) => word[0])
      .join('')
      .toUpperCase() || 'TV'
  );
}

function channelMeta(channel: Channel): string {
  return [
    channel.countryName || channel.country,
    channel.categories[0],
    channel.languageNames?.[0],
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * Logo-first tile: dark studio gradient, soft top light, and the
 * channel logo large in the middle. Most IPTV logos are transparent
 * PNGs, so a dark tile reads premium in every app theme.
 */
function ChannelLogo({
  channel,
  imgClassName,
  children,
}: {
  channel: Channel;
  imgClassName?: string;
  children?: ReactNode;
}) {
  const [imgErr, setImgErr] = useState(false);
  return (
    <div className="relative h-full w-full overflow-hidden bg-gradient-to-br from-slate-950 via-slate-900 to-primary/20">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(120%_90%_at_50%_0%,rgba(255,255,255,0.16),transparent_55%)]" />
      {channel.logo && !imgErr ? (
        <img
          src={channel.logo}
          alt={channel.name}
          loading="lazy"
          decoding="async"
          onError={() => setImgErr(true)}
          className={cn('relative h-full w-full object-contain', imgClassName)}
        />
      ) : (
        <div className="relative flex h-full w-full items-center justify-center px-2">
          <span className="text-lg font-extrabold tracking-widest text-white/85">
            {channelInitials(channel.name)}
          </span>
        </div>
      )}
      {children}
    </div>
  );
}

function LiveBadge() {
  return (
    <span className="absolute left-1.5 top-1.5 flex items-center gap-1 rounded-md bg-red-600/95 px-1.5 py-0.5 text-[9px] font-extrabold uppercase tracking-wider text-white shadow-lg backdrop-blur-sm">
      <span className="h-1 w-1 animate-pulse rounded-full bg-white" />
      Live
    </span>
  );
}

function WorksBadge() {
  return (
    <span className="absolute bottom-1.5 right-1.5 flex items-center gap-0.5 rounded-full bg-black/70 px-1.5 py-0.5 text-[9px] font-bold text-green-400 shadow-lg backdrop-blur-sm">
      <BadgeCheck className="h-3 w-3" />
      Works
    </span>
  );
}

/** Poster card for the Up next rail. */
function RailCard({
  channel,
  verified,
  onClick,
}: {
  channel: Channel;
  verified: boolean;
  onClick: () => void;
}) {
  return (
    <motion.button
      type="button"
      onClick={onClick}
      whileTap={{ scale: 0.97 }}
      className="group w-[136px] shrink-0 snap-start text-left sm:w-[152px]"
      aria-label={`Watch ${channel.name}`}
    >
      <div className="relative aspect-[4/3] overflow-hidden rounded-2xl border border-border/40 shadow-md transition-colors group-hover:border-primary/50">
        <ChannelLogo channel={channel} imgClassName="p-4 transition-transform duration-300 group-hover:scale-105">
          <LiveBadge />
          {verified && <WorksBadge />}
        </ChannelLogo>
      </div>
      <p className="mt-2 min-h-9 text-[13px] font-semibold leading-snug text-foreground line-clamp-2">
        {channel.name}
      </p>
      <p className="truncate text-[11px] text-muted-foreground">{channelMeta(channel)}</p>
    </motion.button>
  );
}

/** Small logo chip for the Favorites and Recent rails. */
function ChipCard({
  channel,
  verified,
  onClick,
}: {
  channel: Channel;
  verified: boolean;
  onClick: () => void;
}) {
  return (
    <motion.button
      type="button"
      onClick={onClick}
      whileTap={{ scale: 0.94 }}
      className="group flex w-[76px] shrink-0 snap-start flex-col items-center gap-1.5"
      aria-label={`Watch ${channel.name}`}
    >
      <div className="h-16 w-[76px] overflow-hidden rounded-2xl border border-border/40 shadow-sm transition-colors group-hover:border-primary/50">
        <ChannelLogo channel={channel} imgClassName="p-2.5 transition-transform duration-300 group-hover:scale-105">
          {verified && (
            <span className="absolute bottom-1 right-1 text-green-400 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]">
              <BadgeCheck className="h-3.5 w-3.5" />
            </span>
          )}
        </ChannelLogo>
      </div>
      <span className="w-full truncate text-center text-[11px] font-medium text-foreground/90">
        {channel.name}
      </span>
    </motion.button>
  );
}

/** Full-width row used in the More like this list. */
function SuggestionItem({
  channel,
  verified,
  isFavorite,
  onToggleFavorite,
  onClick,
}: {
  channel: Channel;
  verified: boolean;
  isFavorite: boolean;
  onToggleFavorite: () => void;
  onClick: () => void;
}) {
  return (
    <div className="flex items-center gap-1 rounded-2xl p-1.5 transition-colors hover:bg-accent/40">
      <motion.button
        type="button"
        onClick={onClick}
        whileTap={{ scale: 0.98 }}
        className="group flex min-w-0 flex-1 items-center gap-3 text-left"
        aria-label={`Watch ${channel.name}`}
      >
        <div className="relative aspect-video w-28 shrink-0 overflow-hidden rounded-xl border border-border/40 shadow-sm sm:w-36">
          <ChannelLogo channel={channel} imgClassName="p-3 transition-transform duration-300 group-hover:scale-105">
            <LiveBadge />
            {verified && <WorksBadge />}
          </ChannelLogo>
        </div>

        <div className="min-w-0 flex-1 py-0.5">
          <p className="text-[15px] font-semibold leading-snug text-foreground line-clamp-2">
            {channel.name}
          </p>
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {channelMeta(channel)}
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            {channel.categories[0] && (
              <span className="max-w-[120px] truncate rounded-md bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                {channel.categories[0]}
              </span>
            )}
            {verified && (
              <span className="flex items-center gap-1 text-[11px] font-semibold text-green-500">
                <BadgeCheck className="h-3.5 w-3.5" />
                Verified working
              </span>
            )}
          </div>
        </div>
      </motion.button>

      <button
        type="button"
        onClick={onToggleFavorite}
        aria-label={isFavorite ? `Remove ${channel.name} from favorites` : `Add ${channel.name} to favorites`}
        aria-pressed={isFavorite}
        className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full transition-transform active:scale-90"
      >
        <Heart
          className={cn(
            'h-5 w-5 transition-colors',
            isFavorite ? 'fill-red-500 text-red-500' : 'text-muted-foreground'
          )}
        />
      </button>
    </div>
  );
}

function SectionHeader({
  icon: Icon,
  label,
  count,
  iconClassName,
}: {
  icon: ComponentType<{ className?: string }>;
  label: string;
  count?: number;
  iconClassName?: string;
}) {
  return (
    <div className="flex items-center gap-2.5 px-0.5">
      <span
        className={cn(
          'flex h-8 w-8 shrink-0 items-center justify-center rounded-xl',
          iconClassName ?? 'bg-primary/10 text-primary'
        )}
      >
        <Icon className="h-4 w-4" />
      </span>
      <h4 className="text-sm font-bold tracking-wide text-foreground">{label}</h4>
      {count !== undefined && (
        <span className="ml-auto rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-bold text-primary">
          {count}
        </span>
      )}
    </div>
  );
}

const railScrollClass =
  'flex snap-x snap-mandatory gap-3 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden';

export function WatchSidebar({ channels, currentChannel, relatedChannels }: WatchSidebarProps) {
  const navigate = useNavigate();
  const { settings, toggleFavorite } = useStore();
  const { streamHealth, getStreamsForChannel, probeChannelsNow } = useData();

  const currentChannelId = currentChannel.id;
  const handleChannelClick = (id: string) => navigate(`/watch/${id}`);

  const favoriteChannels = useMemo(
    () =>
      channels
        .filter((c) => settings.favorites.includes(c.id) && c.id !== currentChannelId)
        .slice(0, 12),
    [channels, settings.favorites, currentChannelId]
  );

  const recentChannels = useMemo(() => {
    if (!settings.watchHistory) return [];
    const byId = new Map(channels.map((c) => [c.id, c]));
    return settings.watchHistory
      .map((item) => byId.get(item.channelId))
      .filter((c): c is Channel => !!c)
      .filter((c) => c.id !== currentChannelId)
      .slice(0, 12);
  }, [settings.watchHistory, channels, currentChannelId]);

  // Get the suggestion channels checked first, before the rest of the
  // catalogue queue gets to them.
  const relatedIdsKey = relatedChannels.map((c) => c.id).join('|');
  useEffect(() => {
    if (relatedIdsKey) probeChannelsNow(relatedIdsKey.split('|'));
  }, [relatedIdsKey, probeChannelsNow]);

  // Channels the health system knows play right now. Suggestions are
  // verified-only: an unchecked channel appears the moment its probe
  // passes, and one whose streams are all proven dead never appears.
  // YouTube streams cannot be probed, so carrying one counts as
  // showable and playback itself is the check there.
  const workingIds = useMemo(() => {
    const ids = new Set<string>();
    const check = (list: Channel[]) => {
      list.forEach((channel) => {
        if (
          getStreamsForChannel(channel.id).some(
            (stream) =>
              isYouTubeUrl(stream.url) ||
              freshHealth(streamHealth, stream.url)?.status === 'ok'
          )
        ) {
          ids.add(channel.id);
        }
      });
    };
    check(relatedChannels);
    check(favoriteChannels);
    check(recentChannels);
    return ids;
  }, [relatedChannels, favoriteChannels, recentChannels, streamHealth, getStreamsForChannel]);

  const workingSuggestions = useMemo(
    () => relatedChannels.filter((c) => workingIds.has(c.id)),
    [relatedChannels, workingIds]
  );

  // Suggestions still waiting on a verdict (neither proven working
  // nor proven dead). Drives the "checking" placeholder so the rail
  // never shows channels nobody has verified yet.
  const pendingSuggestions = useMemo(
    () =>
      relatedChannels.filter((channel) => {
        if (workingIds.has(channel.id)) return false;
        const streams = getStreamsForChannel(channel.id).filter(
          (s) => !isYouTubeUrl(s.url)
        );
        if (streams.length === 0) return false;
        return streams.some((s) => !freshHealth(streamHealth, s.url));
      }).length,
    [relatedChannels, workingIds, getStreamsForChannel, streamHealth]
  );

  const upNext = workingSuggestions.slice(0, 14);
  const moreLikeThis = workingSuggestions.slice(14, 30);
  const isCheckingSuggestions = workingSuggestions.length === 0 && pendingSuggestions > 0;
  const isEmpty =
    !isCheckingSuggestions &&
    upNext.length === 0 &&
    favoriteChannels.length === 0 &&
    recentChannels.length === 0;

  return (
    <aside className="space-y-7">
      {isCheckingSuggestions && (
        <section className="space-y-3" aria-label="Checking suggested channels">
          <SectionHeader icon={Sparkles} label="Up next" />
          <div className="flex items-center gap-3 rounded-2xl border border-dashed border-border/40 bg-card/20 px-4 py-5">
            <Loader2 className="h-5 w-5 animate-spin text-primary" />
            <p className="text-xs font-medium text-muted-foreground">
              Checking which suggested channels work…
            </p>
          </div>
        </section>
      )}

      {upNext.length > 0 && (
        <section className="space-y-3">
          <SectionHeader icon={Sparkles} label="Up next" count={upNext.length} />
          <div className={railScrollClass}>
            {upNext.map((channel) => (
              <RailCard
                key={channel.id}
                channel={channel}
                verified={workingIds.has(channel.id)}
                onClick={() => handleChannelClick(channel.id)}
              />
            ))}
          </div>
        </section>
      )}

      {favoriteChannels.length > 0 && (
        <section className="space-y-3">
          <SectionHeader
            icon={Heart}
            label="Favorites"
            count={favoriteChannels.length}
            iconClassName="bg-red-500/10 text-red-500"
          />
          <div className={railScrollClass}>
            {favoriteChannels.map((channel) => (
              <ChipCard
                key={channel.id}
                channel={channel}
                verified={workingIds.has(channel.id)}
                onClick={() => handleChannelClick(channel.id)}
              />
            ))}
          </div>
        </section>
      )}

      {recentChannels.length > 0 && (
        <section className="space-y-3">
          <SectionHeader icon={Clock} label="Recent" count={recentChannels.length} />
          <div className={railScrollClass}>
            {recentChannels.map((channel) => (
              <ChipCard
                key={channel.id}
                channel={channel}
                verified={workingIds.has(channel.id)}
                onClick={() => handleChannelClick(channel.id)}
              />
            ))}
          </div>
        </section>
      )}

      {moreLikeThis.length > 0 && (
        <section className="space-y-2">
          <SectionHeader icon={Tv2} label="More like this" count={moreLikeThis.length} />
          <div className="space-y-0.5">
            {moreLikeThis.map((channel) => (
              <SuggestionItem
                key={channel.id}
                channel={channel}
                verified={workingIds.has(channel.id)}
                isFavorite={settings.favorites.includes(channel.id)}
                onToggleFavorite={() => toggleFavorite(channel.id)}
                onClick={() => handleChannelClick(channel.id)}
              />
            ))}
          </div>
        </section>
      )}

      {isEmpty && (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-border/40 bg-card/20 px-4 py-10">
          <Tv2 className="mb-2 h-7 w-7 text-muted-foreground/40" />
          <p className="text-center text-xs font-medium text-muted-foreground">
            Explore more channels to see suggestions here
          </p>
        </div>
      )}
    </aside>
  );
}
