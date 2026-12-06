import React from 'react';
import { AnimatePresence, motion, useIsPresent } from 'motion/react';

import { Icon } from '@/components/icon/Icon';
import { Button } from '@/components/ui/button';
import { VarinLogo } from '@/components/ui/VarinLogo';
import { useMotionLevel } from '@/hooks/usePrefersReducedMotion';
import { useI18n } from '@/lib/i18n';
import { MobileConnectionError, MobileConnectionHeader, MobileServerForm } from './MobileConnectionForms';
import { MobilePairingPage } from './MobilePairingPage';
import { connectionDisplayUrl, mobileConnectionFailureMessage, useMobileConnection, type AutoConnectOutcome, type MobileSavedConnection } from './mobileConnections';
import { useNativeAndroidBackButton } from './useNativeAndroidBackButton';

type Page = 'welcome' | 'server' | 'saved-login';

function ConnectionPage({ direction, covered, children }: { direction: number; covered: boolean; children: React.ReactNode }) {
  const present = useIsPresent();
  const level = useMotionLevel();
  const distance = level === 'full' ? 22 : 0;
  return <motion.section className="mobile-connection-page" inert={!present || covered} custom={direction}
    initial="enter" animate="show" exit="leave"
    variants={{ enter: (sign: number) => ({ opacity: 0, x: distance * sign }), show: { opacity: 1, x: 0 },
      leave: (sign: number) => ({ opacity: 0, x: -distance * sign / 2 }) }}
    transition={{ duration: level === 'off' ? 0 : 0.25, ease: [0.22, 1, 0.36, 1] }}>
    {children}
  </motion.section>;
}

export function MobileConnectionWelcome({ onConnected, onStart, opening, incomingPairing, startupConnection }: {
  onConnected: () => void;
  onStart: () => void;
  opening: boolean;
  incomingPairing: boolean;
  startupConnection: AutoConnectOutcome | null;
}) {
  const { t } = useI18n();
  const conn = useMobileConnection(onConnected);
  const { cancelAttempt } = conn;
  const [addByScan, setAddByScan] = React.useState(false);
  const [serverOpen, setServerOpen] = React.useState(false);
  const [selectedId, setSelectedId] = React.useState<string | null>(null);
  const showPairing = addByScan && !incomingPairing;
  const target = serverOpen || showPairing ? null : conn.pendingConnection;
  const page: Page = serverOpen ? 'server' : target ? 'saved-login' : 'welcome';
  const direction = page === 'welcome' ? -1 : 1;
  const scanTrigger = React.useRef<HTMLButtonElement>(null);
  const serverTrigger = React.useRef<HTMLButtonElement>(null);

  React.useEffect(() => {
    if (!addByScan || !incomingPairing) return;
    cancelAttempt();
    setAddByScan(false);
  }, [addByScan, incomingPairing, cancelAttempt]);

  const showWelcome = () => {
    if (opening) return false;
    cancelAttempt();
    setServerOpen(false);
    setSelectedId(null);
    if (serverOpen) requestAnimationFrame(() => serverTrigger.current?.focus({ preventScroll: true }));
    return true;
  };
  const showScanner = () => {
    onStart();
    conn.setError(null);
    setAddByScan(true);
  };

  useNativeAndroidBackButton(true, () => {
    if (showPairing) {
      if (!opening) {
        cancelAttempt();
        setAddByScan(false);
      }
      return true;
    }
    if (opening) return true;
    return page !== 'welcome' && showWelcome();
  });

  const openSaved = (connection: MobileSavedConnection) => {
    onStart();
    setSelectedId(connection.id);
    void conn.connect({ id: connection.id, candidates: connection.candidates, label: connection.label });
  };
  const waiting = conn.isBusy || opening;
  const startupFailures = startupConnection?.status === 'unreachable' ? startupConnection.failures ?? [] : [];
  const startupError = selectedId || waiting ? null
    : startupConnection?.status === 'needs-login'
      ? t(startupConnection.pairingRequired ? 'mobile.connect.error.pairingRequired' : 'mobile.connect.error.reconnectLogin', { name: startupConnection.label })
      : startupConnection?.status === 'unreachable' ? t(mobileConnectionFailureMessage(startupFailures)) : null;

  return <main className="mobile-connection-flow varin-keyboard-fill-screen">
    <AnimatePresence initial={false} custom={direction}>
      <ConnectionPage key={page} direction={direction} covered={showPairing}>
        {page === 'welcome' ? <div className="mobile-connection-welcome">
          <div className="mobile-connection-intro">
            <VarinLogo width={88} height={88} decorative />
            <h1>{t('mobile.connect.welcome.title')}</h1>
            <p>{t('mobile.connect.welcome.description')}</p>
          </div>
          {conn.connections.length > 0 && <section className="mobile-connection-saved">
            <h2>{t('mobile.connect.saved.title')}</h2>
            <div>
              {conn.connections.map(connection => {
                const connecting = waiting && selectedId === connection.id;
                return <Button key={connection.id} type="button" variant="ghost" disabled={waiting}
                  onClick={() => openSaved(connection)}>
                  <Icon name="server" />
                  <span><strong>{connection.label}</strong>
                    <small>{connecting ? t('mobile.connect.connecting') : connectionDisplayUrl(connection) || t('mobile.connect.relay.badge')}</small>
                  </span>
                  <Icon name={connecting ? 'loader-4' : 'arrow-right-s'} className={connecting ? 'animate-spin' : undefined} />
                </Button>;
              })}
            </div>
          </section>}
          {!showPairing && <MobileConnectionError error={conn.error ?? startupError}
            attempts={conn.error ? conn.connectionFailures : startupFailures} />}
          <footer className="mobile-connection-actions">
            <Button ref={scanTrigger} type="button" disabled={waiting} onClick={showScanner}>
              <Icon name="qr-code" />{t('mobile.connect.scanQr')}
            </Button>
            <Button ref={serverTrigger} type="button" variant="outline" disabled={waiting}
              onClick={() => { onStart(); conn.setError(null); setServerOpen(true); }}>
              {t('mobile.connect.manual.toggle')}
            </Button>
          </footer>
        </div> : <>
          <MobileConnectionHeader title={t('mobile.connect.manual.toggle')} onBack={showWelcome} disabled={opening} />
          <MobileServerForm key={target?.id ?? 'server'} conn={conn} target={target ?? undefined} opening={opening && !showPairing}
            onPair={showScanner} />
        </>}
      </ConnectionPage>
    </AnimatePresence>
    <MobilePairingPage open={showPairing} opening={opening && showPairing} conn={conn} onClose={() => {
      setAddByScan(false);
      requestAnimationFrame(() => scanTrigger.current?.focus({ preventScroll: true }));
    }} />
  </main>;
}
