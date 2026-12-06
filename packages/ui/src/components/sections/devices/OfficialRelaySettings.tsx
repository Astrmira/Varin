import React from 'react';
import { getRuntimeEndpointGeneration, type RemoteClientRecord } from '@varin/application-client';
import type { OfficialRelayStatus } from '@varin/application-client/relay-directory';
import { relaySettingsRequest, type RelayEntry, type RelaySettingsStatus } from './relay-settings-api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Dot, Note, ObjectRow, Select, Sw } from '@/components/sections/shared/kit';
import { useI18n } from '@/lib/i18n';

const updateConsent = (enabled: boolean) => relaySettingsRequest<RelaySettingsStatus>(enabled ? 'enable' : 'disable', enabled ? { accepted: true } : {});

function useOfficialRelayAnnouncement(status?: OfficialRelayStatus) {
  const { locale } = useI18n();
  const messages = Object.entries(status?.announcement ?? {});
  if (!messages.length) return undefined;
  const translated = (language: string) => messages.find(([key]) => key.toLowerCase() === language.toLowerCase())?.[1];
  return translated(locale) ?? translated(locale.split('-')[0]!) ?? translated('en') ?? messages[0]?.[1];
}

export function OfficialRelayNotice({ status }: { status?: OfficialRelayStatus | undefined }) {
  const { t } = useI18n();
  const message = useOfficialRelayAnnouncement(status);
  if (!status) return null;
  if (!status.paused && !status.busy && !message) return null;
  return <span role="status" className="block typography-meta text-muted-foreground">
    {status.paused ? <span className="block">{t('settings.officialRelay.paused')}</span> : status.busy
      ? <span className="block">{t('settings.officialRelay.busy')}</span> : null}
    {message && <span className="block whitespace-pre-line [overflow-wrap:anywhere]">{message}</span>}
  </span>;
}

export function OfficialRelayConsentDialog({ onClose, onEnabled }: { onClose(): void; onEnabled(status: RelaySettingsStatus): void }) {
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

export function OfficialRelayRow({ status, entry, lead, onChange }: {
  status: RelaySettingsStatus; entry: RelayEntry; lead: React.ReactNode; onChange(status: RelaySettingsStatus): void;
}) {
  const { t, locale } = useI18n();
  const [confirm, setConfirm] = React.useState(false);
  const [disabling, setDisabling] = React.useState(false);
  const [affected, setAffected] = React.useState<RemoteClientRecord[]>();
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const generation = getRuntimeEndpointGeneration();
  const official = status.officialRelayStatus;
  const announcement = useOfficialRelayAnnouncement(official);
  const regions = new Intl.DisplayNames(locale, { type: 'region' });
  const regionName = (region: string) => /^[a-z]{2}$/i.test(region) ? regions.of(region.toUpperCase()) ?? region : region;
  return <>
    <ObjectRow className="remote-access-row" lead={lead} title={t('settings.officialRelay.title')} description={entry.enabled
      ? <span className="remote-access-status">
        <Dot state={official?.paused || official?.busy ? 'warn' : entry.registered ? 'ok' : entry.error ? 'err' : 'idle'} />
        {official?.paused ? t('settings.officialRelay.paused') : official?.busy ? t('settings.officialRelay.busy')
          : entry.registered ? t('settings.relayNodes.registered', { count: String(entry.registered) })
            : entry.error ? t('settings.relayNodes.invalidDirectory') : t('settings.relayNodes.onDemand')}
      </span> : t('settings.officialRelay.description')}
      end={<>
        {entry.enabled && entry.directory && entry.regions.length > 0 && <Select width="ws" disabled={saving}
          label={t('settings.relayNodes.region')} value={entry.preferredRegion ?? ''}
          options={[{ value: '', label: t('settings.relayNodes.automatic'),
            short: entry.region ? t('settings.remoteAccess.automaticRegion', { name: regionName(entry.region) }) : undefined },
          ...entry.regions.map(value => ({ value, label: regionName(value) }))]}
          onChange={async region => {
            setSaving(true); setError('');
            try {
              const next = await relaySettingsRequest<RelaySettingsStatus>('official-region', { region });
              if (generation === getRuntimeEndpointGeneration()) onChange(next);
            } catch (cause) { setError(String(cause)); }
            finally { setSaving(false); }
          }} />}
        <Sw checked={entry.enabled} disabled={saving || disabling} label={t('settings.officialRelay.title')} onChange={next => {
          if (next) { setConfirm(true); return; }
          setError(''); setAffected(undefined); setDisabling(true);
          void relaySettingsRequest<{ devices: RemoteClientRecord[] }>('affected', { ids: [entry.id] }).then(({ devices }) => {
            if (generation === getRuntimeEndpointGeneration()) setAffected(devices);
          }).catch(cause => {
            if (generation === getRuntimeEndpointGeneration()) { setError(String(cause)); setDisabling(false); }
          });
        }} />
      </>} />
    {entry.enabled && announcement && <div className="sk-orow-detail remote-access-notice" role="status"><Note>
      <span className="whitespace-pre-line [overflow-wrap:anywhere]">{announcement}</span>
    </Note></div>}
    {error && <Note kind="err" inPanel>{error}</Note>}
    {confirm && <OfficialRelayConsentDialog onClose={() => setConfirm(false)} onEnabled={onChange} />}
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
              if (generation === getRuntimeEndpointGeneration()) { onChange(next); setDisabling(false); }
            } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); setDisabling(false); }
            finally { setSaving(false); }
          }}>{t('settings.officialRelay.disable')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}
  </>;
}
