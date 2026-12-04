import React from 'react';
import QRCode from 'qrcode';
import { getRuntimeApiBaseUrl, getRuntimeEndpointGeneration, getRuntimeKey, switchRuntimeEndpointSafely, type PendingPairingRecord, type RemoteClientRecord } from '@varin/application-client';
import type { OfficialRelayStatus } from '@varin/application-client/relay-directory';
import { loadHostSettings } from '@/lib/persistence';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import { Btn, Chip, Dot, Info, LeadIcon, Loading, Note, ObjectRow, Pad, Section } from '@/components/sections/shared/kit';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useDeploymentPolicy } from '@/hooks/useDeploymentPolicy';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { copyTextToClipboard } from '@/lib/clipboard';
import { buildPairingConnectionPayload, encodePairingConnectionPayload, type PairingEndpointCandidate } from '@/lib/connectionPayload';
import { getDesktopLanAddress, isDesktopLocalOriginActive, isDesktopShell } from '@/lib/desktop';
import { desktopHostsGet, desktopHostsSet, normalizeHostUrl } from '@/lib/desktopHosts';
import { useI18n } from '@/lib/i18n';
import { formatDateTimeForPreference } from '@/lib/timeFormat';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/useUIStore';
import { RelayNodeEditor } from '@/components/sections/devices/RelayNodesSettings';
import { OfficialRelayConsentDialog, OfficialRelayNotice } from '@/components/sections/devices/OfficialRelaySettings';

const devicePlatformLabel = (platform?: string | null): string | null => {
  switch ((platform || '').toLowerCase()) {
    case 'ios': return 'iOS';
    case 'android': return 'Android';
    case 'macos':
    case 'darwin': return 'macOS';
    case 'windows':
    case 'win32': return 'Windows';
    case 'linux': return 'Linux';
    default: return null;
  }
};

const getRuntimePort = (): number | null => {
  if (typeof window === 'undefined') {
    return null;
  }

  const runtimeApiBaseUrl = getRuntimeApiBaseUrl();
  const portSource = runtimeApiBaseUrl || window.location.href;
  try {
    const port = Number(new URL(portSource).port || window.location.port);
    return Number.isFinite(port) && port > 0 ? port : null;
  } catch {
    const port = Number(window.location.port);
    return Number.isFinite(port) && port > 0 ? port : null;
  }
};

const isLoopbackUrl = (value: string): boolean => {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
};

type PairingScope = 'auto' | 'local' | 'lan' | 'public' | 'relay';

type PairingTransportOptions = {
  localUrl: string | null;
  publicUrl?: string | null | undefined;
  lanUrl: string | null;
  lanListening?: boolean;
  relayAvailable: boolean;
  relayEditable?: boolean;
  officialRelayEnabled?: boolean | undefined;
  officialRelayStatus?: OfficialRelayStatus | undefined;
  // The legacy pairing fallback may use the current origin, including a tunnel.
  lanReportedByHost?: boolean;
};

function PairingCopyRow({ value, copyLabel, label }: { value: string; copyLabel: string; label?: string }) {
  const { t } = useI18n();
  const labelId = React.useId();
  const [copied, setCopied] = React.useState(false);
  const resetTimer = React.useRef<number | undefined>(undefined);
  React.useEffect(() => () => window.clearTimeout(resetTimer.current), []);

  const copy = async () => {
    const result = await copyTextToClipboard(value);
    if (!result.ok) return;
    setCopied(true);
    window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="flex items-center gap-2 rounded-md border border-[var(--interactive-border)] p-2">
      <div className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-baseline sm:gap-2">
        {label ? <span id={labelId} className="typography-meta shrink-0 text-foreground">{label}</span> : null}
        <code className="min-w-0 truncate typography-code text-muted-foreground" title={label ? value : undefined}>{value}</code>
      </div>
      <Button type="button" variant="outline" size="xs" className="!font-normal shrink-0" aria-describedby={label ? labelId : undefined} onClick={() => void copy()}>
        <Icon name={copied ? 'check' : 'file-copy'} className={cn('h-3.5 w-3.5', copied && 'text-[var(--status-success)]')} />
        {copied ? t('settings.remoteInstances.clientAuth.actions.copied') : copyLabel}
      </Button>
    </div>
  );
}

const resolvePairingServerUrl = async (): Promise<string> => {
  const fallback = normalizeHostUrl(getRuntimeApiBaseUrl()) || window.location.origin;
  if (!isDesktopShell() || !isDesktopLocalOriginActive()) {
    return fallback;
  }

  const settings = await loadHostSettings();
  if (settings?.desktopLanAccessActive !== true) {
    return fallback;
  }

  const address = await getDesktopLanAddress();
  const port = getRuntimePort();
  if (!address || !port) {
    return fallback;
  }

  return `http://${address}:${port}`;
};

export function RemoteDeviceAccessPage({ intro }: { intro?: React.ReactNode }) {
  const { t } = useI18n();
  const timeFormatPreference = useUIStore(state => state.timeFormatPreference);
  const { clientAuth } = useRuntimeAPIs();
  const policy = useDeploymentPolicy();
  const showPairing = Boolean(clientAuth && policy !== undefined && policy?.ingress?.mode !== 'gateway');
  const isLocalHost = isDesktopShell() && getRuntimeKey() === 'local';
  const [remoteClients, setRemoteClients] = React.useState<RemoteClientRecord[]>([]);
  const [pendingPairings, setPendingPairings] = React.useState<PendingPairingRecord[]>([]);
  const [remoteClientsLoading, setRemoteClientsLoading] = React.useState(false);
  const [rename, setRename] = React.useState<{ id: string; label: string } | null>(null);
  const [renaming, setRenaming] = React.useState(false);
  const [deviceScope, setDeviceScope] = React.useState<{ id: string; label: string; scope: 'auto' | 'lan' | 'relay' }>();
  const [savingScope, setSavingScope] = React.useState(false);
  const [remoteClientError, setRemoteClientError] = React.useState<string | null>(null);
  const [pairingUrl, setPairingUrl] = React.useState<string | null>(null);
  // The pairing session shown in the QR dialog; used to auto-close the dialog
  // once the device redeems it (the pairing leaves the pending list).
  const [createdPairingId, setCreatedPairingId] = React.useState<string | null>(null);
  const [pairingQrDataUrl, setPairingQrDataUrl] = React.useState<string | null>(null);
  // "Add a device" dialog: a configure phase (name + transport + fallback) then a
  // result phase (QR + link). The QR only ever shows inside this dialog.
  const [addDeviceOpen, setAddDeviceOpen] = React.useState(false);
  const [addDevicePhase, setAddDevicePhase] = React.useState<'configure' | 'result'>('configure');
  const [addDeviceCreating, setAddDeviceCreating] = React.useState(false);
  const [addDeviceTransport, setAddDeviceTransport] = React.useState<PairingScope>('auto');
  const [pairingExpiry, setPairingExpiry] = React.useState<string>();
  const [pairingExpired, setPairingExpired] = React.useState(false);
  const [pairingSummary, setPairingSummary] = React.useState<'' | 'lan' | 'public' | 'relay' | 'local' | 'lanRelay' | 'lanPublic' | 'publicRelay' | 'all'>('');
  const [relayNodeOpen, setRelayNodeOpen] = React.useState(false);
  const [relayConsentOpen, setRelayConsentOpen] = React.useState(false);
  const relayMissingFromInvite = addDeviceTransport === 'auto' && Boolean(pairingUrl)
    && ['local', 'lan', 'public', 'lanPublic'].includes(pairingSummary);
  const [pairingRenewed, setPairingRenewed] = React.useState(false);
  const [transportOptions, setTransportOptions] = React.useState<PairingTransportOptions | null>(null);
  const revokedClientCount = React.useMemo(() => remoteClients.filter((client) => Boolean(client.revokedAt)).length, [remoteClients]);

  const loadRemoteClients = React.useCallback(async (options?: { silent?: boolean }) => {
    if (!clientAuth) return;
    if (!options?.silent) setRemoteClientsLoading(true);
    if (!options?.silent) setRemoteClientError(null);
    try {
      // Pending fetch failure returns null (NOT []) so a transient blip neither
      // blanks the pending list nor fakes a "pairing redeemed" signal for the
      // QR dialog's auto-close below.
      const [clients, pending] = await Promise.all([
        clientAuth.listClients(),
        clientAuth.listPendingPairings().catch(() => null),
      ]);
      setRemoteClients(clients);
      if (pending) setPendingPairings(pending);
    } catch (err) {
      // A silent poll must not surface a transient error over the live list.
      if (!options?.silent) setRemoteClientError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!options?.silent) setRemoteClientsLoading(false);
    }
  }, [clientAuth]);

  React.useEffect(() => {
    if (!addDeviceOpen || !createdPairingId) return;
    const paired = remoteClients.find(client => client.pairingId === createdPairingId);
    if (paired) {
      setAddDeviceOpen(false);
      setCreatedPairingId(null);
      toast.success(t('settings.remoteInstances.clientAuth.addDevice.connectedToast'), { description: paired.label });
    }
  }, [addDeviceOpen, createdPairingId, remoteClients, t]);

  React.useEffect(() => {
    if (!addDeviceOpen || !pairingExpiry) return;
    const timer = window.setTimeout(() => setPairingExpired(true), Math.max(0, Date.parse(pairingExpiry) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [addDeviceOpen, pairingExpiry]);

  const cancelPendingPairing = React.useCallback(async (id: string) => {
    if (!clientAuth) return;
    try {
      await clientAuth.cancelPairing(id);
      setPendingPairings((prev) => prev.filter((entry) => entry.id !== id));
      await loadRemoteClients({ silent: true });
    } catch (err) {
      setRemoteClientError(err instanceof Error ? err.message : String(err));
    }
  }, [clientAuth, loadRemoteClients]);

  // Load on mount, then poll while the page is visible so a device that redeems
  // a pairing link shows up in the list without reopening settings.
  React.useEffect(() => {
    if (!clientAuth) return;
    void loadRemoteClients();
    const interval = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      void loadRemoteClients({ silent: true });
    }, 5_000);
    return () => window.clearInterval(interval);
  }, [clientAuth, loadRemoteClients]);

  // Available direct transports for the create dialog. The server is authoritative
  // for LAN reachability (derived from its bind, not the UI origin), so "Local
  // network" works even when the UI is opened on localhost. Falls back to the
  // client-side guess if the endpoint is unavailable.
  const resolveTransportOptions = React.useCallback(async (): Promise<PairingTransportOptions> => {
    if (clientAuth?.getPairingTransports) {
      try {
        const transports = await clientAuth.getPairingTransports();
        return {
          localUrl: transports.local,
          lanUrl: transports.lan,
          publicUrl: transports.external,
          lanListening: transports.lanListening,
          relayAvailable: transports.relayAvailable,
          relayEditable: transports.relayEditable === true,
          officialRelayEnabled: transports.officialRelayEnabled,
          officialRelayStatus: transports.officialRelayStatus,
          lanReportedByHost: true,
        };
      } catch {
        // fall through to the client-side guess
      }
    }
    const port = getRuntimePort();
    const localUrl = port ? `http://127.0.0.1:${port}` : (isLoopbackUrl(window.location.origin) ? window.location.origin : null);
    let lanUrl: string | null = null;
    try {
      const resolved = normalizeHostUrl(await resolvePairingServerUrl());
      lanUrl = resolved && !isLoopbackUrl(resolved) ? resolved : null;
    } catch {
      // keep null
    }
    // The relay needs a server-side endpoint (VARIN_RELAY_URL) the client cannot see, so it is not offered.
    return { localUrl, lanUrl, relayAvailable: false };
  }, [clientAuth]);

  const createPairingLink = React.useCallback(async (options: PairingTransportOptions, scope: PairingScope, previous?: string | null) => {
    if (!clientAuth) return;
    setRemoteClientError(null);
    setAddDeviceCreating(true);
    try {
      const resolvedScope = scope === 'auto' && !options.lanUrl && !options.publicUrl && !options.relayAvailable
        ? 'local' : scope;
      const includeRelay = resolvedScope === 'relay' || (resolvedScope === 'auto' && options.relayAvailable);
      const serverUrl = resolvedScope === 'public' ? options.publicUrl : resolvedScope === 'local'
        ? options.localUrl : options.lanUrl ?? options.publicUrl ?? (options.officialRelayEnabled ? options.localUrl : null);
      const { pairing, server } = await clientAuth.createPairingSession({
        allowedClientKinds: ['mobile', 'desktop'],
        scope: resolvedScope,
        serverUrl: serverUrl ?? undefined,
        includeRelay,
        includeDirect: resolvedScope !== 'relay' && Boolean(serverUrl),
        includeLanCandidates: (resolvedScope === 'auto' || resolvedScope === 'lan') && Boolean(options.lanReportedByHost && options.lanUrl),
      });
      const candidates = server.candidates as PairingEndpointCandidate[];
      const encoded = encodePairingConnectionPayload(buildPairingConnectionPayload({
        pairingId: pairing.id,
        secret: pairing.secret,
        label: server.label,
        serverId: server.serverId,
        fingerprint: pairing.fingerprint ?? undefined,
        expiresAt: pairing.expiresAt,
        candidates,
      }));
      const lan = candidates.some(candidate => candidate.type === 'lan' && !isLoopbackUrl(candidate.url));
      const relay = candidates.some(candidate => candidate.type === 'relay');
      const publicDirect = candidates.some(candidate => candidate.type === 'tunnel');
      const local = !lan && !relay && !publicDirect;
      const qr = local ? null : await QRCode.toDataURL(encoded, { width: 1024, margin: 2, errorCorrectionLevel: 'L' });
      if (previous && !pairingExpired) {
        await clientAuth.cancelPairing(previous);
        setPairingRenewed(true);
      }
      setPairingUrl(encoded);
      setPairingQrDataUrl(qr);
      setCreatedPairingId(pairing.id);
      setPairingExpiry(pairing.expiresAt);
      setPairingExpired(false);
      if (lan) setPairingSummary(relay ? (publicDirect ? 'all' : 'lanRelay') : (publicDirect ? 'lanPublic' : 'lan'));
      else setPairingSummary(publicDirect ? (relay ? 'publicRelay' : 'public') : (relay ? 'relay' : 'local'));
      setAddDevicePhase('result');
      await loadRemoteClients({ silent: true });
    } catch (err) {
      setRemoteClientError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddDeviceCreating(false);
    }
  }, [clientAuth, loadRemoteClients, pairingExpired]);

  const openAddDevice = React.useCallback(async () => {
    setPairingUrl(null);
    setPairingQrDataUrl(null);
    setCreatedPairingId(null);
    setPairingExpiry(undefined);
    setPairingExpired(false);
    setPairingSummary('');
    setPairingRenewed(false);
    setRemoteClientError(null);
    setTransportOptions(null);
    setAddDeviceTransport('auto');
    setAddDevicePhase('result');
    setAddDeviceCreating(true);
    setAddDeviceOpen(true);
    const options = await resolveTransportOptions();
    setTransportOptions(options);
    await createPairingLink(options, 'auto');
  }, [createPairingLink, resolveTransportOptions]);

  const revokeRemoteClient = React.useCallback(async (client: RemoteClientRecord) => {
    if (!clientAuth) return;
    const isLocalDesktopClient = isLocalHost && client.clientKind === 'desktop-local';
    const generation = getRuntimeEndpointGeneration();
    const apiBaseUrl = getRuntimeApiBaseUrl();
    setRemoteClientError(null);
    try {
      await clientAuth.revokeClient(client.id);
      if (generation !== getRuntimeEndpointGeneration()) return;
      if (isLocalDesktopClient) {
        const config = await desktopHostsGet();
        if (generation !== getRuntimeEndpointGeneration()) return;
        await desktopHostsSet({
          hosts: config.hosts,
          defaultHostId: config.defaultHostId,
          initialHostChoiceCompleted: config.initialHostChoiceCompleted,
          localClientToken: null,
        });
        setRemoteClients((clients) => clients.map((entry) => entry.id === client.id
          ? { ...entry, revokedAt: new Date().toISOString() }
          : entry));
        if (generation === getRuntimeEndpointGeneration()) {
          await switchRuntimeEndpointSafely({ apiBaseUrl, clientToken: null, runtimeKey: 'local' });
        }
        return;
      }
      await loadRemoteClients();
    } catch (err) {
      setRemoteClientError(err instanceof Error ? err.message : String(err));
    }
  }, [clientAuth, isLocalHost, loadRemoteClients]);

  const purgeRevokedRemoteClients = React.useCallback(async () => {
    if (!clientAuth) return;
    setRemoteClientError(null);
    try {
      await clientAuth.purgeRevokedClients();
      await loadRemoteClients();
    } catch (err) {
      setRemoteClientError(err instanceof Error ? err.message : String(err));
    }
  }, [clientAuth, loadRemoteClients]);

  return (
    <SettingsPageLayout title={t('settings.page.remoteAccess.title')}>
      {intro}
      {clientAuth && (
        <Section
          title={t('settings.remoteInstances.clientAuth.title')}
          titleAccessory={<Info>{t('settings.remoteInstances.clientAuth.description')}</Info>}
          item="remote-instances.client-auth"
          actions={<>
            {revokedClientCount > 0 ? <Btn kind="ghost" sm onClick={() => void purgeRevokedRemoteClients()}>
              {t('settings.remoteInstances.clientAuth.actions.clearRevoked')}
            </Btn> : null}
            {showPairing && <Btn sm icon="add" onClick={() => void openAddDevice()}>
              {t('settings.remoteInstances.clientAuth.actions.addDevice')}
            </Btn>}
          </>}
          after={remoteClientError ? <Note kind="err">{remoteClientError}</Note> : null}
        >
          {remoteClientsLoading && remoteClients.length === 0 && pendingPairings.length === 0 ? (
            <Loading label={t('settings.remoteInstances.clientAuth.state.loading')} />
          ) : remoteClients.length === 0 && pendingPairings.length === 0 ? (
            remoteClientError ? null : <Pad><span className="typography-meta text-muted-foreground">{t('settings.remoteInstances.clientAuth.state.empty')}</span></Pad>
          ) : (
            <>
              {pendingPairings.map(pending => <ObjectRow key={`pending-${pending.id}`} lead={<LeadIcon name="qr-code" />}
                title={pending.label || t('settings.remoteInstances.clientAuth.field.labelPlaceholder')}
                description={<span className="inline-flex flex-wrap items-center gap-x-2">
                  <Dot state="warn" />
                  {t('settings.remoteInstances.clientAuth.state.pending')}
                  {pending.usesRelay ? <> · {t('settings.remoteInstances.clientAuth.state.viaRelay')}</> : null}
                </span>}
                end={<Btn kind="ghost" sm onClick={() => void cancelPendingPairing(pending.id)}>
                    {t('settings.common.actions.cancel')}
                  </Btn>} />)}
              {remoteClients.map((client) => {
                const isLocalDesktopClient = isLocalHost && client.clientKind === 'desktop-local';
                // Live presence: the server refreshes lastUsedAt on every
                // authenticated request (writes throttled to 60s), so a
                // device with activity in the last 90s is connected NOW.
                // The list polls every 5s, keeping this fresh.
                const lastUsedMs = client.lastUsedAt ? Date.parse(client.lastUsedAt) : Number.NaN;
                const isOnline = !client.revokedAt
                  && (isLocalDesktopClient || (Number.isFinite(lastUsedMs) && Date.now() - lastUsedMs < 90_000));
                const statusText = client.revokedAt
                  ? t('settings.remoteInstances.clientAuth.state.revoked')
                  : isOnline
                    ? (client.lastTransport === 'relay' && !isLocalDesktopClient
                      ? t('settings.remoteInstances.clientAuth.state.connectedRelay')
                      : t('settings.remoteInstances.clientAuth.state.connectedDirect'))
                    : Number.isFinite(lastUsedMs)
                      ? t('settings.remoteInstances.clientAuth.lastUsed', {
                          date: formatDateTimeForPreference(lastUsedMs, timeFormatPreference, {
                            month: 'short',
                            day: 'numeric',
                            hour: 'numeric',
                            minute: '2-digit',
                          }),
                        })
                      : t('settings.remoteInstances.clientAuth.neverUsed');
                const platform = devicePlatformLabel(client.devicePlatform);
                const icon = client.clientKind === 'mobile' ? 'smartphone' : client.clientKind === 'browser' ? 'global' : 'computer';
                return <ObjectRow key={client.id} item={`client-access:${client.id}`} lead={<LeadIcon name={icon} />}
                  title={<>
                    <span className="min-w-0">{client.label}</span>
                    {isLocalDesktopClient ? <Chip tiny>{t('settings.remoteInstances.clientAuth.state.thisDevice')}</Chip> : null}
                  </>}
                  description={<span className="inline-flex flex-wrap items-center gap-x-2">
                    <Dot state={isOnline ? 'ok' : 'off'} />
                    <span>{platform ? `${platform} · ${statusText}` : statusText}</span>
                  </span>}
                  end={client.revokedAt ? null : <div className="flex items-center gap-1">
                    {showPairing && clientAuth?.setClientConnectionScope && (client.clientKind === 'mobile' || client.clientKind === 'desktop')
                      && <Btn kind="ghost" sm onClick={() => {
                        setRemoteClientError(null);
                        const scope = client.connectionAccess?.scope;
                        setDeviceScope({ id: client.id, label: client.label, scope: scope === 'relay' || scope === 'auto' ? scope : !scope && client.usesRelay ? 'relay' : 'lan' });
                      }}>{t('settings.remoteInstances.clientAuth.addDevice.range')}</Btn>}
                    {clientAuth?.renameClient && <Btn kind="ghost" sm onClick={() => setRename({ id: client.id, label: client.label })}>
                      {t('settings.common.actions.rename')}
                    </Btn>}
                    <Btn kind="ghost-danger" sm onClick={() => void revokeRemoteClient(client)}>
                      {t('settings.remoteInstances.clientAuth.actions.revoke')}
                    </Btn>
                  </div>} />;
              })}
            </>
          )}
        </Section>
      )}
      {deviceScope && <Dialog open onOpenChange={open => { if (!open && !savingScope) setDeviceScope(undefined); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('settings.remoteInstances.clientAuth.addDevice.range')}</DialogTitle>
            <DialogDescription>{deviceScope.label}</DialogDescription>
          </DialogHeader>
          <form className="space-y-3" onSubmit={async event => {
            event.preventDefault();
            if (savingScope || !clientAuth?.setClientConnectionScope) return;
            const generation = getRuntimeEndpointGeneration();
            setSavingScope(true);
            setRemoteClientError(null);
            try {
              const updated = await clientAuth.setClientConnectionScope(deviceScope.id, deviceScope.scope);
              if (generation === getRuntimeEndpointGeneration()) setRemoteClients(list => list.map(client => client.id === updated.id ? updated : client));
              setDeviceScope(undefined);
            } catch (cause) { setRemoteClientError(cause instanceof Error ? cause.message : String(cause)); }
            finally { setSavingScope(false); }
          }}>
            <select aria-label={t('settings.remoteInstances.clientAuth.addDevice.range')}
              className="h-9 w-full rounded-md border border-border bg-background px-2"
              value={deviceScope.scope} onChange={event => setDeviceScope({ ...deviceScope, scope: event.target.value as 'auto' | 'lan' | 'relay' })}>
              {(['auto', 'lan', 'relay'] as const).map(scope => <option key={scope} value={scope}>{t(`settings.remoteInstances.clientAuth.addDevice.scope.${scope}`)}</option>)}
            </select>
            {remoteClientError && <p role="alert" className="typography-meta text-[var(--status-error)]">{remoteClientError}</p>}
            <div className="flex justify-end"><Button type="submit" disabled={savingScope}>{t('settings.common.actions.saveChanges')}</Button></div>
          </form>
        </DialogContent>
      </Dialog>}
      {rename && <Dialog open onOpenChange={open => { if (!open && !renaming) setRename(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('settings.common.actions.rename')}</DialogTitle></DialogHeader>
          <form className="space-y-3" onSubmit={async event => {
            event.preventDefault();
            if (renaming || !rename.label.trim() || !clientAuth?.renameClient) return;
            setRenaming(true);
            setRemoteClientError(null);
            try {
              const updated = await clientAuth.renameClient(rename.id, rename.label);
              setRemoteClients(clients => clients.map(client => client.id === updated.id ? updated : client));
              setRename(null);
            } catch (error) {
              setRemoteClientError(error instanceof Error ? error.message : String(error));
            } finally {
              setRenaming(false);
            }
          }}>
            <Input autoFocus value={rename.label} aria-label={t('settings.remoteInstances.clientAuth.field.labelPlaceholder')}
              onChange={event => setRename({ ...rename, label: event.target.value })} />
            {remoteClientError && <p role="alert" className="typography-meta text-[var(--status-error)]">{remoteClientError}</p>}
            <Button type="submit" disabled={renaming || !rename.label.trim()}>{t('settings.common.actions.saveChanges')}</Button>
          </form>
        </DialogContent>
      </Dialog>}
      {showPairing && <Dialog open={addDeviceOpen} onOpenChange={setAddDeviceOpen}>
        <DialogContent className={addDevicePhase === 'result' ? 'sm:max-w-lg' : 'sm:max-w-md'}>
          <DialogHeader>
            <DialogTitle>{addDevicePhase === 'result' ? t('settings.remoteInstances.clientAuth.qrDialogTitle') : t('settings.remoteInstances.clientAuth.actions.addDevice')}</DialogTitle>
            <DialogDescription>{pairingExpired
              ? t('settings.remoteInstances.clientAuth.addDevice.expired')
              : pairingSummary && addDevicePhase === 'result'
                ? t(`settings.remoteInstances.clientAuth.addDevice.summary.${pairingSummary}`)
                : t('settings.remoteInstances.clientAuth.addDevice.subtitle')}</DialogDescription>
          </DialogHeader>
          {addDevicePhase === 'configure' && transportOptions ? (
            <form className="space-y-4" onSubmit={event => {
              event.preventDefault();
              void createPairingLink(transportOptions, addDeviceTransport, createdPairingId);
            }}>
              <label className="block space-y-1">
                <span className="typography-ui-label">{t('settings.remoteInstances.clientAuth.addDevice.range')}</span>
                <select className="h-9 w-full rounded-md border border-border bg-background px-2"
                  value={addDeviceTransport} onChange={event => setAddDeviceTransport(event.target.value as PairingScope)}>
                  {([
                    ['auto', true], ['local', transportOptions.localUrl], ['lan', transportOptions.lanUrl],
                    ['public', transportOptions.publicUrl], ['relay', transportOptions.relayAvailable],
                  ] as const).filter(([, available]) => available).map(([scope]) => (
                    <option key={scope} value={scope}>{t(`settings.remoteInstances.clientAuth.addDevice.scope.${scope}`)}</option>
                  ))}
                </select>
              </label>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" size="xs" disabled={addDeviceCreating}
                  onClick={() => setAddDevicePhase('result')}>{t('settings.common.actions.cancel')}</Button>
                <Button type="submit" size="xs" disabled={addDeviceCreating}>{t('settings.remoteInstances.clientAuth.addDevice.create')}</Button>
              </div>
            </form>
          ) : (
            <div className="space-y-3">
              {addDeviceCreating ? <p role="status" className="text-center typography-meta">{t('common.loading')}</p> : null}
              {pairingQrDataUrl && !pairingExpired ? (
                <div className="flex justify-center">
                  <img src={pairingQrDataUrl} alt={t('settings.remoteInstances.clientAuth.qrAlt')} className="w-full max-w-[420px] rounded-md bg-white p-4" />
                </div>
              ) : null}
              {pairingUrl && !pairingExpired ? (
                <PairingCopyRow value={pairingUrl} copyLabel={t('settings.remoteInstances.clientAuth.actions.copyLink')} />
              ) : null}
              {pairingRenewed && <p role="status" className="typography-meta text-muted-foreground">{t('settings.officialRelay.linkRenewed')}</p>}
              {transportOptions?.relayEditable && (!transportOptions.relayAvailable || relayMissingFromInvite) && <Button type="button" variant="outline" size="xs"
                onClick={() => setRelayNodeOpen(true)}>{t('settings.relayNodes.add')}</Button>}
              {transportOptions?.officialRelayEnabled === false && (!transportOptions.relayAvailable || relayMissingFromInvite) && <Button type="button" variant="outline" size="xs" disabled={addDeviceCreating}
                onClick={() => setRelayConsentOpen(true)}>{t('settings.officialRelay.enable')}</Button>}
              {transportOptions?.relayAvailable && relayMissingFromInvite && !addDeviceCreating
                && <p role="status" className="typography-meta text-muted-foreground">{t('settings.relayNodes.inviteFallback')}</p>}
              {transportOptions?.lanReportedByHost && transportOptions.lanUrl && (pairingSummary.startsWith('lan') || pairingSummary === 'all') && !pairingExpired ? (
                <PairingCopyRow value={transportOptions.lanUrl}
                  label={t('settings.remoteInstances.clientAuth.field.lanAddress')}
                  copyLabel={t('settings.remoteInstances.clientAuth.actions.copyAddress')} />
              ) : null}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {transportOptions && <Button variant="ghost" size="xs" disabled={addDeviceCreating}
                    onClick={() => setAddDevicePhase('configure')}>{t('settings.remoteInstances.clientAuth.addDevice.range')}</Button>}
                  {(pairingExpired || !pairingUrl) && transportOptions && !addDeviceCreating && (
                    <Button variant="outline" size="xs" onClick={() => void createPairingLink(transportOptions, addDeviceTransport, createdPairingId)}>
                      {t('settings.remoteInstances.clientAuth.addDevice.refresh')}
                    </Button>
                  )}
                </div>
                <Button type="button" size="xs" onClick={() => setAddDeviceOpen(false)}>{t('settings.remoteInstances.clientAuth.addDevice.done')}</Button>
              </div>
            </div>
          )}
          <OfficialRelayNotice status={transportOptions?.officialRelayStatus} />
          {remoteClientError && <p role="alert" className="typography-meta text-[var(--status-error)]">{remoteClientError}</p>}
        </DialogContent>
      </Dialog>}
      {relayNodeOpen && <RelayNodeEditor onClose={() => setRelayNodeOpen(false)} onSaved={() => {
        if (!transportOptions) return;
        const options = { ...transportOptions, relayAvailable: true };
        setTransportOptions(options);
        void createPairingLink(options, addDeviceTransport, createdPairingId);
      }} />}
      {relayConsentOpen && <OfficialRelayConsentDialog onClose={() => setRelayConsentOpen(false)} onEnabled={status => {
        if (!transportOptions) return;
        const options = { ...transportOptions, officialRelayEnabled: status.enabled,
          officialRelayStatus: status.officialRelayStatus, relayAvailable: status.relayAvailable };
        setTransportOptions(options);
        setAddDeviceTransport('auto');
        void createPairingLink(options, 'auto', createdPairingId);
      }} />}
    </SettingsPageLayout>
  );
}
