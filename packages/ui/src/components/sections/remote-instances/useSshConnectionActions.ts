import { useEffect, useRef, useState } from 'react';
import { toast } from '@/components/ui';
import type { DesktopSshInstance, DesktopSshInstanceStatus } from '@/lib/desktopSsh';
import { useI18n, type I18nKey } from '@/lib/i18n';

const connecting = new Set([
  'config_resolved', 'auth_check', 'master_connecting', 'remote_probe', 'installing',
  'updating', 'server_detecting', 'server_starting', 'forwarding',
]);

export const isConnectingPhase = (phase?: string) => phase !== undefined && connecting.has(phase);
export const randomPort = () => Math.floor(20_000 + Math.random() * 30_000);

function primaryAction(phase?: string): { disconnect: boolean; label: I18nKey; error: I18nKey } {
  if (phase === 'ready') return {
    disconnect: true, label: 'settings.remoteInstances.sidebar.actions.disconnect', error: 'settings.remoteInstances.page.toast.disconnectFailed',
  };
  if (phase === 'degraded' || isConnectingPhase(phase)) return {
    disconnect: true, label: 'settings.remoteInstances.page.actions.cancel', error: 'settings.remoteInstances.page.toast.cancelConnectionFailed',
  };
  return {
    disconnect: false, label: 'settings.remoteInstances.sidebar.actions.connect', error: 'settings.remoteInstances.page.toast.connectFailed',
  };
}

type ConnectionActions = {
  connect: (id: string) => Promise<void>;
  disconnect: (id: string) => Promise<void>;
  retry: (id: string) => Promise<void>;
  upsertInstance: (instance: DesktopSshInstance) => Promise<void>;
};
type ActiveAction = { disconnect: boolean };

export function useSshConnectionActions(
  instance: DesktopSshInstance | null,
  status: DesktopSshInstanceStatus | null | undefined,
  signal: AbortSignal,
  { connect, disconnect, retry, upsertInstance }: ConnectionActions,
) {
  const { t } = useI18n();
  const actions = useRef(new Map<string, ActiveAction>());
  const [pending, setPending] = useState<ReadonlyMap<string, ActiveAction>>(() => new Map());
  const [elapsedReconnect, setElapsedReconnect] = useState<{ id: string; deadline: number }>();
  const id = instance?.id;
  const phase = status?.phase;
  const primary = primaryAction(phase);
  const isConnecting = isConnectingPhase(phase);
  const isReconnecting = phase === 'degraded';
  const busy = id !== undefined && pending.has(id);
  const reconnectDeadline = status?.phase === 'degraded' ? status.updatedAtMs + 12_000 : null;
  const reconnectAppearsStuck = reconnectDeadline !== null && elapsedReconnect?.id === id && elapsedReconnect?.deadline === reconnectDeadline;

  useEffect(() => {
    if (id === undefined || reconnectDeadline === null) return;
    const timer = window.setTimeout(() => setElapsedReconnect({ id, deadline: reconnectDeadline }),
      Math.max(0, reconnectDeadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [id, reconnectDeadline]);

  async function connectWithPortRecovery(target: DesktopSshInstance, stillActive: () => boolean) {
    if (!stillActive()) return;
    try {
      await connect(target.id);
    } catch (error) {
      if (!stillActive()) return;
      const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
      if (!/address already in use|eaddrinuse|port already in use/.test(message)
        || !window.confirm(t('settings.remoteInstances.sidebar.confirm.localPortInUseRetry'))) throw error;

      await upsertInstance({
        ...target,
        localForward: { ...target.localForward, preferredLocalPort: randomPort() },
      });
      if (!stillActive()) return;
      await connect(target.id);
      if (stillActive()) toast.success(t('settings.remoteInstances.sidebar.toast.retriedWithRandomPort'));
    }
  }

  const blocked = (action: ActiveAction | undefined, disconnect: boolean) =>
    !!action && (!disconnect || action.disconnect);

  async function run(targetId: string, disconnect: boolean, operation: (stillActive: () => boolean) => Promise<void>, failure: I18nKey) {
    if (signal.aborted || blocked(actions.current.get(targetId), disconnect)) return;
    const action = { disconnect };
    actions.current.set(targetId, action);
    const stillActive = () => !signal.aborted && actions.current.get(targetId) === action;
    setPending(new Map(actions.current));
    try {
      await operation(stillActive);
    } catch (error) {
      if (stillActive()) toast.error(t(failure), { description: error instanceof Error ? error.message : String(error) });
    } finally {
      if (actions.current.get(targetId) === action) {
        actions.current.delete(targetId);
        if (!signal.aborted) setPending(new Map(actions.current));
      }
    }
  }

  const canRetry = !busy && (!phase || phase === 'error' || phase === 'idle' || reconnectAppearsStuck);
  function primaryFor(target: DesktopSshInstance, targetStatus?: DesktopSshInstanceStatus | null) {
    const action = primaryAction(targetStatus?.phase);
    void run(target.id, action.disconnect, active => action.disconnect ? disconnect(target.id) : connectWithPortRecovery(target, active), action.error);
  }

  return {
    primaryBlocked: id !== undefined && blocked(pending.get(id), primary.disconnect),
    canDisconnect: primary.disconnect, canRetry, reconnectAppearsStuck,
    describePrimary: primaryAction,
    primaryFor,
    primaryBlockedFor: (targetId: string, disconnect: boolean) => blocked(pending.get(targetId), disconnect),
    retrying: isConnecting || (isReconnecting && !reconnectAppearsStuck),
    primaryLabel: t(primary.label),
    retryLabel: t(isConnecting ? 'settings.remoteInstances.page.actions.connecting'
      : isReconnecting ? reconnectAppearsStuck ? 'settings.remoteInstances.page.actions.reconnectNow' : 'settings.remoteInstances.page.actions.reconnecting'
        : 'settings.remoteInstances.sidebar.actions.retry'),
    primary: () => {
      if (instance) primaryFor(instance, status);
    },
    retryCurrent: () => {
      if (!instance || !canRetry) return;
      void run(instance.id, false, async active => {
        if (isReconnecting) {
          await disconnect(instance.id);
          await connectWithPortRecovery(instance, active);
        } else {
          await retry(instance.id);
        }
      }, 'settings.remoteInstances.page.toast.retryFailed');
    },
  };
}
