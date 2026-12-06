import React from 'react';
import { AnimatePresence, motion } from 'motion/react';

import { BusyDots } from '@/components/chat/message/parts/BusyDots';
import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useMotionLevel } from '@/hooks/usePrefersReducedMotion';
import { useI18n } from '@/lib/i18n';
import { MobileConnectionError, MobileConnectionHeader, MobileServerForm } from './MobileConnectionForms';
import { getConnectionLabel, type UseMobileConnection } from './mobileConnections';
import { focusConnectionCamera, resultFromRawValue, scanConnectionImage, scanConnectionQr, type QrScanResult } from './mobileQrScan';

type View = 'camera' | 'album' | 'paste' | 'target' | 'paused';

export function MobilePairingPage({ open, opening = false, conn, onClose }: {
  open: boolean;
  opening?: boolean;
  conn: UseMobileConnection;
  onClose: () => void;
}) {
  const close = () => {
    if (opening) return;
    conn.cancelAttempt();
    onClose();
  };
  return <Dialog open={open} onOpenChange={value => { if (!value) close(); }}>
    <DialogContent className="mobile-pairing-dialog varin-keyboard-fill-screen" showCloseButton={false}>
      <PairingView open={open} opening={opening} conn={conn} onClose={close} />
    </DialogContent>
  </Dialog>;
}

function PairingView({ open, opening, conn, onClose }: {
  open: boolean;
  opening: boolean;
  conn: UseMobileConnection;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const motionLevel = useMotionLevel();
  const file = React.useRef<HTMLInputElement>(null);
  const paste = React.useId();
  const selectedImage = React.useRef<File | null>(null);
  const scanFrame = React.useRef<HTMLDivElement>(null);
  const [foreground, setForeground] = React.useState(() => document.visibilityState !== 'hidden');
  const [view, setView] = React.useState<View>('camera');
  const [cameraReady, setCameraReady] = React.useState(false);
  const [cameraUnavailable, setCameraUnavailable] = React.useState(false);
  const [focusPoint, setFocusPoint] = React.useState<{ x: number; y: number; time: number }>();
  const [readingImage, setReadingImage] = React.useState(false);
  const [link, setLink] = React.useState('');
  const [target, setTarget] = React.useState('');
  const showCamera = open && cameraReady && foreground && view === 'camera';
  const connecting = view === 'target' && (conn.isBusy || opening);
  const pending = view === 'target' ? conn.pendingConnection : null;

  React.useLayoutEffect(() => {
    if (!open) return;
    document.documentElement.dataset.varinPairingScreen = 'true';
    return () => {
      selectedImage.current = null;
      delete document.documentElement.dataset.varinPairingScreen;
    };
  }, [open]);

  React.useLayoutEffect(() => {
    if (!showCamera) return;
    const root = document.documentElement;
    root.classList.add('varin-qr-camera');
    return () => root.classList.remove('varin-qr-camera');
  }, [showCamera]);

  React.useEffect(() => {
    if (!open) return;
    const changed = () => setForeground(document.visibilityState !== 'hidden');
    changed();
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, [open]);

  function accept(result: QrScanResult, source: 'camera' | 'album' | 'paste') {
    if (result.status === 'cancelled') return;
    if (result.status === 'pairing' || result.status === 'ok') {
      setView('target');
      if (result.status === 'pairing') {
        setTarget(result.pairing.label || 'Varin');
        void conn.redeemPairingConnection(result.pairing);
      } else {
        setTarget(result.label || getConnectionLabel(result.url));
        void conn.connect({ url: result.url, clientToken: result.clientToken, label: result.label });
      }
      return;
    }
    if (source !== 'paste') setView('paused');
    if (result.status === 'unsupported' || result.status === 'permission-denied') setCameraUnavailable(true);
    const message = result.status === 'expired' ? 'mobile.connect.scan.expired'
      : result.status === 'permission-denied' ? 'mobile.connect.scan.permissionDenied'
      : result.status === 'unsupported' ? 'mobile.connect.scan.unsupported'
      : result.status === 'failed' ? 'mobile.connect.scan.failed'
      : result.status === 'not-found' ? 'mobile.connect.scan.notFound'
      : 'mobile.connect.scan.invalid';
    conn.setError(t(message));
  }

  const acceptCamera = React.useEffectEvent((result: QrScanResult) => accept(result, 'camera'));
  React.useEffect(() => {
    if (!open || !foreground || view !== 'camera') return;
    const controller = new AbortController();
    void scanConnectionQr({ signal: controller.signal, onPreview: () => setCameraReady(true) }).then(result => {
      if (!controller.signal.aborted) {
        setCameraReady(false);
        acceptCamera(result);
      }
    });
    return () => {
      controller.abort();
      setCameraReady(false);
      setFocusPoint(undefined);
    };
  }, [foreground, open, view]);

  const resumeCamera = () => {
    conn.setError(null);
    setView(cameraUnavailable ? 'paused' : 'camera');
  };
  const resumeAfterPicker = React.useEffectEvent(resumeCamera);
  React.useEffect(() => {
    const input = file.current;
    const cancel = () => resumeAfterPicker();
    input?.addEventListener('cancel', cancel);
    return () => input?.removeEventListener('cancel', cancel);
  }, []);

  const readImage = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const image = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!image) return;
    selectedImage.current = image;
    setReadingImage(true);
    const result = await scanConnectionImage(image);
    if (selectedImage.current === image) {
      selectedImage.current = null;
      setReadingImage(false);
      accept(result, 'album');
    }
  };
  const cancelConnection = () => {
    conn.cancelAttempt();
    resumeCamera();
  };
  const focusCamera = (event: React.MouseEvent<HTMLButtonElement>) => {
    const area = event.currentTarget.getBoundingClientRect();
    const frame = scanFrame.current?.getBoundingClientRect() ?? area;
    const x = event.detail ? event.clientX : frame.left + frame.width / 2;
    const y = event.detail ? event.clientY : frame.top + frame.height / 2;
    const point = { x: x - area.left, y: y - area.top, time: event.timeStamp };
    void focusConnectionCamera(x / window.innerWidth, y / window.innerHeight).then(focused => {
      if (focused) setFocusPoint(previous => previous && previous.time > point.time ? previous : point);
    });
  };

  return <>
    <MobileConnectionHeader title={t('mobile.connect.scanQr')} onBack={onClose} dialog disabled={opening} />
    <input ref={file} type="file" accept="image/*" hidden onChange={event => void readImage(event)} />
    {pending ? <MobileServerForm conn={conn} target={pending} opening={opening} onCancel={cancelConnection} /> : <>
      <div className="mobile-pairing-view" data-editing={view === 'paste' || undefined}>
        {showCamera && <button type="button" className="mobile-pairing-focus" onClick={focusCamera} aria-label={t('mobile.connect.scan.focus')}>
          {focusPoint && <span key={focusPoint.time} aria-hidden="true" className="mobile-pairing-focus-point"
            style={{ left: focusPoint.x, top: focusPoint.y }} onAnimationEnd={() => setFocusPoint(undefined)} />}
        </button>}
        <AnimatePresence initial={false} mode="wait">
          {connecting ? <motion.div key="target" className="mobile-pairing-progress" role="status"
            initial={{ opacity: 0, scale: motionLevel === 'full' ? 0.97 : 1 }} animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0 }} transition={{ duration: motionLevel === 'off' ? 0 : 0.15 }}>
            <span className="mobile-pairing-device"><Icon name="computer" /></span>
            <strong>{target}</strong>
            <p>{t('mobile.connect.progress')}<BusyDots /></p>
            {!opening && <Button type="button" variant="ghost" onClick={cancelConnection}>{t('mobile.instances.cancelEdit')}</Button>}
          </motion.div> : <motion.div key="frame" className="mobile-pairing-target" initial={{ opacity: 0 }} animate={{ opacity: 1 }}
            exit={{ opacity: 0 }} transition={{ duration: motionLevel === 'off' ? 0 : 0.15 }}>
            <div ref={scanFrame} className="mobile-pairing-frame" aria-hidden="true"><i /><i /><i /><i /></div>
            <p>{t(showCamera ? 'mobile.connect.scan.cameraHint' : 'mobile.connect.welcome.scanHint')}</p>
            {!cameraUnavailable && (view === 'paused' || view === 'target' || (view === 'album' && !readingImage))
              && <Button type="button" variant="ghost" onClick={resumeCamera}>
              {t('mobile.connect.scan.retry')}
            </Button>}
          </motion.div>}
        </AnimatePresence>
      </div>
      {!connecting && <footer className="mobile-pairing-footer">
        <MobileConnectionError error={conn.error} attempts={conn.connectionFailures} />
        {view === 'paste' ? <form className="mobile-pairing-paste" onSubmit={event => { event.preventDefault(); accept(resultFromRawValue(link), 'paste'); }}>
          <label htmlFor={paste}>{t('mobile.connect.scan.link')}</label>
          <Input id={paste} inputMode="url" enterKeyHint="go" placeholder="varin://…" autoFocus value={link}
            onChange={event => { setLink(event.target.value); conn.setError(null); }} />
          <div>
            <Button type="button" variant="ghost" onClick={resumeCamera}>{t('mobile.instances.cancelEdit')}</Button>
            <Button type="submit" disabled={!link.trim()}>{t('mobile.connect.connectButton')}</Button>
          </div>
        </form> : <div className="mobile-pairing-tools">
          <Button type="button" variant="secondary" size="icon" className="mobile-pairing-album" disabled={readingImage}
            aria-label={t('mobile.connect.scan.album')} title={t('mobile.connect.scan.album')}
            onClick={() => { conn.setError(null); setView('album'); file.current?.click(); }}>
            <Icon name={readingImage ? 'loader-4' : 'image'} className={readingImage ? 'animate-spin' : undefined} />
          </Button>
          <Button type="button" variant="ghost" disabled={readingImage}
            onClick={() => { conn.setError(null); setView('paste'); }}>{t('mobile.connect.scan.paste')}</Button>
        </div>}
      </footer>}
    </>}
  </>;
}
