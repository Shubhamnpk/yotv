import { useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X } from 'lucide-react';
import type { Category, Language } from '../types';
import { cn } from '../utils/cn';
import { useData } from '../context/DataContext';

interface MobileNavProps {
  isOpen: boolean;
  onClose: () => void;
  categories: Category[];
  languages: Language[];
  selectedCategory: string | null;
  selectedLanguage: string | null;
  onCategoryChange: (category: string | null) => void;
  onLanguageChange: (language: string | null) => void;
}

const MAX_LANGUAGES_SHOWN = 24;

export default function MobileNav({
  isOpen,
  onClose,
  categories,
  languages,
  selectedCategory,
  selectedLanguage,
  onCategoryChange,
  onLanguageChange,
}: MobileNavProps) {
  const { validChannels } = useData();

  // The full iptv-org language list runs to hundreds of entries, which
  // made this drawer an endless scroll. Show the languages channels
  // actually broadcast in, most frequent first (plus the current pick).
  const topLanguages = useMemo(() => {
    const langByCode = new Map(
      languages.map((language) => [language.code.toLowerCase(), language])
    );
    const counts = new Map<string, number>();
    validChannels.forEach((channel) => {
      (channel.languages || []).forEach((code) => {
        const key = code.toLowerCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
      });
    });
    const ranked = [...counts.entries()]
      .filter(([code]) => langByCode.has(code))
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_LANGUAGES_SHOWN)
      .map(([code]) => langByCode.get(code) as Language);
    const result = ranked.length > 0 ? ranked : languages.slice(0, MAX_LANGUAGES_SHOWN);
    if (
      selectedLanguage &&
      !result.some((language) => language.code === selectedLanguage)
    ) {
      const selected = langByCode.get(selectedLanguage.toLowerCase());
      if (selected) result.push(selected);
    }
    return result;
  }, [languages, validChannels, selectedLanguage]);

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 bg-black/50 backdrop-blur-sm z-40 lg:hidden"
            onClick={onClose}
          />
          <motion.div
            initial={{ x: '-100%' }}
            animate={{ x: 0 }}
            exit={{ x: '-100%' }}
            transition={{ type: 'spring', damping: 20 }}
            className="pb-safe fixed inset-y-0 left-0 w-64 border-r border-border bg-card text-card-foreground
              shadow-xl z-50 lg:hidden overflow-y-auto"
          >
            <div className="p-4 border-b border-border">
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-semibold">Filters</h2>
                <button
                  onClick={onClose}
                  aria-label="Close filters"
                  className="flex min-h-11 min-w-11 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="p-4 space-y-6">
              <div className="space-y-3">
                <h3 className="text-sm font-medium text-muted-foreground">
                  Categories
                </h3>
                <div className="space-y-1">
                  <button
                    onClick={() => {
                      onCategoryChange(null);
                      onClose();
                    }}
                    className={cn(
                      'flex min-h-11 w-full items-center px-3 py-2.5 text-left rounded-lg transition-colors',
                      selectedCategory === null
                        ? 'bg-primary/10 text-primary'
                        : 'text-foreground hover:bg-accent/60'
                    )}
                  >
                    All Categories
                  </button>
                  {categories.map((category) => (
                    <button
                      key={category.id}
                      onClick={() => {
                        onCategoryChange(category.id);
                        onClose();
                      }}
                      className={cn(
                        'flex min-h-11 w-full items-center px-3 py-2.5 text-left rounded-lg transition-colors',
                        selectedCategory === category.id
                          ? 'bg-primary/10 text-primary'
                          : 'text-foreground hover:bg-accent/60'
                      )}
                    >
                      {category.name}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-3">
                <h3 className="text-sm font-medium text-muted-foreground">
                  Languages
                </h3>
                <div className="space-y-1">
                  <button
                    onClick={() => {
                      onLanguageChange(null);
                      onClose();
                    }}
                    className={cn(
                      'flex min-h-11 w-full items-center px-3 py-2.5 text-left rounded-lg transition-colors',
                      selectedLanguage === null
                        ? 'bg-primary/10 text-primary'
                        : 'text-foreground hover:bg-accent/60'
                    )}
                  >
                    All Languages
                  </button>
                  {topLanguages.map((language) => (
                    <button
                      key={language.code}
                      onClick={() => {
                        onLanguageChange(language.code);
                        onClose();
                      }}
                      className={cn(
                        'flex min-h-11 w-full items-center px-3 py-2.5 text-left rounded-lg transition-colors',
                        selectedLanguage === language.code
                          ? 'bg-primary/10 text-primary'
                          : 'text-foreground hover:bg-accent/60'
                      )}
                    >
                      {language.name}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}