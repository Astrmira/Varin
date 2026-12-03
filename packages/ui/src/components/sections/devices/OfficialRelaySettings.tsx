import React from 'react';
import { getRuntimeEndpointGeneration, runtimeFetch, subscribeRuntimeEndpointChanged } from '@varin/application-client';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { ObjectRow } from '@/components/sections/shared/kit';
import { useI18n } from '@/lib/i18n';

async function updateConsent(enabled: boolean) {
  const response = await runtimeFetch(`/api/varin/relay/${enabled ? 'enable' : 'disable'}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: enabled ? JSON.stringify({ accepted: true }) : '{}',
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(error?.error || response.statusText);
  }
  await response.body?.cancel();
}

export function OfficialRelayConsentDialog({ onClose, onEnabled }: { onClose(): void; onEnabled(): void }) {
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
          await updateConsent(true);
          if (generation === getRuntimeEndpointGeneration()) onEnabled();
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

export function OfficialRelaySettings() {
  const { t } = useI18n();
  const [enabled, setEnabled] = React.useState<boolean>();
  const [confirm, setConfirm] = React.useState(false);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState('');
  const generation = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  React.useEffect(() => {
    const controller = new AbortController();
    setEnabled(undefined);
    setConfirm(false);
    setError('');
    void runtimeFetch('/api/varin/relay/status', { signal: controller.signal }).then(async response => {
      if (!response.ok) return;
      const status = await response.json() as { official?: boolean; enabled?: boolean };
      if (!controller.signal.aborted && status.official) setEnabled(status.enabled === true);
    }).catch(() => {});
    return () => controller.abort();
  }, [generation]);
  if (enabled === undefined) return null;
  return <>
    <ObjectRow title={t('settings.officialRelay.title')} description={t('settings.officialRelay.description')}
      end={<Switch checked={enabled} disabled={saving} aria-label={t('settings.officialRelay.title')} onCheckedChange={async next => {
        if (next) { setConfirm(true); return; }
        setSaving(true);
        setError('');
        try {
          await updateConsent(false);
          if (generation === getRuntimeEndpointGeneration()) setEnabled(false);
        } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
        finally { setSaving(false); }
      }} />} />
    {error && <p role="alert" className="typography-meta text-[var(--status-error)]">{error}</p>}
    {confirm && <OfficialRelayConsentDialog onClose={() => setConfirm(false)} onEnabled={() => setEnabled(true)} />}
  </>;
}
