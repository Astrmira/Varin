import type { RuntimeEndpointChangedDetail } from '@varin/application-client';
import { syncDesktopSettings } from '@/lib/persistence';
import { useAutoReviewStore } from '@/stores/useAutoReviewStore';
import { resetEditorWorkbenchForRuntimeSwitch } from '@/lib/workbench/editors/session';
import { useUIStore } from '@/stores/useUIStore';

export const resetAppForRuntimeEndpointChange = (detail: RuntimeEndpointChangedDetail): void => {
  useUIStore.getState().prepareForRuntimeSwitch(detail.previousRuntimeKey);
  useAutoReviewStore.getState().stopAll();
  resetEditorWorkbenchForRuntimeSwitch();
  useUIStore.getState().restoreForRuntimeSwitch(detail.runtimeKey);
  queueMicrotask(() => void syncDesktopSettings());
};
