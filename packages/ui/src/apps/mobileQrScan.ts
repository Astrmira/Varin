// Connection payload parsing + native QR scanning for the dedicated mobile app.
//
// Both native platforms put the camera behind the WebView. Android's CameraX
// scanner includes its barcode model and works without Google Play Services.

import {
  parsePairingConnectionPayload,
  parsePairingConnectionPayloadString,
  type PairingConnectionPayload,
} from '@/lib/connectionPayload';

export type MobileConnectionPayload = {
  url: string;
  clientToken?: string;
  label?: string;
};

export type MobilePairingPayload = {
  pairing: PairingConnectionPayload;
};

export type QrScanResult =
  | ({ status: 'ok' } & MobileConnectionPayload)
  | ({ status: 'pairing' } & MobilePairingPayload)
  | { status: 'cancelled' }
  | { status: 'unsupported' }
  | { status: 'permission-denied' }
  | { status: 'invalid' }
  | { status: 'expired' }
  | { status: 'failed' };

type ScannedBarcode = { rawValue?: string; displayValue?: string };

type ListenerHandle = { remove: () => void | Promise<void> };

type BarcodeScannerPlugin = {
  isSupported?: () => Promise<{ supported: boolean }>;
  requestPermissions?: () => Promise<{ camera?: string } | undefined>;
  startScan: (options: { formats: string[] }) => Promise<void>;
  stopScan: () => Promise<void>;
  addListener: (
    event: 'barcodesScanned' | 'scanError',
    cb: (info: { barcodes?: ScannedBarcode[]; message?: string }) => void,
  ) => Promise<ListenerHandle> | ListenerHandle;
};

const getScannerPlugin = (): BarcodeScannerPlugin | null => {
  if (typeof window === 'undefined') return null;
  const capacitor = (window as typeof window & {
    Capacitor?: { Plugins?: Record<string, unknown> };
  }).Capacitor;
  const plugin = capacitor?.Plugins?.BarcodeScanner as Partial<BarcodeScannerPlugin> | undefined;
  return plugin && typeof plugin.startScan === 'function' && typeof plugin.stopScan === 'function' && typeof plugin.addListener === 'function'
    ? plugin as BarcodeScannerPlugin : null;
};

export const parseConnectionPayload = (raw: string): MobileConnectionPayload | MobilePairingPayload | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^varin:\/\//i.test(trimmed)) {
    const pairing = parsePairingConnectionPayload(trimmed)
      ?? parsePairingConnectionPayloadString(trimmed);
    return pairing ? { pairing } : null;
  }

  if (/^https?:\/\//i.test(trimmed)) return { url: trimmed };
  return null;
};

export const resultFromRawValue = (raw: string): QrScanResult => {
  const payload = parseConnectionPayload(raw);
  if (!payload) {
    const expired = parsePairingConnectionPayload(raw, true) ?? parsePairingConnectionPayloadString(raw, true);
    return { status: expired ? 'expired' : 'invalid' };
  }
  if ('pairing' in payload) return { status: 'pairing', ...payload };
  return { status: 'ok', ...payload };
};

export async function scanConnectionImage(file: File): Promise<QrScanResult> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return { status: 'failed' };
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const { default: decode } = await import('jsqr');
    const code = decode(data, canvas.width, canvas.height);
    return code ? resultFromRawValue(code.data) : { status: 'invalid' };
  } catch {
    return { status: 'failed' };
  } finally {
    URL.revokeObjectURL(url);
  }
}

const runCameraScan = async (
  plugin: BarcodeScannerPlugin,
  signal: AbortSignal,
  onPreview?: () => void,
): Promise<QrScanResult> => {
  if (signal.aborted) return { status: 'cancelled' };
  if (plugin.isSupported && !(await plugin.isSupported()).supported) return { status: 'unsupported' };
  if (signal.aborted) return { status: 'cancelled' };
  const permission = await plugin.requestPermissions?.();
  if (signal.aborted) return { status: 'cancelled' };
  const camera = permission?.camera;
  if (camera && camera !== 'granted' && camera !== 'limited') return { status: 'permission-denied' };

  let barcodeListener: ListenerHandle | undefined;
  let errorListener: ListenerHandle | undefined;
  let starting: Promise<void> | undefined;
  let settled = false;
  let resolveResult: (result: QrScanResult) => void = () => undefined;
  const result = new Promise<QrScanResult>((resolve) => { resolveResult = resolve; });
  const finish = (scanResult: QrScanResult) => {
    if (settled) return;
    settled = true;
    resolveResult(scanResult);
  };
  const abort = () => finish({ status: 'cancelled' });
  signal.addEventListener('abort', abort, { once: true });

  try {
    const listenerResults = await Promise.allSettled([
      Promise.resolve(plugin.addListener('barcodesScanned', ({ barcodes }) => {
        const barcode = barcodes?.[0];
        const raw = (barcode?.rawValue ?? barcode?.displayValue ?? '').trim();
        if (raw) finish(resultFromRawValue(raw));
      })).then((handle) => { barcodeListener = handle; }),
      Promise.resolve(plugin.addListener('scanError', () => finish({ status: 'failed' })))
        .then((handle) => { errorListener = handle; }),
    ]);

    if (listenerResults.some(({ status }) => status === 'rejected')) {
      finish({ status: 'failed' });
    } else if (!settled) {
      starting = plugin.startScan({ formats: ['QR_CODE'] }).then(() => {
        if (!settled) onPreview?.();
      }).catch(() => finish({ status: 'failed' }));
    }
    return await result;
  } finally {
    signal.removeEventListener('abort', abort);
    // CameraX can finish installing the preview after cancellation.
    await starting;
    await Promise.allSettled([
      Promise.resolve(barcodeListener?.remove()),
      Promise.resolve(errorListener?.remove()),
      starting && plugin.stopScan(),
    ]);
  }
};

let cameraSession: { controller: AbortController; result: Promise<QrScanResult> } | undefined;

export function scanConnectionQr(options?: { signal?: AbortSignal; onPreview?: () => void }): Promise<QrScanResult> {
  const plugin = getScannerPlugin();
  if (!plugin) return Promise.resolve({ status: 'unsupported' });
  if (options?.signal?.aborted) return Promise.resolve({ status: 'cancelled' });
  const previous = cameraSession;
  previous?.controller.abort();
  const controller = new AbortController();
  const abort = () => controller.abort();
  options?.signal?.addEventListener('abort', abort, { once: true });
  const result = (async (): Promise<QrScanResult> => {
    try {
      if (previous) await previous.result;
      return await runCameraScan(plugin, controller.signal, options?.onPreview);
    } catch {
      return { status: controller.signal.aborted ? 'cancelled' : 'failed' };
    } finally {
      options?.signal?.removeEventListener('abort', abort);
      if (cameraSession?.controller === controller) cameraSession = undefined;
    }
  })();
  cameraSession = { controller, result };
  return result;
}
