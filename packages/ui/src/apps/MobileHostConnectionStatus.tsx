import React from 'react';
import { Popover } from '@base-ui/react/popover';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';

import { MobileHostConnectionContext } from './mobileHostConnectionContext';

export function MobileHostConnectionStatus() {
  const status = React.useContext(MobileHostConnectionContext);
  const { t } = useI18n();
  if (!status) return null;
  const className = 'flex min-h-7 shrink-0 items-center gap-1 rounded-md px-2 typography-micro text-muted-foreground hover:bg-interactive-hover';
  const attempt = status.state === 'offline' ? status.offlineAttempt : undefined;
  if (status.state !== 'connected') {
    const reason = attempt?.kind === 'http' ? t('mobile.connect.probe.http', { status: attempt.status })
      : attempt ? t(`mobile.connect.probe.${attempt.kind}`) : null;
    return <button type="button" className={className}
      disabled={status.state === 'reconnecting'} onClick={status.state === 'needs-login' ? status.login : status.retry}
      aria-live="polite">{reason ? `${reason} · ${t('common.retry')}` : t(`mobile.link.${status.state}`)}</button>;
  }
  return <Popover.Root onOpenChange={open => { if (open) status.measure(); }}>
    <Popover.Trigger className={className}>
      <span aria-hidden className="size-1.5 rounded-full bg-[var(--status-success)]" />
      {(status.route === 'relay' && status.relayName ? t('mobile.link.route.relay') + ' · ' + status.relayName
        : t(status.route === 'peer' || status.route === 'official' ? `mobile.link.route.${status.route}` : 'mobile.link.connected'))}{status.latency === undefined ? '' : ` · ${status.latency} ms`}
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner side="top" align="end" sideOffset={6} className="z-50">
        <Popover.Popup className={cn('rounded-xl border border-border bg-popover px-3 py-2 shadow-lg', 'typography-small')}>
          <p className="font-medium">{status.name}</p>
          <p className="text-muted-foreground">{t(`mobile.link.route.${status.route}`)}</p>
          <button type="button" onClick={status.manage} className="mt-2 text-primary">{t('mobile.menu.instances')}</button>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
