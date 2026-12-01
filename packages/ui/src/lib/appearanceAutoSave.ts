import { useUIStore } from '@/stores/useUIStore';
import { updateDesktopSettings } from '@/lib/persistence';
import type { DesktopSettings } from '@/lib/desktop';
import { isApplyingAuthoritativeSettings } from '@/lib/settingsApplication';

const hostKeys = [
  'showReasoningTraces', 'sessionGoalEnabled', 'sessionGoalDefaultBudgetEnabled',
  'sessionGoalDefaultBudget', 'collapsibleThinkingBlocks', 'showDeletionDialog',
  'nativeNotificationsEnabled', 'notificationMode', 'notifyOnSubtasks',
  'notifyOnCompletion', 'notifyOnError', 'notifyOnQuestion', 'notificationTemplates',
  'summarizeLastMessage', 'summaryThreshold', 'summaryLength', 'maxLastMessageLength',
  'autoDeleteEnabled', 'autoDeleteAfterDays', 'sessionRetentionAction',
  'terminalShell', 'terminalLoginShells', 'fileEditorSettings',
] as const satisfies ReadonlyArray<keyof DesktopSettings & keyof ReturnType<typeof useUIStore.getState>>;

let initialized = false;

export const startAppearanceAutoSave = (): void => {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  useUIStore.subscribe((state, previous) => {
    if (isApplyingAuthoritativeSettings()) return;

    const changes: Array<readonly [typeof hostKeys[number], unknown]> = [];
    for (const key of hostKeys) {
      if (state[key] !== previous[key]) changes.push([key, state[key]]);
    }
    if (changes.length > 0) {
      void updateDesktopSettings(Object.fromEntries(changes));
    }
  });
};
