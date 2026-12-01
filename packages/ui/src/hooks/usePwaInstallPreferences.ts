import { useEffect, useState, useSyncExternalStore } from 'react';
import { getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged } from '@varin/application-client';
import { fetchWebSettings, updateDesktopSettings } from '@/lib/persistence';

export const DEFAULT_PWA_INSTALL_NAME = 'Varin - Agent Workspace';
type Orientation = 'system' | 'portrait' | 'landscape';
type PwaWindow = Window & {
  __VARIN_SET_PWA_INSTALL_NAME__?: (value: string) => string;
  __VARIN_SET_PWA_ORIENTATION__?: (value: Orientation) => Orientation;
  __VARIN_UPDATE_PWA_MANIFEST__?: () => void;
};

export function usePwaInstallPreferences(enabled: boolean) {
  const [installName, setInstallName] = useState('');
  const [orientation, setOrientation] = useState<Orientation>('system');
  const generation = useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void fetchWebSettings().then(settings => {
      if (cancelled || generation !== getRuntimeEndpointGeneration()) return;
      setInstallName(settings?.pwaAppName || DEFAULT_PWA_INSTALL_NAME);
      setOrientation(settings?.pwaOrientation ?? 'system');
    });
    return () => { cancelled = true; };
  }, [enabled, generation]);

  const applyInstallName = async (value: string) => {
    const normalized = value.trim().replace(/\s+/g, ' ').slice(0, 64);
    if (generation !== getRuntimeEndpointGeneration() || !await updateDesktopSettings({ pwaAppName: normalized })) return;
    if (generation !== getRuntimeEndpointGeneration()) return;
    const win = window as PwaWindow;
    if (win.__VARIN_SET_PWA_INSTALL_NAME__) {
      setInstallName(win.__VARIN_SET_PWA_INSTALL_NAME__(normalized));
    } else {
      setInstallName(normalized || DEFAULT_PWA_INSTALL_NAME);
      win.__VARIN_UPDATE_PWA_MANIFEST__?.();
    }
  };

  const applyOrientation = async (value: Orientation) => {
    if (generation !== getRuntimeEndpointGeneration() || !await updateDesktopSettings({ pwaOrientation: value })) return;
    if (generation !== getRuntimeEndpointGeneration()) return;
    const win = window as PwaWindow;
    if (win.__VARIN_SET_PWA_ORIENTATION__) {
      setOrientation(win.__VARIN_SET_PWA_ORIENTATION__(value));
    } else {
      setOrientation(value);
      win.__VARIN_UPDATE_PWA_MANIFEST__?.();
    }
  };

  return { installName, setInstallName, orientation, applyInstallName, applyOrientation };
}
