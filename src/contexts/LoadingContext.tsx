import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { useLocation } from 'react-router-dom';
import { useAuth } from './AuthContext';
import { useTheme } from './ThemeContext';
import { BrandFullLoader } from '../components/ui/BrandFullLoader';

/**
 * @file LoadingContext.tsx
 * @description Application Bootstrap & Non-Blocking Top Navigation Progress Coordinator.
 *
 * Architectural Principles:
 * 1. Branded Full-Screen Splash (`BrandFullLoader`):
 *    - Strictly scoped to initial application bootstrap & auth session hydration (`useAuth().isInitializing`).
 *    - NEVER triggered on standard route switches or during logout.
 * 2. Non-Blocking Top Navigation Progress Bar:
 *    - Instant visual feedback on route transitions (excluding `/login` logout navigation).
 *    - Reference-counted `startLoading()` / `finishLoading()` for background API fetches without locking the UI.
 *    - Theme-aware gradient styling matching both Light and Dark modes.
 * 3. Continuous Physics-Based Trickle Engine (`calculateTrickleProgress`):
 *    - Smoothly climbs from 0% -> 99.5% using a strictly monotonic logarithmic curve.
 */

export interface LoadingContextType {
  isLoading: boolean;
  isFadingOut: boolean;
  progress: number;
  loadingText: string;
  startLoading: (customMessage?: string) => void;
  finishLoading: () => void;
  triggerTopNavProgress: () => void;
}

const LoadingContext = createContext<LoadingContextType | undefined>(undefined);

interface LoadingProviderProps {
  children: React.ReactNode;
}

/**
 * Calculates continuous logarithmic physics trickle progress based on elapsed time.
 * Guaranteed strictly monotonic (P(t+dt) > P(t)) so the progress bar constantly advances
 * smoothly without ever pausing, freezing, or stalling at a fixed number.
 *
 * @param elapsedMs - Milliseconds elapsed since request dispatch
 * @returns Bounded progress percentage strictly within [0, 99.5)
 */
export const calculateTrickleProgress = (elapsedMs: number): number => {
  if (elapsedMs <= 0) return 0;

  if (elapsedMs <= 250) {
    // Initial rapid burst: 0% -> 48% within first 250ms for instant visual feedback
    const t = elapsedMs / 250;
    return 48 * Math.pow(t, 0.75);
  }

  // Logarithmic continuous trickle from 48% towards 99.5%
  const tSub = (elapsedMs - 250) / 1200;
  const trickleFactor = 1 - 1 / (1 + Math.pow(tSub, 0.65));
  const progress = 48 + 51.5 * trickleFactor;

  return Math.min(99.5, progress);
};

/**
 * RouteLoadingWatcher monitors React Router location changes.
 * Triggers the lightweight non-blocking top progress bar on route transitions,
 * skipping `/login` so logout redirects remain instant and clean.
 */
const RouteLoadingWatcher: React.FC<{
  triggerTopNavProgress: () => void;
}> = ({ triggerTopNavProgress }) => {
  const location = useLocation();
  const prevPathRef = useRef<string>(location.pathname);
  const isInitialMount = useRef<boolean>(true);

  useEffect(() => {
    if (isInitialMount.current) {
      isInitialMount.current = false;
      prevPathRef.current = location.pathname;
      return;
    }

    if (prevPathRef.current !== location.pathname) {
      prevPathRef.current = location.pathname;
      // Never show loading bar when redirecting to login (e.g. logout)
      if (location.pathname !== '/login') {
        triggerTopNavProgress();
      }
    }
  }, [location.pathname, triggerTopNavProgress]);

  return null;
};

export const LoadingProvider: React.FC<LoadingProviderProps> = ({ children }) => {
  const { isInitializing } = useAuth();
  const { theme } = useTheme();
  const isDark = theme === 'dark';

  // Full-screen branded splash is strictly scoped to initial bootstrap / auth session hydration
  const [isFullScreenSplash, setIsFullScreenSplash] = useState<boolean>(true);
  const [isFadingOut, setIsFadingOut] = useState<boolean>(false);
  const [progress, setProgress] = useState<number>(0);
  const [loadingText, setLoadingText] = useState<string>('Initializing workspace...');

  // Reference-counted data loading state for non-blocking top progress bar
  const [isDataLoading, setIsDataLoading] = useState<boolean>(false);
  const activeRequestsRef = useRef<number>(0);

  // Top bar progress state
  const [isTopLoading, setIsTopLoading] = useState<boolean>(false);
  const [topProgress, setTopProgress] = useState<number>(0);
  const [isTopFading, setIsTopFading] = useState<boolean>(false);

  const animationFrameRef = useRef<number | null>(null);
  const holdTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fadeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const topNavAnimRef = useRef<number | null>(null);
  const topNavTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const topFailSafeRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const startTimeRef = useRef<number>(Date.now());
  const isFinishingSplashRef = useRef<boolean>(false);
  const currentProgressRef = useRef<number>(0);
  const hasCompletedBootstrapRef = useRef<boolean>(false);

  const clearSplashTimers = useCallback(() => {
    if (animationFrameRef.current !== null) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
    if (holdTimeoutRef.current !== null) {
      clearTimeout(holdTimeoutRef.current);
      holdTimeoutRef.current = null;
    }
    if (fadeTimeoutRef.current !== null) {
      clearTimeout(fadeTimeoutRef.current);
      fadeTimeoutRef.current = null;
    }
  }, []);

  const runBootstrapPhysicsLoop = useCallback(() => {
    const tick = () => {
      if (isFinishingSplashRef.current) return;

      const elapsed = Date.now() - startTimeRef.current;
      const nextProgress = calculateTrickleProgress(elapsed);

      if (elapsed > 1000) {
        setLoadingText('Verifying session & workspace...');
      }

      currentProgressRef.current = nextProgress;
      setProgress(nextProgress);

      animationFrameRef.current = requestAnimationFrame(tick);
    };

    if (animationFrameRef.current !== null) {
      cancelAnimationFrame(animationFrameRef.current);
    }
    animationFrameRef.current = requestAnimationFrame(tick);
  }, []);

  const finishBootstrapSplash = useCallback(() => {
    if (hasCompletedBootstrapRef.current || isFinishingSplashRef.current) return;
    clearSplashTimers();
    isFinishingSplashRef.current = true;
    hasCompletedBootstrapRef.current = true;

    const startVal = currentProgressRef.current;
    const duration = 140;
    const tweenStart = Date.now();

    const tweenTick = () => {
      const elapsed = Date.now() - tweenStart;
      const t = Math.min(1, elapsed / duration);
      const easeOut = 1 - Math.pow(1 - t, 2);
      const currentVal = startVal + (100 - startVal) * easeOut;

      currentProgressRef.current = currentVal;
      setProgress(currentVal);

      if (t < 1) {
        animationFrameRef.current = requestAnimationFrame(tweenTick);
      } else {
        currentProgressRef.current = 100;
        setProgress(100);

        holdTimeoutRef.current = setTimeout(() => {
          setIsFadingOut(true);
          fadeTimeoutRef.current = setTimeout(() => {
            setIsFullScreenSplash(false);
            setIsFadingOut(false);
            setProgress(0);
            isFinishingSplashRef.current = false;
          }, 180);
        }, 80);
      }
    };

    animationFrameRef.current = requestAnimationFrame(tweenTick);
  }, [clearSplashTimers]);

  // Bootstrap splash lifecycle: tied directly to AuthContext.isInitializing
  useEffect(() => {
    startTimeRef.current = Date.now();
    currentProgressRef.current = 0;
    runBootstrapPhysicsLoop();

    return () => {
      clearSplashTimers();
    };
  }, [runBootstrapPhysicsLoop, clearSplashTimers]);

  useEffect(() => {
    if (!isInitializing) {
      finishBootstrapSplash();
    }
  }, [isInitializing, finishBootstrapSplash]);

  // Complete the top navigation progress bar smoothly
  const completeTopNavProgress = useCallback(() => {
    if (topNavAnimRef.current !== null) cancelAnimationFrame(topNavAnimRef.current);
    if (topNavTimerRef.current !== null) clearTimeout(topNavTimerRef.current);
    if (topFailSafeRef.current !== null) clearTimeout(topFailSafeRef.current);

    setTopProgress(100);
    topNavTimerRef.current = setTimeout(() => {
      setIsTopFading(true);
      topNavTimerRef.current = setTimeout(() => {
        setIsTopLoading(false);
        setIsTopFading(false);
        setTopProgress(0);
      }, 150);
    }, 80);
  }, []);

  // Fast, non-blocking top bar loader sweep for route transitions & active fetches
  const triggerTopNavProgress = useCallback(() => {
    if (topNavAnimRef.current !== null) cancelAnimationFrame(topNavAnimRef.current);
    if (topNavTimerRef.current !== null) clearTimeout(topNavTimerRef.current);
    if (topFailSafeRef.current !== null) clearTimeout(topFailSafeRef.current);

    setIsTopLoading(true);
    setIsTopFading(false);
    setTopProgress(12);

    const startTime = Date.now();
    const duration = 220;

    const tick = () => {
      const elapsed = Date.now() - startTime;
      const t = Math.min(1, elapsed / duration);
      const easeOut = 1 - Math.pow(1 - t, 2);
      const val = 12 + easeOut * 88;

      setTopProgress(val);

      if (t < 1) {
        topNavAnimRef.current = requestAnimationFrame(tick);
      } else if (activeRequestsRef.current === 0) {
        completeTopNavProgress();
      } else {
        // Hold near 88% while data fetches remain active
        setTopProgress(88);
      }
    };

    topNavAnimRef.current = requestAnimationFrame(tick);

    // Fail-safe so top bar never gets stuck if a caller forgets finishLoading
    topFailSafeRef.current = setTimeout(() => {
      activeRequestsRef.current = 0;
      setIsDataLoading(false);
      completeTopNavProgress();
    }, 15000);
  }, [completeTopNavProgress]);

  // startLoading: Non-blocking top progress bar for async fetches (never locks screen)
  const startLoading = useCallback((customMessage?: string) => {
    activeRequestsRef.current += 1;
    setIsDataLoading(true);
    if (customMessage) setLoadingText(customMessage);
    triggerTopNavProgress();
  }, [triggerTopNavProgress]);

  // finishLoading: Decrements active request counter and completes top progress bar when 0
  const finishLoading = useCallback(() => {
    activeRequestsRef.current = Math.max(0, activeRequestsRef.current - 1);
    if (activeRequestsRef.current === 0) {
      setIsDataLoading(false);
      completeTopNavProgress();
    }
  }, [completeTopNavProgress]);

  useEffect(() => {
    return () => {
      if (topNavAnimRef.current !== null) cancelAnimationFrame(topNavAnimRef.current);
      if (topNavTimerRef.current !== null) clearTimeout(topNavTimerRef.current);
      if (topFailSafeRef.current !== null) clearTimeout(topFailSafeRef.current);
    };
  }, []);

  return (
    <LoadingContext.Provider
      value={{
        isLoading: isFullScreenSplash || isDataLoading,
        isFadingOut,
        progress,
        loadingText,
        startLoading,
        finishLoading,
        triggerTopNavProgress,
      }}
    >
      <RouteLoadingWatcher triggerTopNavProgress={triggerTopNavProgress} />
      {children}

      {/* Sleek Theme-Aware Top Horizontal Progress Bar for route transitions & active data operations */}
      {isTopLoading && (
        <div
          role="progressbar"
          aria-label="Page loading progress"
          className={`fixed top-0 left-0 right-0 z-[999999] h-[3px] pointer-events-none transition-opacity duration-150 ${
            isTopFading ? 'opacity-0' : 'opacity-100'
          }`}
        >
          <div
            className={`h-full transition-all duration-150 ease-out ${
              isDark
                ? 'bg-gradient-to-r from-emerald-400 via-amber-400 to-orange-500 shadow-[0_0_10px_rgba(245,158,11,0.65)]'
                : 'bg-gradient-to-r from-orange-500 via-amber-500 to-emerald-500 shadow-[0_0_8px_rgba(249,115,22,0.45)]'
            }`}
            style={{ width: `${topProgress}%` }}
          />
        </div>
      )}

      {/* Fullscreen Branded Splash Loader: Strictly scoped to initial app bootstrap / auth hydration */}
      {(isFullScreenSplash || isFadingOut) && <BrandFullLoader />}
    </LoadingContext.Provider>
  );
};

export const useLoading = (): LoadingContextType => {
  const context = useContext(LoadingContext);
  if (!context) {
    throw new Error('useLoading must be used within a LoadingProvider');
  }
  return context;
};
