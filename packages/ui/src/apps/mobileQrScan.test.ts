import { afterEach, describe, expect, test, vi } from 'vitest';

import { encodePairingConnectionPayload, buildPairingConnectionPayload } from '@/lib/connectionPayload';

import { focusConnectionCamera, parseConnectionPayload, scanConnectionImage, scanConnectionQr } from './mobileQrScan';

const hostEncPubJwk = { kty: 'EC', crv: 'P-256', x: 'eHhY', y: 'eVlZ' } as const;

describe('parseConnectionPayload', () => {
  test('parses bare http(s) URLs', () => {
    expect(parseConnectionPayload('https://oc.example')).toEqual({ url: 'https://oc.example' });
    expect(parseConnectionPayload('  http://192.168.1.10:2606 ')).toEqual({ url: 'http://192.168.1.10:2606' });
  });

  test('parses a v2 pairing link with direct + relay candidates', () => {
    const url = encodePairingConnectionPayload(buildPairingConnectionPayload({
      pairingId: 'pair_abc',
      secret: 'one-time',
      label: 'My Desktop',
      candidates: [
        { type: 'lan', url: 'http://192.168.1.20:4096', priority: 10 },
        { type: 'relay', relayUrl: 'wss://relay.example/ws', serverId: 'srv_1', hostEncPubJwk, priority: 30 },
      ],
    }));
    const payload = parseConnectionPayload(url);
    if (!payload || !('pairing' in payload)) throw new Error('expected a pairing payload');
    expect(payload.pairing.pairingId).toBe('pair_abc');
    expect(payload.pairing.secret).toBe('one-time');
    expect(payload.pairing.candidates.map((c) => c.type)).toEqual(['lan', 'relay']);
  });

  test('accepts a pairing link through the Android string fallback', () => {
    const url = encodePairingConnectionPayload(buildPairingConnectionPayload({
      pairingId: 'pair_android',
      secret: 'one-time',
      candidates: [{ type: 'lan', url: 'http://192.168.1.20:4096', priority: 10 }],
    })).replace('varin://connect', 'Varin://CONNECT');
    const payload = parseConnectionPayload(url);
    expect(payload && 'pairing' in payload ? payload.pairing.pairingId : null).toBe('pair_android');
  });

  test('rejects non-connection and legacy/relay-offer payloads', () => {
    expect(parseConnectionPayload('')).toBeNull();
    expect(parseConnectionPayload('hello world')).toBeNull();
    expect(parseConnectionPayload('varin://connect')).toBeNull();
    expect(parseConnectionPayload('varin://session/abc')).toBeNull();
    // Legacy v1 direct links are no longer accepted.
    expect(parseConnectionPayload('varin://connect?v=1&server=http%3A%2F%2F192.168.1.10%3A2606&token=tok')).toBeNull();
    // Legacy relay-offer format (mode=relay + fragment) is no longer accepted.
    expect(parseConnectionPayload('varin://connect?v=1&mode=relay#offer=eyJ2IjoxfQ')).toBeNull();
  });
});

describe('scanConnectionQr', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: originalWindow });
  });

  test.each(['android', 'ios'])('uses the in-page scanner on %s and cleans up after a result', async (platform) => {
    const listeners = new Map<string, (event: { barcodes?: Array<{ rawValue?: string }> }) => void>();
    let removeCalls = 0;
    let stopCalls = 0;
    let oneShotScanCalls = 0;
    const remove = () => { removeCalls += 1; };
    const stopScan = async () => { stopCalls += 1; };
    const scan = async () => { oneShotScanCalls += 1; return { barcodes: [] }; };
    const plugin = {
      requestPermissions: vi.fn(async () => ({ camera: 'granted' })),
      scan,
      stopScan,
      startScan: vi.fn(async () => {
        listeners.get('barcodesScanned')?.({ barcodes: [{ rawValue: 'https://varin.example' }] });
      }),
      addListener: vi.fn((event: string, callback: (info: { barcodes?: Array<{ rawValue?: string }> }) => void) => {
        listeners.set(event, callback);
        return Promise.resolve({ remove });
      }),
    };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { Capacitor: { getPlatform: () => platform, Plugins: { BarcodeScanner: plugin } } },
    });

    expect(await scanConnectionQr()).toEqual({ status: 'ok', url: 'https://varin.example' });
    expect(plugin.startScan).toHaveBeenCalledWith({ formats: ['QR_CODE'], resolution: 2 });
    expect(oneShotScanCalls).toBe(0);
    expect(stopCalls).toBe(1);
    expect(removeCalls).toBe(2);
  });

  test('stops a preview that finishes opening after the user leaves', async () => {
    let previewInstalled = false;
    let finishStartup!: () => void;
    let beginStartup!: () => void;
    const starting = new Promise<void>(resolve => { beginStartup = resolve; });
    const showPreview = vi.fn();
    const stopScan = vi.fn(async () => { previewInstalled = false; });
    const plugin = {
      requestPermissions: vi.fn(async () => ({ camera: 'granted' })),
      startScan: vi.fn(() => new Promise<void>(resolve => {
        beginStartup();
        finishStartup = () => { previewInstalled = true; resolve(); };
      })),
      stopScan,
      addListener: vi.fn(async () => ({ remove: vi.fn(() => undefined) })),
    };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { Capacitor: { getPlatform: () => 'android', Plugins: { BarcodeScanner: plugin } } },
    });
    const controller = new AbortController();
    const result = scanConnectionQr({ signal: controller.signal, onPreview: showPreview });
    await starting;
    controller.abort();
    finishStartup();

    expect(await result).toEqual({ status: 'cancelled' });
    expect(stopScan).toHaveBeenCalledOnce();
    expect(showPreview).not.toHaveBeenCalled();
    expect(previewInstalled).toBe(false);
  });

  test('offers a fallback without asking for permission when a device has no camera', async () => {
    const plugin = {
      isSupported: vi.fn(async () => ({ supported: false })),
      requestPermissions: vi.fn(), startScan: vi.fn(), stopScan: vi.fn(), addListener: vi.fn(),
    };
    Object.defineProperty(globalThis, 'window', {
      configurable: true, value: { Capacitor: { Plugins: { BarcodeScanner: plugin } } },
    });

    expect(await scanConnectionQr()).toEqual({ status: 'unsupported' });
    expect(plugin.requestPermissions).not.toHaveBeenCalled();
    expect(plugin.startScan).not.toHaveBeenCalled();
  });

  test('forwards focus only while the preview owns the camera', async () => {
    const listeners = new Map<string, (event: { barcodes?: Array<{ rawValue?: string }> }) => void>();
    let showPreview!: () => void;
    const preview = new Promise<void>(resolve => { showPreview = resolve; });
    const focusAt = vi.fn(async () => ({ focused: true }));
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { Capacitor: { Plugins: { BarcodeScanner: {
        focusAt, startScan: async () => {}, stopScan: async () => {},
        addListener: (name: string, listener: (event: { barcodes?: Array<{ rawValue?: string }> }) => void) => {
          listeners.set(name, listener);
          return { remove: () => { listeners.delete(name); } };
        },
      } } } },
    });
    const scan = scanConnectionQr({ onPreview: showPreview });
    await preview;
    expect(await focusConnectionCamera(0.3, 0.6)).toBe(true);
    expect(focusAt).toHaveBeenCalledWith({ x: 0.3, y: 0.6 });
    listeners.get('barcodesScanned')?.({ barcodes: [{ rawValue: 'https://varin.example' }] });
    await scan;
    expect(await focusConnectionCamera(0.5, 0.5)).toBe(false);
    expect(focusAt).toHaveBeenCalledOnce();
  });
});

describe('scanConnectionImage', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const pairing = (expiresAt?: string) => encodePairingConnectionPayload(buildPairingConnectionPayload({
    pairingId: 'fixture', secret: 'one-time', expiresAt,
    candidates: [{ type: 'lan', url: 'http://192.0.2.25:57123' }],
  }));

  test.each([
    { status: 'not-found' },
    { status: 'invalid' },
    { status: 'ok' },
    { status: 'pairing' },
    { status: 'expired' },
  ])('uses native decoding and returns $status for a selected picture', async ({ status }) => {
    const values = status === 'not-found' ? [] : ['unrelated QR'];
    if (status === 'ok' || status === 'pairing' || status === 'expired') values.push('https://unrelated.example');
    if (status === 'pairing') values.push(pairing());
    if (status === 'expired') {
      const now = Date.now();
      values.push(pairing(new Date(now + 60_000).toISOString()));
      vi.spyOn(Date, 'now').mockReturnValue(now + 120_000);
    }
    const readBarcodesFromImageData = vi.fn(async () => ({ barcodes: values.map(rawValue => ({ rawValue })) }));
    vi.stubGlobal('window', { Capacitor: { Plugins: { BarcodeScanner: {
      readBarcodesFromImageData, startScan: vi.fn(), stopScan: vi.fn(), addListener: vi.fn(),
    } } } });
    vi.stubGlobal('FileReader', class {
      result = 'data:image/jpeg;base64,cGhvdG8=';
      onload?: () => void;
      readAsDataURL() { this.onload?.(); }
    });
    expect(await scanConnectionImage(new File(['photo'], 'photo.jpg'))).toMatchObject({ status });
    expect(readBarcodesFromImageData).toHaveBeenCalledWith({ data: 'cGhvdG8=', formats: ['QR_CODE'] });
  });
});
