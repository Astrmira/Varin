import React from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { SettingsActionBar } from '@/components/sections/shared/SettingsActionBar';
import { SettingsFooterContext } from '@/components/sections/shared/settings-context';
import { requestSettingsNavigation } from '@/lib/settings/drafts';
import { SettingsSection, SettingsGroupTitle } from '@/components/sections/shared/SettingsSection';
import { SettingsInfoHint } from '@/components/sections/shared/SettingsInfoHint';
import { Icon } from "@/components/icon/Icon";
import { cn } from '@/lib/utils';
import { useI18n, type I18nKey } from '@/lib/i18n';
import { desktopHostProbe, desktopHostsGet, desktopHostsSet, importDesktopHostPairing, getDesktopHostApiUrl, normalizeHostUrl, probeRelayDesktopHost, redactSensitiveUrl, resolveDesktopHostUrl, type DesktopHost, type HostProbeResult } from '@/lib/desktopHosts';
import { isDesktopShell } from '@/lib/desktop';
import { createHostConnectionsHttpAPI, getRuntimeEndpointGeneration, type DesktopHostsConfig } from '@varin/application-client';

type HeaderDraft = {
  id: string;
  name: string;
  value: string;
};

interface AddressDraft {
  hostId: string | null;
  label: string;
  url: string;
  token: string;
  headers: HeaderDraft[];
}

const createHeaderDraft = (name = '', value = ''): HeaderDraft => ({
  id: typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `header-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  name,
  value,
});

const isReservedRequestHeaderName = (name: string): boolean => name.trim().toLowerCase() === 'authorization';

const buildRequestHeaders = (headers: HeaderDraft[]): Record<string, string> | undefined => {
  const next: Record<string, string> = {};
  for (const header of headers) {
    const name = header.name.trim();
    const value = header.value.trim();
    if (name && value && !isReservedRequestHeaderName(name)) next[name] = value;
  }
  return Object.keys(next).length > 0 ? next : undefined;
};

const readRequestHeaderDrafts = (headers: Record<string, string> | undefined): HeaderDraft[] => {
  return Object.entries(headers || {}).map(([name, value]) => createHeaderDraft(name, value));
};

export function StaticHostDirectory({ resources, resourceAPI, ownerGeneration, navigate }: {
  resources: boolean;
  resourceAPI: Pick<ReturnType<typeof createHostConnectionsHttpAPI>, 'hosts'>;
  ownerGeneration: number;
  navigate(url: string): void;
}) {
  const { t } = useI18n();
  const directConfig = React.useRef<DesktopHostsConfig | null>(null);
  const [directHosts, setDirectHosts] = React.useState<DesktopHost[]>([]);
  // Live reachability per saved host (undefined = probe in flight), mirroring
  // the host switcher's status line so this list is not just dead text.
  const [directHostStatus, setDirectHostStatus] = React.useState<Record<string, HostProbeResult>>({});
  const [directDefaultHostId, setDirectDefaultHostId] = React.useState<string | null>('local');
  const [directLoading, setDirectLoading] = React.useState(true);
  const [directSaving, setDirectSaving] = React.useState(false);
  const directWriting = React.useRef(false);
  const [directImporting, setDirectImporting] = React.useState(false);
  const [addressDraft, setAddressDraft] = React.useState<AddressDraft | null>(null);
  const [directConnectLink, setDirectConnectLink] = React.useState('');
  const [directError, setDirectError] = React.useState<string | null>(null);
  const [directImportDialogOpen, setDirectImportDialogOpen] = React.useState(false);

  const loadDirectHosts = React.useCallback(async () => {
    setDirectLoading(true);
    setDirectError(null);
    try {
      const config = await (resources ? resourceAPI.hosts.get() : desktopHostsGet());
      directConfig.current = config;
      setDirectHosts(config.hosts || []);
      setDirectDefaultHostId(config.defaultHostId || 'local');
    } catch (err) {
      setDirectError(err instanceof Error ? err.message : String(err));
    } finally {
      setDirectLoading(false);
    }
  }, [resources, resourceAPI]);

  React.useEffect(() => {
    void loadDirectHosts();
  }, [loadDirectHosts]);

  const persistDirectHosts = React.useCallback(async (hosts: DesktopHost[], defaultHostId: string | null = directDefaultHostId) => {
    if ((resources || !isDesktopShell()) && ownerGeneration !== getRuntimeEndpointGeneration()) return false;
    if (!directConfig.current || directLoading) { setDirectError(t('settings.connections.readBeforeWrite')); return false; }
    if (directWriting.current) return false;
    directWriting.current = true;
    setDirectSaving(true);
    setDirectError(null);
    try {
      const config = { hosts, defaultHostId, initialHostChoiceCompleted: resources ? directConfig.current?.initialHostChoiceCompleted : true };
      await (resources ? resourceAPI.hosts.set(config) : desktopHostsSet(config));
      setDirectHosts(hosts);
      setDirectDefaultHostId(defaultHostId);
      return true;
    } catch (err) {
      setDirectError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      directWriting.current = false;
      setDirectSaving(false);
    }
  }, [directDefaultHostId, directLoading, ownerGeneration, resources, resourceAPI, t]);

  const closeAddressEditor = () => { setAddressDraft(null); setDirectError(null); };
  const openAddressEditor = (host?: DesktopHost) => {
    setDirectError(null);
    setAddressDraft({ hostId: host?.id ?? null, label: host?.label ?? '', url: host?.apiUrl || host?.url || '',
      token: host?.clientToken ?? '', headers: readRequestHeaderDrafts(host?.requestHeaders) });
  };
  const updateAddress = (changes: Partial<AddressDraft>) => {
    setAddressDraft(current => current ? { ...current, ...changes } : null);
  };
  const editingHost = directHosts.find(host => host.id === addressDraft?.hostId);
  const saveAddress = async () => {
    if (!addressDraft || (addressDraft.hostId && !editingHost)) return false;
    const resolved = resolveDesktopHostUrl(addressDraft.url);
    if (!resolved || (resources && resolved.redeemUrl)) {
      setDirectError(t('desktopHostSwitcher.error.invalidUrl'));
      return false;
    }
    const url = resolved.persistedUrl;
    const id = editingHost?.id ?? (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID() : `host-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const host: DesktopHost = {
      ...editingHost,
      id,
      label: addressDraft.label.trim() || redactSensitiveUrl(url),
      url,
      apiUrl: url,
      clientToken: addressDraft.token.trim() || undefined,
      requestHeaders: buildRequestHeaders(addressDraft.headers),
    };
    const hosts = editingHost ? directHosts.map(saved => saved.id === id ? host : saved) : [host, ...directHosts];
    if (!await persistDirectHosts(hosts)) return false;
    closeAddressEditor();
    if (!resources && resolved.redeemUrl) navigate(resolved.redeemUrl);
    return true;
  };

  const importDirectConnectLink = React.useCallback(async () => {
    if (resources || directImporting || !directConfig.current || directLoading) return false;
    setDirectImporting(true);
    try {
      const imported = await importDesktopHostPairing(directConnectLink, directHosts);
      if (!await persistDirectHosts(imported.hosts, directDefaultHostId)) return false;
      setDirectConnectLink('');
      setDirectError(null);
      setDirectImportDialogOpen(false);
      return true;
    } catch (error) {
      setDirectError(error instanceof Error && error.message === 'invalid-connect-link'
        ? t('settings.remoteInstances.direct.error.invalidConnectLink') : t('desktopHostSwitcher.error.invalidUrl'));
      return false;
    } finally { setDirectImporting(false); }
  }, [resources, directImporting, directLoading, directConnectLink, directDefaultHostId, directHosts, persistDirectHosts, t]);

  const handleRemoveDirectHost = React.useCallback(async (id: string) => {
    const nextHosts = directHosts.filter((host) => host.id !== id);
    const nextDefault = directDefaultHostId === id ? 'local' : directDefaultHostId;
    if (await persistDirectHosts(nextHosts, nextDefault)) {
      setAddressDraft(current => current?.hostId === id ? null : current);
    }
  }, [directDefaultHostId, directHosts, persistDirectHosts]);

  const setDefaultDirectHost = React.useCallback(async (id: string) => {
    await persistDirectHosts(directHosts, id);
  }, [directHosts, persistDirectHosts]);

  // Probe saved hosts whenever the list changes so each row shows a live
  // Connected/Unreachable status like the host switcher does. One pass per
  // list identity — no polling; the row set changes rarely.
  React.useEffect(() => {
    if (directHosts.length === 0) return;
    let cancelled = false;
    void Promise.all(directHosts.map(async (host) => {
      if (resources) {
        const result = host.relay && !host.apiUrl ? { status: 'unreachable' as const, latencyMs: 0 }
          : await resourceAPI.hosts.probe(host).catch((): HostProbeResult => ({ status: 'unreachable', latencyMs: 0 }));
        return [host.id, result] as const;
      }
      const relayProbe = () => probeRelayDesktopHost(host.relay!, { clientToken: host.clientToken || null, requestHeaders: host.requestHeaders || null }).catch((): HostProbeResult => ({ status: 'unreachable', latencyMs: 0 }));
      // Relay-only host: tunnel probe. Multi-transport host: direct first,
      // relay as the away-from-home fallback.
      if (host.relay && !host.apiUrl) {
        return [host.id, await relayProbe()] as const;
      }
      const url = normalizeHostUrl(getDesktopHostApiUrl(host));
      if (!url) {
        return [host.id, host.relay ? await relayProbe() : ({ status: 'unreachable', latencyMs: 0 } as HostProbeResult)] as const;
      }
      const direct = await desktopHostProbe(url, { clientToken: host.clientToken || null, requestHeaders: host.requestHeaders || null })
        .catch((): HostProbeResult => ({ status: 'unreachable', latencyMs: 0 }));
      if (direct.status === 'unreachable' && host.relay) {
        const relayResult = await relayProbe();
        if (relayResult.status === 'ok') return [host.id, relayResult] as const;
      }
      return [host.id, direct] as const;
    })).then((entries) => {
      if (cancelled) return;
      setDirectHostStatus(Object.fromEntries(entries));
    });
    return () => {
      cancelled = true;
    };
  }, [directHosts, resources, resourceAPI]);

  const cancelDirectImport = () => { setDirectImportDialogOpen(false); setDirectConnectLink(''); setDirectError(null); };
  const addressChanged = addressDraft !== null && (!editingHost || (
    addressDraft.label !== editingHost.label || addressDraft.url !== (editingHost.apiUrl || editingHost.url)
    || addressDraft.token !== (editingHost.clientToken || '')
    || JSON.stringify(buildRequestHeaders(addressDraft.headers)) !== JSON.stringify(editingHost.requestHeaders)
  ));
  const setAddressHeaders = (update: (headers: HeaderDraft[]) => HeaderDraft[]) => {
    setAddressDraft(current => current ? { ...current, headers: update(current.headers) } : null);
  };
  return (
    <>
      <SettingsSection
        title={t('settings.remoteInstances.direct.title')}
        info={t('settings.remoteInstances.direct.description')}
        settingsItem="remote-instances.direct-hosts"
        contentClassName="space-y-4"
        headerAction={(
          /* Importing a pairing link is the flagship path; add-by-address is
             the manual fallback. The token-storage note lives in the add
             dialog next to the token field it describes. */
          <div className="flex shrink-0 items-center gap-2">
            {!resources ? <Button type="button" size="xs" className="!font-normal" onClick={() => setDirectImportDialogOpen(true)} disabled={directSaving || directLoading || !directConfig.current}>
              {t('settings.remoteInstances.direct.import.action')}
            </Button> : null}
            <Button type="button" variant="outline" size="xs" className="!font-normal" onClick={() => openAddressEditor()} disabled={directSaving || directLoading || !directConfig.current}>
              <Icon name="add" className="h-3.5 w-3.5" />
              {t('settings.remoteInstances.direct.actions.add')}
            </Button>
          </div>
        )}
      >
          <div className="space-y-2.5">
            {directLoading ? (
              <p className="typography-meta text-muted-foreground">{t('settings.remoteInstances.direct.state.loading')}</p>
            ) : !directConfig.current ? null : directHosts.length === 0 ? (
              <p className="typography-meta text-muted-foreground">{t('settings.remoteInstances.direct.state.empty')}</p>
            ) : directHosts.map((host) => {
              const probe = directHostStatus[host.id];
              const statusKey: I18nKey = !probe
                ? 'desktopHostSwitcher.status.checking'
                : probe.status === 'ok'
                  ? 'desktopHostSwitcher.status.connected'
                  : probe.status === 'auth'
                    ? 'desktopHostSwitcher.status.authRequired'
                    : probe.status === 'update-recommended'
                      ? 'desktopHostSwitcher.status.updateRecommended'
                      : probe.status === 'incompatible'
                        ? 'desktopHostSwitcher.status.incompatible'
                        : probe.status === 'wrong-service'
                          ? 'desktopHostSwitcher.status.wrongService'
                          : 'desktopHostSwitcher.status.unreachable';
              const isOnline = probe?.status === 'ok';
              return (
              <div key={host.id} className="py-1.5">
                <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className={cn(
                          'h-2 w-2 shrink-0 rounded-full',
                          !probe ? 'bg-muted-foreground/30 animate-pulse' : isOnline ? 'bg-[var(--status-success)]' : 'bg-[var(--status-error)]',
                        )} />
                        <p className="typography-ui-label text-foreground truncate">{redactSensitiveUrl(host.label)}</p>
                        {!resources && directDefaultHostId === host.id ? <span className="typography-micro text-muted-foreground shrink-0">{t('desktopHostSwitcher.header.default')}</span> : null}
                        <span className={cn('typography-micro shrink-0', isOnline ? 'text-[var(--status-success)]' : 'text-muted-foreground')}>
                          {resources && host.relay && !host.apiUrl ? t('settings.connections.relayResourceUnsupported') : t(statusKey)}
                          {isOnline && typeof probe?.latencyMs === 'number'
                            ? t('desktopHostSwitcher.status.ping', { ms: Math.max(0, Math.round(probe.latencyMs)) })
                            : ''}
                        </span>
                      </div>
                      <p className={cn('typography-micro text-muted-foreground truncate', host.apiUrl && 'font-mono')}>
                        {host.relay && !host.apiUrl ? t('mobile.connect.relay.badge') : redactSensitiveUrl(host.apiUrl || host.url)}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {!resources ? <Button type="button" variant="ghost" size="xs" className="!font-normal" onClick={() => void setDefaultDirectHost(host.id)} disabled={directSaving || directDefaultHostId === host.id} aria-label={t('desktopHostSwitcher.actions.setAsDefaultAria')}>
                        {directDefaultHostId === host.id ? <Icon name="star-fill" className="h-3.5 w-3.5" /> : <Icon name="star" className="h-3.5 w-3.5" />}
                      </Button> : null}
                      {/* The edit form is URL/token-centric; relay-ONLY hosts have
                          nothing it can edit and are re-imported via a fresh pairing
                          link instead. Multi-transport hosts keep their relay leg
                          through the edit (object spread preserves it). */}
                      {host.relay && !host.apiUrl ? null : (
                        <Button type="button" variant="ghost" size="xs" className="!font-normal" onClick={() => openAddressEditor(host)} disabled={directSaving}>
                          <Icon name="pencil" className="h-3.5 w-3.5" />
                          {t('desktopHostSwitcher.actions.edit')}
                        </Button>
                      )}
                      <Button type="button" variant="ghost" size="xs" className="!font-normal" onClick={() => void handleRemoveDirectHost(host.id)} disabled={directSaving}>
                        <Icon name="delete-bin" className="h-3.5 w-3.5" />
                        {t('settings.common.actions.delete')}
                      </Button>
                    </div>
                </div>
              </div>
              );
            })}
          </div>

          {directError ? <div role="alert" className="space-y-2 typography-meta text-[var(--status-error)]"><p>{directError}</p>{!directConfig.current ? <Button variant="outline" size="sm" disabled={directLoading} onClick={() => void loadDirectHosts()}>{t('settings.common.actions.refresh')}</Button> : null}</div> : null}
      </SettingsSection>

      <Dialog open={addressDraft !== null} onOpenChange={(open) => { if (!open && !directSaving) requestSettingsNavigation(closeAddressEditor); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t(editingHost ? 'desktopHostSwitcher.actions.edit' : 'settings.remoteInstances.direct.actions.add')}</DialogTitle>
            <DialogDescription>{t(editingHost ? 'settings.remoteInstances.direct.description' : 'settings.remoteInstances.direct.addDialog.description')}</DialogDescription>
          </DialogHeader>
          <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void saveAddress(); }}>
            <Input className="h-8" value={addressDraft?.label ?? ''} onChange={(event) => updateAddress({ label: event.target.value })} placeholder={t('settings.remoteInstances.direct.field.labelPlaceholder')} disabled={directSaving} />
            <Input className="h-8" value={addressDraft?.url ?? ''} onChange={(event) => updateAddress({ url: event.target.value })} placeholder={t('settings.remoteInstances.direct.field.urlPlaceholder')} disabled={directSaving} autoFocus />
            <div className="space-y-1">
              <Input className="h-8" value={addressDraft?.token ?? ''} onChange={(event) => updateAddress({ token: event.target.value })} placeholder={t('settings.remoteInstances.direct.field.tokenPlaceholder')} type="password" disabled={directSaving} />
              {resources || !editingHost ? <p className="px-1 typography-micro text-muted-foreground">{t(resources ? 'settings.connections.resourceCredentialsNote' : 'settings.remoteInstances.direct.note')}</p> : null}
            </div>
            <div className="space-y-2">
              <div className="flex items-center gap-1.5">
                <SettingsGroupTitle>{t('settings.remoteInstances.direct.headers.title')}</SettingsGroupTitle>
                <SettingsInfoHint>{t('settings.remoteInstances.direct.headers.description')}</SettingsInfoHint>
              </div>
              {addressDraft?.headers.map((header) => (
                <div key={header.id} className="flex w-full gap-2">
                  <Input className="h-8 font-mono text-xs" value={header.name} onChange={(event) => setAddressHeaders((headers) => headers.map((item) => item.id === header.id ? { ...item, name: event.target.value } : item))} placeholder={t('settings.remoteInstances.direct.headers.field.namePlaceholder')} disabled={directSaving} />
                  <Input className="h-8 font-mono text-xs" value={header.value} onChange={(event) => setAddressHeaders((headers) => headers.map((item) => item.id === header.id ? { ...item, value: event.target.value } : item))} placeholder={t('settings.remoteInstances.direct.headers.field.valuePlaceholder')} type="password" disabled={directSaving} />
                  <button type="button" onClick={() => setAddressHeaders((headers) => headers.filter((item) => item.id !== header.id))} className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-[var(--status-error-background)] hover:text-[var(--status-error)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--interactive-focus-ring)]" aria-label={t('settings.remoteInstances.direct.headers.removeAria')} disabled={directSaving}>
                    <Icon name="close" className="h-4 w-4" />
                  </button>
                </div>
              ))}
              <Button type="button" variant="ghost" size="xs" className="!font-normal" onClick={() => setAddressHeaders((headers) => [...headers, createHeaderDraft()])} disabled={directSaving}>
                <Icon name="add" className="h-3.5 w-3.5" />
                {t('settings.remoteInstances.direct.headers.actions.add')}
              </Button>
            </div>
            <SettingsFooterContext.Provider value={null}><SettingsActionBar dirty={addressChanged} saving={directSaving} onSave={saveAddress} onCancel={closeAddressEditor} saveDisabled={!addressDraft?.url.trim()} saveLabel={editingHost ? undefined : t('settings.remoteInstances.direct.actions.add')} error={directError} /></SettingsFooterContext.Provider>
          </form>
        </DialogContent>
      </Dialog>

      {!resources ? <Dialog open={directImportDialogOpen} onOpenChange={(open) => { if (open) setDirectImportDialogOpen(true); else if (!directSaving && !directImporting) requestSettingsNavigation(cancelDirectImport); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('settings.remoteInstances.direct.import.action')}</DialogTitle>
            <DialogDescription>{t('settings.remoteInstances.direct.import.description')}</DialogDescription>
          </DialogHeader>
          <form className="space-y-3" onSubmit={(event) => { event.preventDefault(); void importDirectConnectLink(); }}>
            <Input className="h-8" value={directConnectLink} onChange={(event) => setDirectConnectLink(event.target.value)} placeholder={t('settings.remoteInstances.direct.import.placeholder')} disabled={directSaving} autoFocus />
            <SettingsFooterContext.Provider value={null}><SettingsActionBar dirty={directImportDialogOpen} saving={directSaving || directImporting} onSave={importDirectConnectLink} onCancel={cancelDirectImport} saveDisabled={!directConnectLink.trim()} saveLabel={t('settings.remoteInstances.direct.import.action')} error={directError} /></SettingsFooterContext.Provider>
          </form>
        </DialogContent>
      </Dialog> : null}
    </>
  );
}
