import { Suspense, lazy } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { DataProvider } from './context/DataContext';
import { HomePage } from './pages/HomePage';
import FloatScrollButton from './components/layout/FloatScrollButton';
import ScrollToTop from './components/layout/ScrollToTop';
import LoadingScreen from './components/LoadingScreen';

// Watch and About load on demand: the homepage should not have to
// download the player (HLS/Shaka/ReactPlayer) or the watch sidebar
// before its first paint.
const WatchPage = lazy(() =>
  import('./pages/WatchPage').then((module) => ({ default: module.WatchPage }))
);
const AboutPage = lazy(() =>
  import('./pages/AboutPage').then((module) => ({ default: module.AboutPage }))
);

function AppLayout() {
  return (
    <>
      <ScrollToTop />
      <Suspense fallback={<LoadingScreen />}>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/watch/:channelId" element={<WatchPage />} />
          <Route path="/about" element={<AboutPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
      <FloatScrollButton />
    </>
  );
}

export default function App() {
  return (
    <DataProvider>
      <AppLayout />
    </DataProvider>
  );
}
