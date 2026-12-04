import React from 'react';
import { getRuntimeEndpointGeneration, runtimeFetch, subscribeRuntimeEndpointChanged, type RemoteClientRecord } from '@varin/application-client';
import type { OfficialRelayStatus } from '@varin/application-client/relay-directory';
import { relaySettingsRequest } from './relay-settings-api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { ObjectRow } from '@/components/sections/shared/kit';
import { useI18n } from '@/lib/i18n';

type Status = { official: boolean; enabled: boolean; relayAvailable: boolean; officialRelayStatus?: OfficialRelayStatus };

async function updateConsent(enabled: boolean): Promise<Status> {
  const response = await runtimeFetch(`/api/varin/relay/${enabled ? 'enable' : 'disable'}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: enabled ? JSON.stringify({ accepted: true }) : '{}',
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(error?.error || response.statusText);
  }
  return response.json();
}

export function OfficialRelayNotice({ status }: { status?: OfficialRelayStatus | undefined }) {
  const { t, locale } = useI18n();
  if (!status) return null;
  const messages = Object.entries(status.announcement ?? {});
  const translated = (language: string) => messages.find(([key]) => key.toLowerCase() === language.toLowerCase())?.[1];
  const message = translated(locale) ?? translated(locale.split('-')[0]!) ?? translated('en') ?? messages[0]?.[1];
  if (!status.paused && !status.busy && !message) return null;
  return <span role="status" className="block typography-meta text-muted-foreground">
    {status.paused ? <span className="block">{t('settings.officialRelay.paused')}</span> : status.busy
      ? <span className="block">{t('settings.officialRelay.busy')}</span> : null}
    {message && <span className="block whitespace-pre-line [overflow-wrap:anywhere]">{message}</span>}
  </span>;
}

export function OfficialRelayConsentDialog({ onClose, onEnabled }: { onClose(): void; onEnabled(status: Status): void }) {
  const { t } = useI18n();
  const [checked, setChecked] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  return <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{t('settings.officialRelay.enable')}</DialogTitle>
        <DialogDescription>{t('settings.officialRelay.description')}</DialogDescription>
      </DialogHeader>
      <div className="space-y-3 typography-meta">
        <p>{t('settings.officialRelay.encryption')}</p>
        <p>{t('settings.officialRelay.availability')}</p>
        <p>{t('settings.officialRelay.responsibility')}</p>
      </div>
      <form className="space-y-4" onSubmit={async event => {
        event.preventDefault();
        if (!checked || saving) return;
        const generation = getRuntimeEndpointGeneration();
        setSaving(true);
        setError('');
        try {
          const status = await updateConsent(true);
          if (generation === getRuntimeEndpointGeneration()) onEnabled(status);
          onClose();
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
        } finally { setSaving(false); }
      }}>
        <label className="flex items-start gap-2 typography-body">
          <input type="checkbox" checked={checked} disabled={saving} onChange={event => setChecked(event.target.checked)} className="mt-1 accent-primary" />
          <span>{t('settings.officialRelay.agree')}</span>
        </label>
        {error && <p role="alert" className="typography-meta text-[var(--status-error)]">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>{t('settings.common.actions.cancel')}</Button>
          <Button type="submit" disabled={!checked || saving}>{t('settings.officialRelay.confirm')}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

export function OfficialRelaySettings({ onChange }: { onChange?(): void }) {
  const { t } = useI18n();
  const [status, setStatus] = React.useState<Status>();
  const [confirm, setConfirm] = React.useState(false);
  const [disabling, setDisabling] = React.useState(false);
  const [affected, setAffected] = React.useState<RemoteClientRecord[]>();
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const generation = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  React.useEffect(() => {
    const controller = new AbortController();
    setStatus(undefined);
    setConfirm(false);
    setDisabling(false);
    setError('');
    void runtimeFetch('/api/varin/relay/status', { signal: controller.signal }).then(async response => {
      if (!response.ok) return;
      const status = await response.json() as Status;
      if (!controller.signal.aborted && status.official) {
        setStatus(status);
      }
    }).catch(() => {});
    return () => controller.abort();
  }, [generation]);
  if (!status) return null;
  return <>
    <ObjectRow title={t('settings.officialRelay.title')} description={<>
      <span>{t('settings.officialRelay.description')}</span><OfficialRelayNotice status={status.officialRelayStatus} />
    </>}
      end={<Switch checked={status.enabled} disabled={saving} aria-label={t('settings.officialRelay.title')} onCheckedChange={next => {
        if (next) { setConfirm(true); return; }
        setError('');
        setAffected(undefined);
        setDisabling(true);
        void relaySettingsRequest<{ devices: RemoteClientRecord[] }>('affected', { ids: ['official'] }).then(({ devices }) => {
          if (generation === getRuntimeEndpointGeneration()) setAffected(devices);
        }).catch(cause => {
          if (generation === getRuntimeEndpointGeneration()) { setError(String(cause)); setDisabling(false); }
        });
      }} />} />
    {error && <p role="alert" className="typography-meta text-[var(--status-error)]">{error}</p>}
    {confirm && <OfficialRelayConsentDialog onClose={() => setConfirm(false)} onEnabled={next => { setStatus(next); onChange?.(); }} />}
    {disabling && <Dialog open onOpenChange={open => { if (!open && !saving) setDisabling(false); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('settings.officialRelay.disable')}</DialogTitle>
          <DialogDescription>{t('settings.officialRelay.disableDescription')}</DialogDescription>
        </DialogHeader>
        {!!affected?.length && <ul className="max-h-48 space-y-2 overflow-y-auto typography-body">
          {affected.map(device => <li key={device.id} className="flex items-center justify-between gap-3">
            <span className="truncate">{device.label}</span>
            {device.connectionAccess?.scope === 'relay' && <span className="shrink-0 typography-meta text-muted-foreground">{t('settings.officialRelay.relayOnly')}</span>}
          </li>)}
        </ul>}
        <DialogFooter>
          <Button variant="outline" disabled={saving} onClick={() => setDisabling(false)}>{t('settings.common.actions.cancel')}</Button>
          <Button disabled={saving || affected === undefined} onClick={async () => {
            setSaving(true);
            try {
              const next = await updateConsent(false);
              if (generation === getRuntimeEndpointGeneration()) { setStatus(next); setDisabling(false); onChange?.(); }
            } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setDisabling(false); }
            finally { setSaving(false); }
          }}>{t('settings.officialRelay.disable')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}
  </>;
}
