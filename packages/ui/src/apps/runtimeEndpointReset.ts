import type { RuntimeEndpointChangedDetail } from '@varin/application-client';
import { syncDesktopSettings } from '@/lib/persistence';
import { useAutoReviewStore } from '@/stores/useAutoReviewStore';
import { useFilesExplorerStore } from '@/stores/useFilesExplorerStore';
import { resetDocumentRegistry } from '@/lib/documents/session';
import { resetLanguageServices } from '@/lib/language-services/session';
import { resetRunDebugServices } from '@/lib/run-debug/session';
import { resetAgentEditorCoordination } from '@/lib/agent-editor/session';
import { resetEditorWorkbenchForRuntimeSwitch } from '@/lib/workbench/editors/session';
import { resetIdeWorkbenchLayoutForRuntimeSwitch } from '@/lib/workbench/ide-layout';
import { useUIStore } from '@/stores/useUIStore';

export const resetAppForRuntimeEndpointChange = (detail: RuntimeEndpointChangedDetail): void => {
  useUIStore.getState().prepareForRuntimeSwitch(detail.previousRuntimeKey);
  useAutoReviewStore.getState().stopAll();
  useFilesExplorerStore.getState().resetForRuntimeSwitch(detail.runtimeKey);
  resetEditorWorkbenchForRuntimeSwitch(detail.runtimeKey);
  resetIdeWorkbenchLayoutForRuntimeSwitch();
  resetDocumentRegistry();
  resetLanguageServices();
  resetRunDebugServices();
  resetAgentEditorCoordination();
  useUIStore.getState().restoreForRuntimeSwitch(detail.runtimeKey);
  queueMicrotask(() => void syncDesktopSettings());
};
