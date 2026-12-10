import { useMemo } from 'react';
import { MonitorPlay } from 'lucide-react';
import type { Channel } from '../types';
import ChannelCard from './ChannelCard';
import FavoriteChannels from './FavoriteChannels';
import useStore from '../store/useStore';
import { useData } from '../context/DataContext';

interface ChannelGridProps {
  channels: Channel[];
  categories: { id: string; name: string }[];
  selectedCategory: string | null;
  onChannelSelect: (channel: Channel) => void;
}

export default function ChannelGrid({
  channels,
  categories,
  selectedCategory,
  onChannelSelect
}: ChannelGridProps) {
  const { settings } = useStore();
  const { validChannels } = useData();
  // Favorites resolve against the full catalogue: resolving against
  // the paged display slice hid every favorite past the first 50.
  const favoriteChannels = useMemo(() => {
    const byId = new Map(validChannels.map((c) => [c.id, c]));
    return settings.favorites
      .map((id) => byId.get(id))
      .filter((c): c is Channel => !!c);
  }, [settings.favorites, validChannels]);
  const nonFavoriteChannels = channels.filter((channel) =>
    !settings.favorites.includes(channel.id)
  );
  const title = selectedCategory
    ? categories.find((category) => category.id === selectedCategory)?.name || 'Channels'
    : 'Live now';

  const viewMode = settings.ui.viewMode || 'grid';

  return (
    <div className="space-y-8">
      <FavoriteChannels
        channels={favoriteChannels}
        viewMode={viewMode}
        onChannelSelect={onChannelSelect}
      />

      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 text-primary shadow-inner">
              <MonitorPlay className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-xl font-semibold tracking-tight text-foreground">
                {title}
              </h2>
              <p className="text-sm text-muted-foreground">
                {nonFavoriteChannels.length} channels
              </p>
            </div>
          </div>
          <span className="rounded-md border border-border/60 bg-card px-3 py-1.5 text-sm font-medium text-muted-foreground">
            {nonFavoriteChannels.length}
          </span>
        </div>

        <div className={
          viewMode === 'list'
            ? "grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3"
            : "grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 gap-3"
        }>

          {nonFavoriteChannels.map((channel) => (
            <ChannelCard
              key={channel.id}
              channel={channel}
              viewMode={viewMode}
              onClick={() => onChannelSelect(channel)}
            />
          ))}
        </div>
      </section>
    </div>
  );
}
