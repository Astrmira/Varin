import React from 'react';
import QRCode from 'qrcode';
import { getRuntimeApiBaseUrl, getRuntimeEndpointGeneration, getRuntimeKey, switchRuntimeEndpointSafely, type PendingPairingRecord, type RemoteClientRecord } from '@varin/application-client';
import { loadHostSettings } from '@/lib/persistence';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import { Btn, Chip, Dot, Info, LeadIcon, Loading, Note, ObjectRow, Pad, Section } from '@/components/sections/shared/kit';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Radio } from '@/components/ui/radio';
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

type PairingTransportOptions = {
  localUrl: string | null;
  lanUrl: string | null;
  lanListening?: boolean;
  relayAvailable: boolean;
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
  const [remoteClientLabel, setRemoteClientLabel] = React.useState('');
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
  const [addDeviceTransport, setAddDeviceTransport] = React.useState<'local' | 'lan' | 'relay'>('relay');
  const [addDeviceFallback, setAddDeviceFallback] = React.useState(true);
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

  // Auto-close the QR/link dialog once the device connects: the pairing session
  // is single-use, so it leaving the pending list means it was redeemed (or
  // expired/cancelled — the dialog is stale either way). Armed only after the
  // pairing has been SEEN in the pending list — the result phase renders before
  // the refreshed list arrives, and closing on that stale "absent" would blink
  // the dialog shut immediately. Successful-fetch-only updates keep transient
  // poll failures from faking the disappearance.
  const pairingSeenPendingRef = React.useRef(false);
  React.useEffect(() => {
    if (!addDeviceOpen || addDevicePhase !== 'result' || !createdPairingId) return;
    if (pendingPairings.some((pending) => pending.id === createdPairingId)) {
      pairingSeenPendingRef.current = true;
      return;
    }
    if (!pairingSeenPendingRef.current) return;
    setCreatedPairingId(null);
    setAddDeviceOpen(false);
    // Celebrate only an actual redeem (a client minted from this pairing exists);
    // an expired or cancelled session closes the stale dialog silently.
    if (remoteClients.some((client) => client.pairingId === createdPairingId)) {
      toast.success(t('settings.remoteInstances.clientAuth.addDevice.connectedToast'));
    }
  }, [addDeviceOpen, addDevicePhase, createdPairingId, pendingPairings, remoteClients, t]);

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
          lanListening: transports.lanListening,
          relayAvailable: transports.relayAvailable,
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

  const openAddDevice = React.useCallback(async () => {
    setRemoteClientError(null);
    setPairingUrl(null);
    setPairingQrDataUrl(null);
    setCreatedPairingId(null);
    setTransportOptions(null);
    setAddDevicePhase('configure');
    setAddDeviceFallback(true);
    setAddDeviceOpen(true);
    const opts = await resolveTransportOptions();
    setTransportOptions(opts);
    // "Anywhere" (relay, with home-network preference) is the right default when
    // the server has a relay; otherwise fall back to the narrower options.
    setAddDeviceTransport(opts.relayAvailable ? 'relay' : opts.lanUrl ? 'lan' : 'local');
  }, [resolveTransportOptions]);

  const createPairingLink = React.useCallback(async () => {
    if (!clientAuth?.createPairingSession || !transportOptions) return;
    setRemoteClientError(null);
    setAddDeviceCreating(true);
    try {
      const label = remoteClientLabel.trim() || undefined;
      // Map the chosen transport (+ fallback) to the per-link candidate request.
      let serverUrl: string | undefined;
      let includeRelay: boolean;
      let includeDirect = true;
      if (addDeviceTransport === 'local') {
        serverUrl = transportOptions.localUrl ?? undefined;
        includeRelay = false;
      } else if (addDeviceTransport === 'lan') {
        serverUrl = transportOptions.lanUrl ?? undefined;
        includeRelay = addDeviceFallback && transportOptions.relayAvailable;
      } else if (addDeviceFallback && transportOptions.lanUrl) {
        // Relay, but prefer the local network when available: carry both.
        serverUrl = transportOptions.lanUrl;
        includeRelay = true;
      } else {
        // Relay only.
        includeDirect = false;
        includeRelay = true;
      }
      const { pairing, server } = await clientAuth.createPairingSession({
        label,
        allowedClientKinds: ['mobile', 'desktop'],
        serverUrl,
        includeRelay,
        includeDirect,
        includeLanCandidates: addDeviceTransport !== 'local' && includeDirect && Boolean(transportOptions.lanReportedByHost),
      });
      const payload = buildPairingConnectionPayload({
        pairingId: pairing.id,
        secret: pairing.secret,
        // The typed name (`label`) is the per-device label shown in THIS server's
        // device list; it already went to createPairingSession above. The payload
        // label is what the paired device names its connection by, which must be
        // the issuing server's name (hostname), not the device's own name.
        label: server.label,
        serverId: server.serverId,
        fingerprint: pairing.fingerprint ?? undefined,
        expiresAt: pairing.expiresAt,
        candidates: server.candidates as unknown as PairingEndpointCandidate[],
      });
      const encoded = encodePairingConnectionPayload(payload);
      setPairingUrl(encoded);
      // Pairing payloads are dense (multiple transport candidates + the relay
      // E2EE key), so render at high resolution with low error-correction.
      setPairingQrDataUrl(await QRCode.toDataURL(encoded, { width: 1024, margin: 2, errorCorrectionLevel: 'L' }));
      pairingSeenPendingRef.current = false;
      setCreatedPairingId(pairing.id);
      setAddDevicePhase('result');
      // Loads the pending list including this pairing BEFORE the result phase
      // polls it, so the auto-close effect sees "present -> gone" transitions.
      await loadRemoteClients({ silent: true });
    } catch (err) {
      setRemoteClientError(err instanceof Error ? err.message : String(err));
    } finally {
      setAddDeviceCreating(false);
    }
  }, [clientAuth, transportOptions, addDeviceTransport, addDeviceFallback, remoteClientLabel, loadRemoteClients]);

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
                  end={client.revokedAt ? null : <Btn kind="ghost-danger" sm onClick={() => void revokeRemoteClient(client)}>
                    {t('settings.remoteInstances.clientAuth.actions.revoke')}
                  </Btn>} />;
              })}
            </>
          )}
        </Section>
      )}
      {showPairing && <Dialog open={addDeviceOpen} onOpenChange={setAddDeviceOpen}>
        <DialogContent className={addDevicePhase === 'result' ? 'sm:max-w-lg' : 'sm:max-w-md'}>
          <DialogHeader>
            <DialogTitle>{addDevicePhase === 'result' ? t('settings.remoteInstances.clientAuth.qrDialogTitle') : t('settings.remoteInstances.clientAuth.actions.addDevice')}</DialogTitle>
            {/* Configure phase: what this dialog will produce. Result phase: what
                to do with the QR code that is now on screen. */}
            <DialogDescription>{addDevicePhase === 'result' ? t('settings.remoteInstances.clientAuth.qrScanHint') : t('settings.remoteInstances.clientAuth.addDevice.subtitle')}</DialogDescription>
          </DialogHeader>
          {addDevicePhase === 'configure' ? (
            <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void createPairingLink(); }}>
              <Input
                className="h-8"
                value={remoteClientLabel}
                onChange={(event) => setRemoteClientLabel(event.target.value)}
                placeholder={t('settings.remoteInstances.clientAuth.field.labelPlaceholder')}
                autoFocus
              />
              <div className="space-y-1.5">
                <p className="typography-ui-label text-foreground">{t('settings.remoteInstances.clientAuth.addDevice.transportLabel')}</p>
                {transportOptions?.lanListening !== undefined ? (
                  <p className="typography-meta text-muted-foreground">{t(
                    !transportOptions.lanListening
                      ? 'settings.remoteInstances.clientAuth.lan.loopback'
                      : transportOptions.lanUrl
                        ? 'settings.remoteInstances.clientAuth.lan.listening'
                        : 'settings.remoteInstances.clientAuth.lan.noAddress',
                  )}</p>
                ) : null}
                {/* Ordered by how likely a first-time user is to want each option;
                    "Anywhere" is the default. Every option explains its outcome in
                    plain words — "relay" appears only inside the description. */}
                <div role="radiogroup" aria-label={t('settings.remoteInstances.clientAuth.addDevice.transportLabel')} className="space-y-1.5">
                  {([
                    {
                      key: 'relay' as const,
                      label: t('settings.remoteInstances.clientAuth.addDevice.transport.relay'),
                      // Unavailable means the server has no relay endpoint; say how to get one.
                      hint: transportOptions && !transportOptions.relayAvailable
                        ? t('settings.remoteInstances.clientAuth.addDevice.transport.relayUnavailable')
                        : t('settings.remoteInstances.clientAuth.addDevice.transport.relayHint'),
                      available: Boolean(transportOptions?.relayAvailable),
                    },
                    { key: 'lan' as const, label: t('settings.remoteInstances.clientAuth.addDevice.transport.lan'), hint: t('settings.remoteInstances.clientAuth.addDevice.transport.lanHint'), available: Boolean(transportOptions?.lanUrl) },
                    { key: 'local' as const, label: t('settings.remoteInstances.clientAuth.addDevice.transport.local'), hint: t('settings.remoteInstances.clientAuth.addDevice.transport.localHint'), available: Boolean(transportOptions?.localUrl) },
                  ]).map((option) => {
                    const selected = addDeviceTransport === option.key;
                    return (
                      <div
                        key={option.key}
                        className={cn('flex items-start gap-2 py-0.5', option.available ? 'cursor-pointer' : 'opacity-45')}
                        onClick={() => { if (option.available) setAddDeviceTransport(option.key); }}
                        role="presentation"
                      >
                        <Radio
                          checked={selected}
                          disabled={!option.available}
                          onChange={() => setAddDeviceTransport(option.key)}
                          ariaLabel={option.label}
                          className="mt-0.5"
                        />
                        <div className="min-w-0">
                          <p className={cn('typography-ui-label font-normal', selected ? 'text-foreground' : 'text-foreground/70')}>{option.label}</p>
                          <p className="typography-meta text-muted-foreground">{option.hint}</p>
                        </div>
                      </div>
                    );
                  })}
                </div>
                {addDeviceTransport === 'lan' && transportOptions?.relayAvailable ? (
                  <label className="flex w-fit cursor-pointer items-center gap-2 pt-1">
                    <Checkbox checked={addDeviceFallback} onChange={setAddDeviceFallback} ariaLabel={t('settings.remoteInstances.clientAuth.addDevice.fallback.relay')} />
                    <span className="typography-meta text-muted-foreground">{t('settings.remoteInstances.clientAuth.addDevice.fallback.relay')}</span>
                  </label>
                ) : null}
                {addDeviceTransport === 'relay' && transportOptions?.lanUrl ? (
                  <label className="flex w-fit cursor-pointer items-center gap-2 pt-1">
                    <Checkbox checked={addDeviceFallback} onChange={setAddDeviceFallback} ariaLabel={t('settings.remoteInstances.clientAuth.addDevice.fallback.preferLocal')} />
                    <span className="typography-meta text-muted-foreground">{t('settings.remoteInstances.clientAuth.addDevice.fallback.preferLocal')}</span>
                  </label>
                ) : null}
              </div>
              {remoteClientError ? <p className="typography-meta text-[var(--status-error)]">{remoteClientError}</p> : null}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" size="xs" className="!font-normal" onClick={() => setAddDeviceOpen(false)} disabled={addDeviceCreating}>{t('settings.common.actions.cancel')}</Button>
                <Button type="submit" size="xs" className="!font-normal" disabled={addDeviceCreating || !transportOptions}>{t('settings.remoteInstances.clientAuth.addDevice.create')}</Button>
              </div>
            </form>
          ) : (
            <div className="space-y-3">
              {pairingQrDataUrl ? (
                <div className="flex justify-center">
                  <img src={pairingQrDataUrl} alt={t('settings.remoteInstances.clientAuth.qrAlt')} className="w-full max-w-[420px] rounded-md bg-white p-4" />
                </div>
              ) : null}
              {pairingUrl ? (
                <PairingCopyRow value={pairingUrl} copyLabel={t('settings.common.actions.copyAll')} />
              ) : null}
              {transportOptions?.lanReportedByHost && transportOptions.lanUrl ? (
                <PairingCopyRow
                  value={transportOptions.lanUrl}
                  label={t('settings.remoteInstances.clientAuth.field.lanAddress')}
                  copyLabel={t('settings.remoteInstances.clientAuth.actions.copyAddress')}
                />
              ) : null}
              <div className="flex justify-end">
                <Button type="button" size="xs" className="!font-normal" onClick={() => setAddDeviceOpen(false)}>{t('settings.remoteInstances.clientAuth.addDevice.done')}</Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>}
    </SettingsPageLayout>
  );
}
