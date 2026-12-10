import React from 'react';
import { ExternalAgentError, type ExternalConnectionInfo, type ExternalConversationSnapshot } from '@varin/application-client';
import { useI18n } from '@/lib/i18n';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ExternalAuthentication } from './ExternalAuthentication';
import { useUIStore } from '@/stores/useUIStore';

export function ExternalConnectionStatus({ snapshot, info, name, cwd, busy, running, unavailable, cancelling, error, reconnectDisabled, onReconnect, onCancel, onAuthenticate, onRollback, onCancelUpdate }: {
  info?: ExternalConnectionInfo; running?: boolean; unavailable?: boolean;
  snapshot?: ExternalConversationSnapshot; name?: string; cwd?: string; busy?: boolean; cancelling?: boolean; error?: unknown;
  reconnectDisabled?: boolean; onReconnect?(): void; onCancel?(): void; onAuthenticate?(methodId: string): void;
  onRollback?(): Promise<unknown>;
  onCancelUpdate?(): Promise<unknown>;
}) {
  const { t } = useI18n();
  const state = info?.state ?? snapshot?.connection;
  const program = info?.program;
  const authentication = (error instanceof ExternalAgentError ? error.details?.authentication : undefined) ?? state?.authentication;
  const status = unavailable ? 'disconnected' : busy ? 'connecting' : error ? 'failed'
    : state?.status ?? (snapshot?.connected ? 'connected' : info ? 'sleeping' : 'disconnected');
  const waiting = status === 'connecting' ? state?.waitingForUpdate : undefined;
  const display = status === 'connected' && running ? 'running' : status;
  const label = waiting ? t('external.connection.waitingForUpdate', { program: [waiting.programName, waiting.version].filter(Boolean).join(' ') })
    : t(`external.connection.${display}`);
  const cannotResume = status === 'connected' && (info?.canResume ?? snapshot?.capabilities?.resume) === false;
  const reason = state?.reason ?? (authentication ? 'authentication_required' : undefined);
  const notice = reason ? t(`external.connection.reason.${reason}`) : undefined;
  const agentError = status === 'failed' && state?.status === 'failed' && notice ? state.error : undefined;
  const detail = unavailable ? t('external.connection.hostLost') : agentError ? notice
    : error ? (error instanceof Error ? error.message : String(error)) : notice ?? state?.error;
  const settings = () => {
    const ui = useUIStore.getState();
    ui.setSettingsPage('external-agents');
    ui.setSettingsDialogOpen(true);
  };
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><button type="button" aria-label={`${t('external.details')}: ${label}`} className="flex min-w-0 items-center gap-1.5 rounded px-1.5 py-1 typography-micro text-muted-foreground hover:bg-interactive-hover">
      {status === 'connecting' ? <Icon name="loader-4" className="size-3 motion-safe:animate-spin" />
        : <span aria-hidden="true" className={status === 'failed' ? 'text-destructive' : status === 'disconnected' && (reason || unavailable) ? 'text-amber-500' : ''}>●</span>}
      <span aria-live="polite">{label}</span>
    </button></DropdownMenuTrigger>
    <DropdownMenuContent side="top" align="end" portalToBody className="max-w-[min(26rem,90vw)] p-3">
      <dl className="space-y-2 typography-meta">
        <div><dt>{info?.name ?? name ?? snapshot?.conversation.harness}</dt><dd className="text-muted-foreground">{label}</dd></div>
        {(info?.cwd || cwd || snapshot?.conversation.cwd) && <div><dt>{t('external.connection.directory')}</dt>
          <dd className="break-all text-muted-foreground">{info?.cwd ?? cwd ?? snapshot?.conversation.cwd}</dd></div>}
        {snapshot?.capabilities?.protocol && <div><dt>{t('external.protocol')}</dt><dd>{[snapshot.capabilities.protocol.name, snapshot.capabilities.protocol.version, snapshot.capabilities.protocol.agentVersion].filter(Boolean).join(' · ')}</dd></div>}
        {(info?.sessionId || snapshot?.conversation.sessionId) && <div><dt>{t('external.nativeSession')}</dt>
          <dd className="break-all text-muted-foreground">{info?.sessionId ?? snapshot?.conversation.sessionId}</dd></div>}
      </dl>
      {status === 'sleeping' && <p className="mt-2 typography-meta text-muted-foreground">{t('external.connection.sleepingHint')}</p>}
      {waiting && <p className="mt-2 typography-meta text-muted-foreground">{t('external.connection.waitingForUpdateHint')}</p>}
      {status === 'connected' && program?.version && program.installedVersion && program.version !== program.installedVersion &&
        <p className="mt-2 typography-meta text-muted-foreground">{t('external.connection.oldProgram', { current: program.version, version: program.installedVersion })}</p>}
      {detail && <p role="alert" className="mt-2 whitespace-pre-wrap break-words typography-meta text-destructive">{detail}</p>}
      {agentError && <div className="mt-2 rounded bg-muted p-2 typography-micro">
        <p className="text-muted-foreground">{t('external.connection.agentError')}</p>
        <pre className="mt-1 max-h-36 select-text overflow-auto whitespace-pre-wrap break-all">{agentError}</pre>
      </div>}
      {state?.exitCode != null && <p className="mt-2 typography-meta text-muted-foreground">{t('external.connection.exitCode', { code: state.exitCode })}</p>}
      {state?.stderr && <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 typography-micro">{state.stderr}</pre>}
      {authentication && onAuthenticate && <ExternalAuthentication authentication={authentication} pending={Boolean(busy)} authenticate={onAuthenticate} />}
      {cannotResume && <p className="mt-2 typography-meta text-muted-foreground">{t('external.reconnectUnsupported')}</p>}
      {running && status === 'connected' && onReconnect && !cannotResume && <p className="mt-2 typography-meta text-muted-foreground">{t('external.connection.interrupt')}</p>}
      <div className="mt-2 flex gap-2">
        {(reason === 'program_missing' || reason === 'configuration_changed' || reason === 'authentication_required' && !authentication) && <Button type="button" size="sm" variant="outline" onClick={settings}>{t('external.connection.settings')}</Button>}
        {!waiting && onReconnect && <Button type="button" size="sm" variant="outline" disabled={status === 'connecting' || reconnectDisabled || cannotResume || unavailable} onClick={onReconnect}>{t('external.reconnect')}</Button>}
        {waiting?.canCancel && onCancelUpdate && <Button type="button" size="sm" variant="outline" onClick={() => {
          void onCancelUpdate().catch(error => toast.error(error instanceof Error ? error.message : String(error)));
        }}>{t('external.connection.cancelUpdate')}</Button>}
        {status === 'failed' && program?.rollback && onRollback && <Button type="button" size="sm" variant="outline" onClick={() => {
          void onRollback().then(() => toast.info(t('external.manage.stage.resolving')))
            .catch(error => toast.error(error instanceof Error ? error.message : String(error)));
        }}>{t('external.manage.rollback', { version: program.rollback })}</Button>}
        {busy && onCancel && <Button type="button" size="sm" variant="ghost" disabled={cancelling} onClick={onCancel}>{t('external.cancelConnection')}</Button>}
      </div>
    </DropdownMenuContent>
  </DropdownMenu>;
}
