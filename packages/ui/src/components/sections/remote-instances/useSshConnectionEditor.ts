import React from 'react';
import { getRuntimeEndpointGeneration, type DesktopSshInstance } from '@varin/application-client';
import { toast } from '@/components/ui';
import { useI18n } from '@/lib/i18n';

const normalizeForSave = (instance: DesktopSshInstance): DesktopSshInstance => {
  const trimmedCommand = instance.sshCommand.trim();
  const nickname = instance.nickname?.trim();
  const forwards = instance.portForwards.map((forward) => ({
    ...forward,
    localHost: forward.localHost?.trim() || '127.0.0.1',
    localPort: typeof forward.localPort === 'number' ? Math.max(1, Math.min(65535, Math.round(forward.localPort))) : undefined,
    remoteHost: forward.remoteHost?.trim(),
    remotePort:
      typeof forward.remotePort === 'number'
        ? Math.max(1, Math.min(65535, Math.round(forward.remotePort)))
        : undefined,
  }));

  return {
    ...instance,
    sshCommand: trimmedCommand,
    auth: {
      ...instance.auth,
      ...(instance.auth.sshPassword ? { sshPassword: { ...instance.auth.sshPassword } } : {}),
      ...(instance.auth.varinUsername ? { varinUsername: instance.auth.varinUsername } : {}),
      ...(instance.auth.varinPassword ? { varinPassword: { ...instance.auth.varinPassword } } : {}),
    },
    ...(nickname ? { nickname } : { nickname: undefined }),
    connectionTimeoutSec: Math.max(5, Math.min(240, Math.round(instance.connectionTimeoutSec || 60))),
    localForward: {
      ...instance.localForward,
      bindHost:
        instance.localForward.bindHost === 'localhost' ||
        instance.localForward.bindHost === '0.0.0.0'
          ? instance.localForward.bindHost
          : '127.0.0.1',
      preferredLocalPort:
        typeof instance.localForward.preferredLocalPort === 'number'
          ? Math.max(1, Math.min(65535, Math.round(instance.localForward.preferredLocalPort)))
          : undefined,
    },
    remoteVarin: {
      ...instance.remoteVarin,
      preferredPort:
        typeof instance.remoteVarin.preferredPort === 'number'
          ? Math.max(1, Math.min(65535, Math.round(instance.remoteVarin.preferredPort)))
          : undefined,
    },
    portForwards: forwards,
  };
};

type Editor = { baseline: DesktopSshInstance; draft: DesktopSshInstance };
const open = (instance: DesktopSshInstance | null): Editor | null => instance && { baseline: instance, draft: instance };

export function useSshConnectionEditor(
  selected: DesktopSshInstance | null,
  upsertInstance: (next: DesktopSshInstance) => Promise<void>,
  ownerGeneration: number,
) {
  const { t } = useI18n();
  const [editor, setEditor] = React.useState<Editor | null>(() => open(selected));
  const selection = editor?.baseline.id === selected?.id ? editor : open(selected);
  const draft = selection?.draft ?? null;
  const hasChanges = Boolean(selection && JSON.stringify(selection.baseline) !== JSON.stringify(selection.draft));

  React.useEffect(() => {
    setEditor(current => {
      if (current?.baseline.id !== selected?.id || !current
        || JSON.stringify(current.baseline) === JSON.stringify(current.draft)) return open(selected);
      return current;
    });
  }, [selected]);

  const updateDraft = React.useCallback((update: (draft: DesktopSshInstance) => DesktopSshInstance) => {
    setEditor(current => {
      const next = current?.baseline.id === selected?.id ? current : open(selected);
      return next && { ...next, draft: update(next.draft) };
    });
  }, [selected]);

  const handleSave = React.useCallback(async () => {
    if (!draft || ownerGeneration !== getRuntimeEndpointGeneration()) return false;
    const normalized = normalizeForSave(draft);

    if (!normalized.sshCommand.trim()) {
      toast.error(t('settings.remoteInstances.page.toast.sshCommandRequired'));
      return;
    }

    if (normalized.localForward.bindHost === '0.0.0.0') {
      const allow = window.confirm(
        t('settings.remoteInstances.page.confirm.bindAllInterfaces'),
      );
      if (!allow) {
        return;
      }
    }

    if (
      normalized.auth.sshPassword?.enabled &&
      normalized.auth.sshPassword.value?.trim() &&
      normalized.auth.sshPassword.store !== 'settings'
    ) {
      const store = window.confirm(t('settings.remoteInstances.page.confirm.storeSshPasswordPlaintext'));
      normalized.auth.sshPassword.store = store ? 'settings' : 'never';
      if (!store) {
        normalized.auth.sshPassword.value = undefined;
      }
    }

    if (
      normalized.auth.varinPassword?.enabled &&
      normalized.auth.varinPassword.value?.trim() &&
      normalized.auth.varinPassword.store !== 'settings'
    ) {
      const store = window.confirm(t('settings.remoteInstances.page.confirm.storeUiPasswordPlaintext'));
      normalized.auth.varinPassword.store = store ? 'settings' : 'never';
      if (!store) {
        normalized.auth.varinPassword.value = undefined;
      }
    }

    try {
      await upsertInstance(normalized);
      if (ownerGeneration !== getRuntimeEndpointGeneration()) return false;
      setEditor(current => current?.baseline.id === normalized.id
        ? { baseline: normalized, draft: current.draft === draft ? normalized : current.draft }
        : current);
      toast.success(t('settings.remoteInstances.page.toast.instanceSaved'));
      return true;
    } catch (error) {
      if (ownerGeneration !== getRuntimeEndpointGeneration()) return false;
      toast.error(t('settings.remoteInstances.page.toast.saveFailed'), {
        description: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }, [draft, ownerGeneration, t, upsertInstance]);

  return { draft, hasChanges, updateDraft, handleSave, discard: () => setEditor(open(selected)) };
}
