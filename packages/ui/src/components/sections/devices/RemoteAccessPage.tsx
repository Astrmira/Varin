import React from 'react';
import { RemoteInstancesPage } from '@/components/sections/remote-instances/RemoteInstancesPage';
import { PasskeySettings } from '@/components/sections/varin/PasskeySettings';
import { BrowserSessionSignOut } from '@/components/auth/BrowserSessionSignOut';
import { TunnelSettings } from '@/components/sections/varin/TunnelSettings';
import { Section } from '@/components/sections/shared/kit';
import { isDesktopLocalOriginActive, isDesktopShell, isWebRuntime } from '@/lib/desktop';
import { isCapacitorApp } from '@/lib/platform';
import { useDeploymentPolicy } from '@/hooks/useDeploymentPolicy';
import { useI18n } from '@/lib/i18n';
import { RelayNodesSettings } from './RelayNodesSettings';
import { LanAccessSettings } from './LanAccessSettings';
import './remote-access.css';

export function RemoteAccessPage() {
  const { t } = useI18n();
  const localDesktop = isDesktopShell() && isDesktopLocalOriginActive();
  const policy = useDeploymentPolicy();
  const [expanded, setExpanded] = React.useState<'provider' | 'self-hosted'>();
  const [relayRevision, refreshRelay] = React.useReducer(value => value + 1, 0);
  const expansion = (key: 'provider' | 'self-hosted') => ({
    open: expanded === key,
    onOpenChange: (open: boolean) => setExpanded(current => open ? key : current === key ? undefined : current),
  });
  return <RemoteInstancesPage view="access" onRelayChange={refreshRelay} intro={policy === undefined ? null : policy?.ingress?.mode === 'gateway'
    ? <p className="typography-meta text-muted-foreground">{t('settings.connections.managedAccess')}</p> : <>
    {localDesktop && <LanAccessSettings />}
    <Section title={t('settings.remoteAccess.public')} description={t('settings.remoteAccess.publicHelp')}>
      <TunnelSettings only="self-hosted" expansion={expansion('self-hosted')} />
      <TunnelSettings only="provider" expansion={expansion('provider')} />
    </Section>
    <RelayNodesSettings refreshKey={relayRevision} />
    {isWebRuntime() && !isDesktopShell() && !isCapacitorApp() ? <><BrowserSessionSignOut /><PasskeySettings /></> : null}
  </>} />;
}
