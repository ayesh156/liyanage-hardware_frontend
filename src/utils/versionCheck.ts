/**
 * @file versionCheck.ts
 * @description Runtime auto-update and cache-busting utility for production builds.
 *
 * Compares the client's compiled `__APP_VERSION__` timestamp against the latest
 * `/version.json` served from the origin. When a newer deployment is detected or
 * a lazy-loaded Vite chunk fails to preload, all browser Cache Storage entries and
 * Service Worker registrations are cleared before triggering a clean page reload.
 */

interface VersionManifest {
  version: string;
}

const VERSION_RELOAD_PREFIX = 'lh_version_reloaded_';
const PRELOAD_RELOAD_PREFIX = 'lh_preload_reloaded_';

/**
 * Clears all Cache Storage entries and updates/unregisters any Service Workers
 * so the browser fetches fresh `index.html` and hashed JS/CSS bundles.
 */
async function clearBrowserCachesAndWorkers(): Promise<void> {
  try {
    if ('caches' in window) {
      const cacheNames = await caches.keys();
      await Promise.all(cacheNames.map((name) => caches.delete(name)));
    }
  } catch {
    // Ignore cache storage errors (e.g. restricted browsing contexts)
  }

  try {
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.all(
        registrations.map(async (registration) => {
          try {
            await registration.update();
          } catch {
            // Fall through to unregister if update fails
          }
          await registration.unregister();
        })
      );
    }
  } catch {
    // Ignore service worker errors
  }
}

/**
 * Checks `/version.json` in production to detect whether a newer build has been deployed.
 * Uses a `sessionStorage` guard keyed by the target version to prevent reload loops.
 */
export async function checkForAppUpdate(): Promise<void> {
  if (!import.meta.env.PROD) return;

  try {
    const response = await fetch(`/version.json?t=${Date.now()}`, {
      cache: 'no-store',
    });

    if (!response.ok) return;

    const data = (await response.json()) as Partial<VersionManifest>;
    const latestVersion = data?.version;

    if (!latestVersion || latestVersion === __APP_VERSION__) {
      return;
    }

    const guardKey = `${VERSION_RELOAD_PREFIX}${latestVersion}`;
    try {
      if (sessionStorage.getItem(guardKey)) {
        return;
      }
      sessionStorage.setItem(guardKey, '1');
    } catch {
      // Proceed even if sessionStorage is unavailable
    }

    await clearBrowserCachesAndWorkers();
    window.location.reload();
  } catch {
    // Silently ignore transient network/offline errors during version polling
  }
}

/**
 * Initializes automatic update detection on startup:
 * 1. Immediately checks `/version.json` on initial mount.
 * 2. Re-checks whenever the user returns to the tab (`visibilitychange`).
 * 3. Recovers from stale lazy-chunk preload failures (`vite:preloadError`).
 */
export function initVersionCheck(): void {
  if (!import.meta.env.PROD || typeof window === 'undefined') return;

  void checkForAppUpdate();

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void checkForAppUpdate();
    }
  });

  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    const guardKey = `${PRELOAD_RELOAD_PREFIX}${__APP_VERSION__}`;
    try {
      if (sessionStorage.getItem(guardKey)) {
        return;
      }
      sessionStorage.setItem(guardKey, '1');
    } catch {
      // Proceed even if sessionStorage is unavailable
    }

    void clearBrowserCachesAndWorkers().finally(() => {
      window.location.reload();
    });
  });
}
