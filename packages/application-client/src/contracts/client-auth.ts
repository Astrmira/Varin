import type { OfficialRelayStatus } from '../relay-directory.js';

export interface PushSubscribePayload {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  origin?: string;
  /** Runtime surface for presence-aware routing. */
  platform?: string;
}

export interface PushUnsubscribePayload {
  endpoint: string;
}

export interface ApnsTokenPayload {
  token: string;
  /** Client-side Host target bound to this authenticated registration, echoed only to this token. */
  hostKey?: string;
  /** 'ios' (APNs) or 'android' (FCM) — lets the relay route the token to the right service. */
  platform?: string;
  /**
   * APNs environment the token belongs to: 'sandbox' for Xcode/dev-signed installs,
   * 'production' for TestFlight/App Store. Omitted when unknown (server defaults to production).
   */
  environment?: 'sandbox' | 'production';
}

export interface PushAPI {
  getVapidPublicKey(): Promise<{ publicKey: string } | null>;
  subscribe(payload: PushSubscribePayload): Promise<{ ok: true } | null>;
  unsubscribe(payload: PushUnsubscribePayload): Promise<{ ok: true } | null>;
  setVisibility(payload: { visible: boolean; platform?: string }): Promise<{ ok: true } | null>;
  /** Register a native iOS APNs device token (Capacitor mobile app only). */
  registerApnsToken(payload: ApnsTokenPayload): Promise<{ ok: true } | null>;
  unregisterApnsToken(payload: ApnsTokenPayload): Promise<{ ok: true } | null>;
}

export interface MobileDevice {
  id: string;
  name: string;
  platform: 'ios' | 'android' | 'unknown';
  appVersion?: string | null;
  pushProvider?: string | null;
  pushEnabled: boolean;
  enabled: boolean;
  createdAt: number;
  lastSeenAt?: number | null;
  lastPushSuccessAt?: number | null;
  lastPushFailureAt?: number | null;
}

export interface MobilePairStartResult {
  pairingToken: string;
  expiresAt: number;
  serverUrl: string | null;
  qrPayload: {
    serverUrl: string | null;
    pairingToken: string;
  };
}

export interface MobileTestPushResult {
  ok: boolean;
  sent?: number;
  failed?: number;
  reason?: string;
}

export interface MobileAPI {
  startPairing(payload?: { serverUrl?: string }): Promise<MobilePairStartResult | null>;
  listDevices(): Promise<{ devices: MobileDevice[] } | null>;
  deleteDevice(deviceId: string): Promise<{ ok: true; deleted: boolean } | null>;
  sendTestPush(deviceId: string): Promise<MobileTestPushResult | null>;
}

export type RemoteClientConnectionRoute =
  | { kind: 'local' | 'lan' | 'public' | 'peer' | 'official' | 'direct' }
  | { kind: 'relay'; name?: string };

export interface RemoteClientRecord {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  expiresAt?: string | null;
  clientKind?: string | null;
  profile?: string | null;
  capabilities?: string[];
  allowedDirectories?: string[];
  authMethod?: string | null;
  /** Pairing session this client was created from, when authMethod is 'pairing'. */
  pairingId?: string | null;
  deviceName?: string | null;
  devicePlatform?: string | null;
  deviceModel?: string | null;
  appVersion?: string | null;
  usesRelay?: boolean;
  connectionAccess?: { scope: 'auto' | 'lan' | 'local' | 'public' | 'relay' };
  /** Transport that carried the device's most recent authenticated request. */
  lastTransport?: 'relay' | 'direct' | null;
  lastRoute?: RemoteClientConnectionRoute;
}

// A pairing link that has been created but not yet redeemed by a device.
export interface PendingPairingRecord {
  id: string;
  label?: string;
  fingerprint?: string | null;
  expiresAt?: string;
  usesRelay?: boolean;
}

export interface RemoteClientCreateResult {
  client: RemoteClientRecord;
  token: string;
}

export interface RemoteClientRevokeResult {
  revoked: boolean;
  client?: RemoteClientRecord;
}

export interface RemoteClientPurgeRevokedResult {
  purged: number;
}

export interface PairingSessionCreateResult {
  /** HTTPS browser URL; the one-time secret is only in its fragment. */
  browserUrl?: string;
  pairing: {
    id: string;
    label?: string;
    fingerprint?: string | null;
    expiresAt?: string;
    secret: string;
    clientExpiresAt?: string | null;
  };
  server: {
    label: string;
    serverId?: string;
    // Transport candidates for the pairing-v2 payload. Shape matches
    // PairingEndpointCandidate in `@/lib/connectionPayload` (direct lan/tunnel or
    // relay); left as a structural type here so this contract file stays leaf.
    candidates: Array<Record<string, unknown>>;
  };
}

export interface ClientAuthAPI {
  listClients(): Promise<RemoteClientRecord[]>;
  createClient(input?: {
    label?: string;
    expiresAt?: string | null;
    clientKind?: string | null;
    dedupeKey?: string | null;
    profile?: string | null;
    capabilities?: string[];
    allowedDirectories?: string[];
  }): Promise<RemoteClientCreateResult>;
  // Creates a one-time pairing session (pairing v2). `serverUrl` is the
  // externally reachable URL to advertise as the direct candidate (the desktop
  // UI talks to its server over loopback, so it must supply the LAN URL); the
  // server folds in a relay candidate when its relay host is enabled.
  createPairingSession(input?: {
    label?: string;
    allowedClientKinds?: Array<'mobile' | 'desktop' | 'browser'>;
    /** Browser links require an explicit device lifetime; null retains until revoked. */
    clientExpiresAt?: string | null;
    /** One-time link expiration, independent of device lifetime. */
    expiresAt?: string;
    serverUrl?: string;
    /** Include all addresses on which the Host listens for LAN pairing. */
    includeLanCandidates?: boolean;
    // Per-link transport choice. `includeRelay: true` adds the relay candidate
    // and enables the relay host on demand; `false` omits it; omitted keeps the
    // legacy "relay only if already enabled" behavior. `includeDirect: false`
    // produces a relay-only link (no direct candidate).
    includeRelay?: boolean;
    includeDirect?: boolean;
    scope?: 'auto' | 'local' | 'lan' | 'public' | 'relay';
  }): Promise<PairingSessionCreateResult>;
  purgeRevokedClients(): Promise<RemoteClientPurgeRevokedResult>;
  revokeClient(id: string): Promise<RemoteClientRevokeResult>;
  renameClient?(id: string, label: string): Promise<RemoteClientRecord>;
  setClientConnectionScope?(id: string, scope: 'auto' | 'lan' | 'relay'): Promise<RemoteClientRecord>;
  // Pairing links created but not yet redeemed (the "pending devices" list).
  listPendingPairings(): Promise<PendingPairingRecord[]>;
  cancelPairing(id: string): Promise<{ cancelled: boolean }>;
  // Direct transports the server can be reached on, for the create-device dialog.
  // LAN reflects the server's actual bind, independent of the UI origin.
  // The Host reports the configured, enabled routes available for pairing.
  getPairingTransports(): Promise<{ local: string | null; lan: string | null; lanListening?: boolean; external?: string | null; relayAvailable: boolean; relayEditable?: boolean; officialRelayEnabled?: boolean; officialRelayStatus?: OfficialRelayStatus }>;
}
