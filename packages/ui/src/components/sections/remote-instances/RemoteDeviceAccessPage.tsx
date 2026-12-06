import React from 'react';
import QRCode from 'qrcode';
import { getRuntimeApiBaseUrl, getRuntimeEndpointGeneration, getRuntimeKey, switchRuntimeEndpointSafely, type DesktopLanFirewallBlock, type PendingPairingRecord, type RemoteClientRecord } from '@varin/application-client';
import type { OfficialRelayStatus } from '@varin/application-client/relay-directory';
import { loadHostSettings } from '@/lib/persistence';
import { SettingsPageLayout } from '@/components/sections/shared/SettingsPageLayout';
import { Btn, Chip, Dot, Info, LeadIcon, Loading, Note, ObjectRow, Pad, Section } from '@/components/sections/shared/kit';
import { Icon } from '@/components/icon/Icon';
import { toast } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useDeploymentPolicy } from '@/hooks/useDeploymentPolicy';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { copyTextToClipboard } from '@/lib/clipboard';
import { buildPairingConnectionPayload, encodePairingConnectionPayload, type PairingEndpointCandidate } from '@/lib/connectionPayload';
import { getDesktopLanAddress, getDesktopLanFirewallBlock, isDesktopLocalOriginActive, isDesktopShell } from '@/lib/desktop';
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

function PairingQrImage({ src, alt, enlarged }: { src: string; alt: string; enlarged?: boolean }) {
  const frameRef = React.useRef<HTMLSpanElement>(null);
  const imageRef = React.useRef<HTMLImageElement>(null);
  React.useLayoutEffect(() => {
    const frame = frameRef.current;
    const image = imageRef.current;
    if (!frame || !image) return;
    // The source has one pixel per QR module. Keep modules an integer number of screen pixels wide.
    const resize = () => {
      if (!image.naturalWidth) return;
      const ratio = window.devicePixelRatio || 1;
      const scale = Math.floor(frame.clientWidth * ratio / image.naturalWidth);
      image.style.width = scale > 0 ? `${image.naturalWidth * scale / ratio}px` : '100%';
    };
    const observer = new ResizeObserver(resize);
    observer.observe(frame);
    image.addEventListener('load', resize);
    window.addEventListener('resize', resize);
    resize();
    return () => {
      observer.disconnect();
      image.removeEventListener('load', resize);
      window.removeEventListener('resize', resize);
    };
  }, [src]);
  return <span ref={frameRef} className="mx-auto block w-full" style={enlarged ? { width: 'min(100%, 640px, calc(100dvh - 7rem))' } : undefined}>
    <img ref={imageRef} src={src} alt={alt} className="mx-auto block aspect-square w-full rounded-md bg-white [image-rendering:pixelated]" />
  </span>;
}

function PairingQrCode({ src }: { src: string }) {
  const { t } = useI18n();
  const title = t('settings.remoteInstances.clientAuth.qrAlt');
  const enlarge = t('settings.remoteInstances.clientAuth.enlargeQr');
  return (
    <Dialog>
      <DialogTrigger aria-label={enlarge} className="mx-auto flex w-full max-w-[380px] cursor-zoom-in flex-col items-center gap-2 rounded-md text-muted-foreground hover:text-foreground">
        <PairingQrImage src={src} alt="" />
        <span className="inline-flex items-center gap-1.5 typography-meta">
          <Icon name="fullscreen" className="size-4" />{enlarge}
        </span>
      </DialogTrigger>
      <DialogContent className="sk-layer max-w-[688px] p-3 sm:p-6">
        <DialogHeader className="pr-7"><DialogTitle>{title}</DialogTitle></DialogHeader>
        <PairingQrImage src={src} alt={title} enlarged />
      </DialogContent>
    </Dialog>
  );
}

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

function PairingLanFirewallNotice({ address }: { address: string }) {
  const { t } = useI18n();
  const [block, setBlock] = React.useState<DesktopLanFirewallBlock | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    void getDesktopLanFirewallBlock(address).then(result => {
      if (!cancelled) setBlock(result);
    });
    return () => { cancelled = true; };
  }, [address]);

  if (!block) return null;
  return <div role="status">
    <Note kind="warn">{t(block.suggestPrivateNetwork ? 'settings.remoteAccess.firewall.blockedPublic' : 'settings.remoteAccess.firewall.blocked', { interfaceName: block.interfaceName })}</Note>
  </div>;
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

export function RemoteDeviceAccessPage({ intro, onRelayChange }: { intro?: React.ReactNode; onRelayChange?: () => void }) {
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
  const [deviceScope, setDeviceScope] = React.useState<{ id: string; label: string; scope: 'auto' | 'lan' | 'relay' | null; current: PairingScope }>();
  const [savingScope, setSavingScope] = React.useState(false);
  const [revoke, setRevoke] = React.useState<RemoteClientRecord>();
  const [revoking, setRevoking] = React.useState(false);
  const [remoteClientError, setRemoteClientError] = React.useState<string | null>(null);
  const [pairingUrl, setPairingUrl] = React.useState<string | null>(null);
  // The pairing session shown in the QR dialog; used to auto-close the dialog
  // once the device redeems it (the pairing leaves the pending list).
  const [createdPairingId, setCreatedPairingId] = React.useState<string | null>(null);
  const [pairingQrDataUrl, setPairingQrDataUrl] = React.useState<string | null>(null);
  const [addDeviceOpen, setAddDeviceOpen] = React.useState(false);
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
    const generation = getRuntimeEndpointGeneration();
    let unusedInvite: string | undefined;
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
      unusedInvite = pairing.id;
      if (generation !== getRuntimeEndpointGeneration()) return;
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
      // Preserve the four-module quiet zone in the shared bitmap.
      const qr = local ? null : await QRCode.toDataURL(encoded, { scale: 1, margin: 4, errorCorrectionLevel: 'L' });
      if (generation !== getRuntimeEndpointGeneration()) return;
      if (previous && !pairingExpired) {
        await clientAuth.cancelPairing(previous);
        setPairingRenewed(true);
      }
      unusedInvite = undefined;
      setPairingUrl(encoded);
      setPairingQrDataUrl(qr);
      setCreatedPairingId(pairing.id);
      setPairingExpiry(pairing.expiresAt);
      setPairingExpired(false);
      if (lan) setPairingSummary(relay ? (publicDirect ? 'all' : 'lanRelay') : (publicDirect ? 'lanPublic' : 'lan'));
      else setPairingSummary(publicDirect ? (relay ? 'publicRelay' : 'public') : (relay ? 'relay' : 'local'));
      setAddDeviceTransport(scope);
      await loadRemoteClients({ silent: true });
    } catch (err) {
      if (generation === getRuntimeEndpointGeneration()) {
        if (unusedInvite) void clientAuth.cancelPairing(unusedInvite).catch(() => {});
        setRemoteClientError(err instanceof Error ? err.message : String(err));
      }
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
    setAddDeviceCreating(true);
    setAddDeviceOpen(true);
    const options = await resolveTransportOptions();
    setTransportOptions(options);
    await createPairingLink(options, 'auto');
  }, [createPairingLink, resolveTransportOptions]);

  const revokeRemoteClient = React.useCallback(async (client: RemoteClientRecord) => {
    if (!clientAuth) return;
    const isLocalDesktopClient = isLocalHost && client.clientKind === 'desktop-local';
    setRevoking(true);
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
          setRevoke(undefined);
          await switchRuntimeEndpointSafely({ apiBaseUrl, clientToken: null, runtimeKey: 'local' });
        }
        return;
      }
      setRevoke(undefined);
      await loadRemoteClients();
    } catch (err) {
      setRemoteClientError(err instanceof Error ? err.message : String(err));
    } finally { setRevoking(false); }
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
          title={t('settings.remoteAccess.devices')}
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
                const route = client.lastRoute;
                const kind = isLocalDesktopClient ? 'local' : route?.kind ?? (client.lastTransport === 'relay' ? 'relay' : 'direct');
                const scope = client.connectionAccess?.scope ?? (client.usesRelay ? 'relay' : 'auto');
                const canEditScope = showPairing && clientAuth.setClientConnectionScope && (client.clientKind === 'mobile' || client.clientKind === 'desktop');
                const statusText = client.revokedAt ? t('settings.remoteInstances.clientAuth.state.revoked')
                  : isOnline ? kind === 'relay' && route?.kind === 'relay' && route.name
                    ? t('settings.remoteAccess.route.namedRelay', { name: route.name })
                    : t(`settings.remoteAccess.route.${kind}`)
                  : Number.isFinite(lastUsedMs)
                    ? t('settings.remoteInstances.clientAuth.lastUsed', {
                      date: formatDateTimeForPreference(lastUsedMs, timeFormatPreference, {
                        month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
                      }),
                    })
                    : t('settings.remoteInstances.clientAuth.neverUsed');
                const platform = devicePlatformLabel(client.devicePlatform);
                const icon = client.clientKind === 'mobile' ? 'smartphone' : client.clientKind === 'browser' ? 'global' : 'computer';
                return <ObjectRow key={client.id} className="remote-access-row" item={`client-access:${client.id}`} lead={<LeadIcon name={icon} />}
                  title={<>
                    <span className="min-w-0">{client.label}</span>
                    {isLocalDesktopClient ? <Chip tiny>{t('settings.remoteInstances.clientAuth.state.thisDevice')}</Chip> : null}
                    {scope !== 'auto' && <Chip tiny>{t(`settings.remoteInstances.clientAuth.addDevice.scope.${scope}`)}</Chip>}
                  </>}
                  description={<span className="inline-flex flex-wrap items-center gap-x-2">
                    <Dot state={isOnline ? 'ok' : 'off'} />
                    <span>{platform ? `${platform} · ${statusText}` : statusText}</span>
                  </span>}
                  end={client.revokedAt ? null : <DropdownMenu>
                    <DropdownMenuTrigger asChild><Btn kind="ghost" sm icon="more" aria-label={t('settings.remoteAccess.actionsFor', { name: client.label })} /></DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {clientAuth.renameClient && <DropdownMenuItem onSelect={() => {
                        setRemoteClientError(null); setRename({ id: client.id, label: client.label });
                      }}>{t('settings.common.actions.rename')}</DropdownMenuItem>}
                      {canEditScope && <DropdownMenuItem onSelect={() => {
                        setRemoteClientError(null);
                        setDeviceScope({ id: client.id, label: client.label, current: scope, scope: scope === 'local' || scope === 'public' ? null : scope });
                      }}>{t('settings.remoteAccess.changeScope')}</DropdownMenuItem>}
                      {(clientAuth.renameClient || canEditScope) && <DropdownMenuSeparator />}
                      <DropdownMenuItem variant="destructive" onSelect={() => { setRemoteClientError(null); setRevoke(client); }}>
                        {t('settings.remoteInstances.clientAuth.actions.revoke')}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>} />;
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
            if (savingScope || !deviceScope.scope || !clientAuth?.setClientConnectionScope) return;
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
            {deviceScope.scope === null && <p className="typography-meta text-muted-foreground">
              {t(`settings.remoteInstances.clientAuth.addDevice.scope.${deviceScope.current}`)}
            </p>}
            <fieldset className="grid gap-1" disabled={savingScope}>
              <legend className="sr-only">{t('settings.remoteInstances.clientAuth.addDevice.range')}</legend>
              {(['auto', 'lan', 'relay'] as const).map(scope => <label key={scope} className="flex cursor-pointer items-start gap-3 rounded-lg p-2 hover:bg-[var(--interactive-hover)]">
                <input type="radio" name="device-scope" checked={deviceScope.scope === scope} className="mt-1 accent-primary"
                  onChange={() => setDeviceScope({ ...deviceScope, scope })} />
                <span><span className="block typography-ui-label">{t(`settings.remoteInstances.clientAuth.addDevice.scope.${scope}`)}</span>
                  <span className="block typography-meta text-muted-foreground">{t(`settings.remoteAccess.scopeHelp.${scope}`)}</span></span>
              </label>)}
            </fieldset>
            {remoteClientError && <p role="alert" className="typography-meta text-[var(--status-error)]">{remoteClientError}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={savingScope} onClick={() => setDeviceScope(undefined)}>{t('settings.common.actions.cancel')}</Button>
              <Button type="submit" disabled={savingScope || !deviceScope.scope || deviceScope.scope === deviceScope.current}>{t('settings.common.actions.saveChanges')}</Button>
            </DialogFooter>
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
      {revoke && <Dialog open onOpenChange={open => { if (!open && !revoking) setRevoke(undefined); }}>
        <DialogContent className="sk-layer">
          <DialogHeader>
            <DialogTitle>{t('settings.remoteAccess.revokeDevice', { name: revoke.label })}</DialogTitle>
            <DialogDescription>{t('settings.remoteAccess.revokeHelp')}</DialogDescription>
          </DialogHeader>
          {remoteClientError && <Note kind="err">{remoteClientError}</Note>}
          <DialogFooter>
            <Button variant="outline" disabled={revoking} onClick={() => setRevoke(undefined)}>{t('settings.common.actions.cancel')}</Button>
            <Button variant="destructive" disabled={revoking} onClick={() => void revokeRemoteClient(revoke)}>{t('settings.remoteInstances.clientAuth.actions.revoke')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>}
      {showPairing && <Dialog open={addDeviceOpen} onOpenChange={setAddDeviceOpen}>
        <DialogContent className="sk-layer sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('settings.remoteInstances.clientAuth.actions.addDevice')}</DialogTitle>
            <DialogDescription>{pairingExpired
              ? t('settings.remoteInstances.clientAuth.addDevice.expired')
              : pairingSummary ? t(`settings.remoteInstances.clientAuth.addDevice.summary.${pairingSummary}`)
                : t('settings.remoteInstances.clientAuth.addDevice.subtitle')}</DialogDescription>
          </DialogHeader>
            <div className="space-y-3">
              {addDeviceCreating ? <p role="status" className="text-center typography-meta">{t('common.loading')}</p> : null}
              {pairingQrDataUrl && !pairingExpired && !addDeviceCreating ? (
                <PairingQrCode src={pairingQrDataUrl} />
              ) : null}
              {pairingUrl && !pairingExpired && !addDeviceCreating ? (
                <PairingCopyRow value={pairingUrl} copyLabel={t('settings.remoteInstances.clientAuth.actions.copyLink')} />
              ) : null}
              {pairingRenewed && <p role="status" className="typography-meta text-muted-foreground">{t('settings.officialRelay.linkRenewed')}</p>}
              {transportOptions && <div className="flex items-center justify-between gap-3">
                <span className="typography-ui-label">{t('settings.remoteAccess.scope')}</span>
                <Select value={addDeviceTransport} disabled={addDeviceCreating}
                  onValueChange={scope => void createPairingLink(transportOptions, scope, createdPairingId)}>
                  <SelectTrigger aria-label={t('settings.remoteAccess.scope')}><SelectValue /></SelectTrigger>
                  <SelectContent align="end">
                    {([
                      ['auto', true], ['local', transportOptions.localUrl], ['lan', transportOptions.lanUrl],
                      ['public', transportOptions.publicUrl], ['relay', transportOptions.relayAvailable],
                    ] as const).map(([value, available]) => available && <SelectItem key={value} value={value}>
                      {t(`settings.remoteInstances.clientAuth.addDevice.scope.${value}`)}
                    </SelectItem>)}
                  </SelectContent>
                </Select>
              </div>}
              {transportOptions && !transportOptions.publicUrl && (!transportOptions.relayAvailable || relayMissingFromInvite)
                && (transportOptions.relayEditable || transportOptions.officialRelayEnabled === false)
                && <Note kind="warn" actions={<>
                  {transportOptions.officialRelayEnabled === false && <Btn sm disabled={addDeviceCreating} onClick={() => setRelayConsentOpen(true)}>{t('settings.officialRelay.enable')}</Btn>}
                  {transportOptions.relayEditable && <Btn sm disabled={addDeviceCreating} onClick={() => setRelayNodeOpen(true)}>{t('settings.relayNodes.add')}</Btn>}
                </>}>{t(transportOptions.lanUrl ? 'settings.remoteAccess.pairLanOnly' : 'settings.remoteAccess.pairLocalOnly')}</Note>}
              {transportOptions?.relayAvailable && relayMissingFromInvite && !addDeviceCreating
                && <p role="status" className="typography-meta text-muted-foreground">{t('settings.relayNodes.inviteFallback')}</p>}
              {transportOptions?.lanReportedByHost && transportOptions.lanUrl && (pairingSummary.startsWith('lan') || pairingSummary === 'all') && !pairingExpired ? (
                <>
                  <PairingCopyRow value={transportOptions.lanUrl}
                    label={t('settings.remoteInstances.clientAuth.field.lanAddress')}
                    copyLabel={t('settings.remoteInstances.clientAuth.actions.copyAddress')} />
                  {addDeviceOpen && isLocalHost && transportOptions.lanListening && (
                    <PairingLanFirewallNotice key={transportOptions.lanUrl} address={new URL(transportOptions.lanUrl).hostname} />
                  )}
                </>
              ) : null}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {(pairingExpired || !pairingUrl) && transportOptions && !addDeviceCreating && (
                    <Button variant="outline" size="xs" onClick={() => void createPairingLink(transportOptions, addDeviceTransport, createdPairingId)}>
                      {t('settings.remoteInstances.clientAuth.addDevice.refresh')}
                    </Button>
                  )}
                </div>
                <Button type="button" size="xs" onClick={() => setAddDeviceOpen(false)}>{t('settings.remoteInstances.clientAuth.addDevice.done')}</Button>
              </div>
            </div>
          <OfficialRelayNotice status={transportOptions?.officialRelayStatus} />
          {remoteClientError && <p role="alert" className="typography-meta text-[var(--status-error)]">{remoteClientError}</p>}
        </DialogContent>
        {relayNodeOpen && <RelayNodeEditor onClose={() => setRelayNodeOpen(false)} onSaved={async () => {
          onRelayChange?.();
          const options = await resolveTransportOptions();
          setTransportOptions(options);
          await createPairingLink(options, addDeviceTransport, createdPairingId);
        }} />}
        {relayConsentOpen && <OfficialRelayConsentDialog onClose={() => setRelayConsentOpen(false)} onEnabled={status => {
          onRelayChange?.();
          if (!transportOptions) return;
          const options = { ...transportOptions, officialRelayEnabled: status.enabled,
            officialRelayStatus: status.officialRelayStatus, relayAvailable: status.relayAvailable };
          setTransportOptions(options);
          void createPairingLink(options, 'auto', createdPairingId);
        }} />}
      </Dialog>}
    </SettingsPageLayout>
  );
}
