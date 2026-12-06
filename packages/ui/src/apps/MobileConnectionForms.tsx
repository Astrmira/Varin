import React from 'react';

import { BusyDots } from '@/components/chat/message/parts/BusyDots';
import { Icon } from '@/components/icon/Icon';
import { MobileBackButton } from '@/components/layout/MobileConversationPages';
import { Button } from '@/components/ui/button';
import { DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import { connectionDisplayUrl, normalizeConnectionUrl, type MobileConnectionAttemptFailure, type MobilePendingConnection, type UseMobileConnection } from './mobileConnections';
import { resultFromRawValue } from './mobileQrScan';
import './mobile-connection.css';

export function MobileConnectionHeader({ title, onBack, dialog, disabled }: {
  title: string; onBack: () => void; dialog?: boolean; disabled?: boolean;
}) {
  const heading = React.useRef<HTMLHeadingElement>(null);
  React.useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  return <header className="mobile-connection-heading">
    {disabled ? <span /> : <MobileBackButton onClick={onBack} />}
    {dialog ? <DialogTitle>{title}</DialogTitle> : <h1 ref={heading} tabIndex={-1}>{title}</h1>}
  </header>;
}

export function MobileConnectionError({ error, attempts = [], className }: {
  error: string | null;
  attempts?: MobileConnectionAttemptFailure[];
  className?: string;
}) {
  const { t } = useI18n();
  if (!error) return null;
  return <div className={cn('mobile-connection-error', className)}>
    <p role="alert">{error}</p>
    {attempts.length > 0 && <details>
      <summary>{t('mobile.connect.probe.addresses')}</summary>
      <ul>
        {attempts.map(attempt => <li key={attempt.url}>
          <span className="font-mono">{attempt.url}</span>{' · '}
          {attempt.kind === 'http' ? t('mobile.connect.probe.http', { status: attempt.status }) : t(`mobile.connect.probe.${attempt.kind}`)}
        </li>)}
      </ul>
    </details>}
  </div>;
}

export function MobileServerAddressHint({ id, address, className }: { id: string; address: string; className?: string }) {
  const { t } = useI18n();
  let hint: 'hint' | 'cleartext' | 'encrypted' = 'hint';
  try {
    const url = normalizeConnectionUrl(address);
    if (url) hint = url.startsWith('http://') ? 'cleartext' : 'encrypted';
  } catch { /* The form reports invalid addresses on submission. */ }
  return <p id={id} className={cn('typography-micro text-muted-foreground', className)}>
    {t(`mobile.connect.url.${hint}`)}
  </p>;
}

export function MobileServerForm({ conn, target, opening = false, onCancel, onPair }: {
  conn: UseMobileConnection;
  target?: MobilePendingConnection;
  opening?: boolean;
  onCancel?: () => void;
  onPair?: () => void;
}) {
  const { t } = useI18n();
  const id = React.useId();
  const [url, setUrl] = React.useState('');
  const [username, setUsername] = React.useState(target?.username ?? '');
  const [password, setPassword] = React.useState('');
  const [reveal, setReveal] = React.useState(false);
  const pending = conn.pendingConnection;
  const usernameRequired = pending?.usernameRequired === true;
  const busy = opening || conn.isBusy;
  const urlError = conn.error === t('mobile.connect.error.invalidUrl') || conn.error === t('mobile.connect.error.urlRequired');
  const accountError = conn.error === t('mobile.connect.error.usernameRequired');
  const pairRequired = conn.error === t('mobile.connect.error.pairingRequired');

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (target || pending) {
      if (password) void conn.submitPassword(password, username);
      else conn.setError(t('mobile.connect.password.required'));
      return;
    }
    if (/^varin:\/\/connect/i.test(url.trim())) {
      const result = resultFromRawValue(url);
      if (result.status === 'pairing') void conn.redeemPairingConnection(result.pairing);
      else conn.setError(t(result.status === 'expired' ? 'mobile.connect.scan.expired' : 'mobile.connect.scan.invalid'));
      return;
    }
    void conn.connect({ url, username, password });
  };

  return <form className="mobile-server-form" onSubmit={submit}>
    <div className="mobile-server-fields">
      {target ? <div className="mobile-connection-target">
        <Icon name="lock" />
        <div>
          <strong>{target.label}</strong>
          <small>{connectionDisplayUrl(target) || t('mobile.connect.relay.badge')}</small>
        </div>
      </div> : <div className="mobile-connection-field">
        <label htmlFor={`${id}-address`}>{t('mobile.connect.url.label')}</label>
        <Input id={`${id}-address`} inputMode="url" enterKeyHint="next" value={url} required aria-invalid={urlError}
          aria-describedby={urlError ? `${id}-address-error` : `${id}-address-hint`}
          placeholder={t('mobile.connect.url.placeholder')} disabled={busy}
          onChange={event => { setUrl(event.target.value); conn.cancelPassword(); }} />
        {urlError && <p id={`${id}-address-error`} role="alert" className="mobile-connection-field-error">{conn.error}</p>}
        {!urlError && <MobileServerAddressHint id={`${id}-address-hint`} address={url} />}
      </div>}
      {(!target || usernameRequired) && <div className="mobile-connection-field">
        <label htmlFor={`${id}-username`}>{t('sessionAuth.username')}{!usernameRequired && <span>{t('mobile.connect.field.optional')}</span>}</label>
        <Input id={`${id}-username`} value={username} autoComplete="username" enterKeyHint="next" required={usernameRequired}
          disabled={busy} aria-invalid={accountError} aria-describedby={accountError ? `${id}-username-error` : undefined}
          onChange={event => { setUsername(event.target.value); conn.setError(null); }} />
        {accountError && <p id={`${id}-username-error`} role="alert" className="mobile-connection-field-error">{conn.error}</p>}
      </div>}
      <div className="mobile-connection-field">
        <label htmlFor={`${id}-password`}>{t('mobile.connect.password.label')}</label>
        <div className="mobile-connection-password">
          <Input id={`${id}-password`} type={reveal ? 'text' : 'password'} autoComplete="current-password" value={password}
            enterKeyHint="go" disabled={busy} onChange={event => { setPassword(event.target.value); conn.setError(null); }} />
          <Button type="button" variant="ghost" size="icon" onClick={() => setReveal(value => !value)}
            aria-label={t(reveal ? 'settings.varin.desktopPassword.actions.hidePassword' : 'settings.varin.desktopPassword.actions.showPassword')}>
            <Icon name={reveal ? 'eye-off' : 'eye'} />
          </Button>
        </div>
      </div>
      {!urlError && !accountError && <MobileConnectionError error={conn.error} attempts={conn.connectionFailures} />}
      {pairRequired && onPair && <Button type="button" variant="ghost" onClick={onPair}>
        <Icon name="qr-code" />{t('mobile.connect.scanQr')}
      </Button>}
    </div>
    <footer className="mobile-connection-actions">
      <Button type="submit" disabled={busy || !(target ? password : url.trim())}>
        {busy ? <span role="status">{t('mobile.connect.progress')}<BusyDots /></span>
          : t(target ? 'mobile.connect.unlockButton' : 'mobile.connect.connectButton')}
      </Button>
      {onCancel && !opening && <Button type="button" variant="ghost" onClick={onCancel}>{t('mobile.instances.cancelEdit')}</Button>}
    </footer>
  </form>;
}
