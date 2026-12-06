import { create } from 'zustand';
import type { UpdateInfo, UpdateProgress } from '@/lib/desktop';
import { usePreferencesStore } from './usePreferencesStore';
import {
  checkForDesktopUpdates,
  downloadDesktopUpdate,
  restartToApplyUpdate,
  isElectronShell,
  isWebRuntime,
} from '@/lib/desktop';
import { runtimeFetch } from '@varin/application-client';
import { getClientPlatform, isCapacitorApp } from '@/lib/platform';

declare const __APP_VERSION__: string | undefined;

type UpdateState = {
  checking: boolean;
  available: boolean;
  downloading: boolean;
  downloaded: boolean;
  restarting: boolean;
  preparing: boolean;
  info: UpdateInfo | null;
  progress: UpdateProgress | null;
  error: string | null;
  runtimeType: 'desktop' | 'web' | 'mobile' | null;
  lastChecked: number | null;
  nextCheckInSec: number | null;
};

interface UpdateStore extends UpdateState {
  checkForUpdates: (options?: { automatic?: boolean }) => Promise<number | null>;
  downloadUpdate: () => Promise<void>;
  restartToUpdate: () => Promise<void>;
  dismiss: () => void;
  reset: () => void;
}

type ClientRuntime = 'web' | 'mobile';

function detectArch(): 'arm64' | 'x64' | 'unknown' {
  const electronArch = typeof window !== 'undefined'
    ? window.__VARIN_ELECTRON__?.arch?.toLowerCase?.()
    : undefined;
  if (electronArch === 'arm64' || electronArch === 'aarch64') return 'arm64';
  if (electronArch === 'x64' || electronArch === 'amd64' || electronArch === 'x86_64') return 'x64';

  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { userAgentData?: { architecture?: string } }).userAgentData : undefined;
  const fromUAData = nav?.architecture?.toLowerCase?.();
  if (fromUAData === 'arm' || fromUAData === 'arm64' || fromUAData === 'aarch64') return 'arm64';
  if (fromUAData === 'x86' || fromUAData === 'x64' || fromUAData === 'amd64') return 'x64';

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent.toLowerCase() : '';
  if (ua.includes('aarch64') || ua.includes('arm64') || ua.includes('armv')) return 'arm64';
  if (ua.includes('x86_64') || ua.includes('x64') || ua.includes('amd64') || ua.includes('win64')) return 'x64';
  return 'unknown';
}

function detectPlatform(): 'macos' | 'windows' | 'linux' | 'web' | 'android' | 'ios' {
  const clientPlatform = getClientPlatform();
  if (clientPlatform === 'android' || clientPlatform === 'ios') return clientPlatform;
  if (typeof navigator === 'undefined') return 'web';
  const platform = (navigator.platform || '').toLowerCase();
  if (platform.includes('mac')) return 'macos';
  if (platform.includes('win')) return 'windows';
  if (platform.includes('linux')) return 'linux';
  return 'web';
}

function mapRuntimeParams(runtime: ClientRuntime): URLSearchParams {
  const params = new URLSearchParams();
  params.set('arch', detectArch());
  params.set('platform', detectPlatform());
  if (runtime === 'mobile') {
    params.set('appType', 'mobile-capacitor');
    return params;
  }

  params.set('appType', 'web');
  return params;
}

async function checkForWebUpdates(runtime: ClientRuntime, currentVersion?: string): Promise<UpdateInfo | null> {
  try {
    const params = mapRuntimeParams(runtime);
    if (currentVersion) params.set('currentVersion', currentVersion);
    const response = await runtimeFetch(`/api/varin/update-check?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      // Background check — keep sockets free for interactive traffic at startup.
      priority: 'low',
    });

    if (!response.ok) {
      throw new Error(`Server responded with ${response.status}`);
    }

    const data = await response.json();
    return {
      available: data.available ?? false,
      version: data.version,
      currentVersion: data.currentVersion ?? 'unknown',
      body: data.body,
      releaseUrl: data.releaseUrl,
      downloadUrl: data.downloadUrl,
      nextSuggestedCheckInSec:
        typeof data.nextSuggestedCheckInSec === 'number' && Number.isFinite(data.nextSuggestedCheckInSec)
          ? data.nextSuggestedCheckInSec
          : undefined,
      packageManager: data.packageManager,
      updateCommand: data.updateCommand,
    };
  } catch (error) {
    console.warn('Failed to check for updates:', error);
    throw error;
  }
}

function detectRuntimeType(): 'desktop' | 'web' | 'mobile' | null {
  if (isCapacitorApp()) {
    return 'mobile';
  }
  if (isElectronShell()) {
    return 'desktop';
  }
  if (isWebRuntime()) return 'web';
  return null;
}

const initialState: UpdateState = {
  checking: false,
  available: false,
  downloading: false,
  downloaded: false,
  restarting: false,
  preparing: false,
  info: null,
  progress: null,
  error: null,
  runtimeType: null,
  lastChecked: null,
  nextCheckInSec: null,
};

let updateCheck: { promise: Promise<number | null>; manual: boolean } | null = null;

export const useUpdateStore = create<UpdateStore>()((set, get) => ({
  ...initialState,

  checkForUpdates: async (options) => {
    const manual = options?.automatic !== true;
    if (!manual && !usePreferencesStore.getState().settingsAutoUpdateChecksEnabled) return null;

    const runtime = detectRuntimeType();
    if (!runtime || get().downloading || get().restarting) return null;
    if (updateCheck) {
      updateCheck.manual ||= manual;
      return updateCheck.promise;
    }

    const appVersion = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : undefined;
    const promise = (runtime === 'desktop' ? checkForDesktopUpdates()
      : checkForWebUpdates(runtime, runtime === 'mobile' ? appVersion : undefined))
      .then((info) => {
        const suggestedSec = info?.nextSuggestedCheckInSec ?? null;
        set({
          checking: false,
          available: info?.available ?? false,
          downloaded: info?.downloaded === true,
          info,
          lastChecked: Date.now(),
          nextCheckInSec: suggestedSec,
        });
        return suggestedSec;
      })
      .catch((error: unknown) => {
        set({
          checking: false,
          error: updateCheck?.manual ? (error instanceof Error ? error.message : 'Failed to check for updates') : null,
        });
        return null;
      })
      .finally(() => { updateCheck = null; });

    updateCheck = { promise, manual };
    set({ checking: true, error: null, runtimeType: runtime });
    return promise;
  },

  downloadUpdate: async () => {
    const { available, checking, downloaded, downloading, info, restarting, runtimeType } = get();
    if (runtimeType !== 'desktop' || !available || !info?.updateId || checking || downloaded || downloading || restarting) return;

    set({ downloading: true, error: null, progress: null });
    try {
      const ok = await downloadDesktopUpdate(info.updateId, (progress) => set({ progress }));
      if (!ok) throw new Error('Desktop update is unavailable in this window');
      set({ downloading: false, downloaded: true });
    } catch (error) {
      set({
        downloading: false,
        error: error instanceof Error ? error.message : 'Failed to download update',
      });
    }
  },

  restartToUpdate: async () => {
    const { checking, downloaded, info, restarting, runtimeType } = get();
    if (runtimeType !== 'desktop' || !info?.updateId || checking || !downloaded || restarting) return;

    set({ restarting: true, preparing: true, error: null });
    try {
      const ok = await restartToApplyUpdate(info.updateId, () => set({ preparing: false }));
      if (!ok) throw new Error('Desktop restart is unavailable in this window');
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : 'Failed to restart',
        restarting: false,
        preparing: false,
      });
    }
  },

  dismiss: () => {
    set({ available: false, downloaded: false, info: null, restarting: false, preparing: false });
  },

  reset: () => {
    set(initialState);
  },
}));
