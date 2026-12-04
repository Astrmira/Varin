import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged } from '@varin/application-client';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ObjectRow } from '@/components/sections/shared/kit';
import { useI18n } from '@/lib/i18n';
import { relaySettingsRequest } from './relay-settings-api';

type Report = { state: string; refusal?: 'access_code' | 'busy' | 'protocol' | 'unreachable'; lastRegisteredAt?: string };
type Probe = { url: string; region: string; status: Report; stun?: boolean };
type Entry = { id: string; address: string; name?: string; region?: string; preferredRegion?: string; regions: string[]; enabled: boolean;
  locked?: boolean; official?: boolean; directory?: boolean; registered: number; reports: Report[]; probe?: Probe[];
  hasAccessCode: boolean; lastRegisteredAt?: string; error?: string };
type Status = { editable: boolean; revision: string; entries: Entry[] };
type Row = { id?: string | undefined; address: string; name?: string | undefined; region?: string | undefined; accessCode?: string | undefined };
type Device = { id: string; label: string };


const editableRows = ({ entries }: Status): Row[] => entries.filter(item => !item.locked)
  .map(({ id, address, name, preferredRegion }) => ({ id, address, name, region: preferredRegion }));

export function RelayNodeEditor({ entry, onClose, onSaved, onVerified }: {
  entry?: Entry | undefined; onClose(): void; onSaved(): void; onVerified?(): void;
}) {
  const { t } = useI18n();
  const [name, setName] = React.useState(entry?.name ?? '');
  const [address, setAddress] = React.useState(entry?.address ?? '');
  const [code, setCode] = React.useState<string>();
  const [region, setRegion] = React.useState(entry?.preferredRegion ?? '');
  const [command, setCommand] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const generation = getRuntimeEndpointGeneration();
  const run = async (job: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await job(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{t(entry ? 'settings.relayNodes.edit' : 'settings.relayNodes.add')}</DialogTitle>
        <DialogDescription>{t('settings.relayNodes.addressHelp')}</DialogDescription>
      </DialogHeader>
      <form className="space-y-3" onSubmit={event => {
        event.preventDefault();
        void run(async () => {
          const status = await relaySettingsRequest<Status>('status');
          if (generation !== getRuntimeEndpointGeneration()) return;
          const rows = editableRows(status);
          const row = { id: entry?.id, address, name, region, ...(code !== undefined && { accessCode: code }) };
          const index = rows.findIndex(item => item.id === entry?.id);
          if (index < 0) rows.push(row);
          else rows[index] = row;
          const saved = await relaySettingsRequest<Status>('nodes', { nodes: rows, expectedRevision: status.revision }, 'PUT');
          const changed = saved.entries.find(item => item.id === entry?.id || !rows.some(row => row.id === item.id) && !item.locked);
          if (onVerified && changed && generation === getRuntimeEndpointGeneration() && (code !== undefined || !entry || entry.address !== changed.address)) {
            void relaySettingsRequest('verify', { id: changed.id }).finally(() => {
              if (generation === getRuntimeEndpointGeneration()) onVerified();
            }).catch(() => {});
          }
          if (generation === getRuntimeEndpointGeneration()) onSaved();
          onClose();
        });
      }}>
        <label className="block space-y-1"><span>{t('settings.relayNodes.address')}</span>
          <Input required value={address} placeholder="wss://relay.example.org/relay" onChange={event => setAddress(event.target.value)} />
        </label>
        <label className="block space-y-1"><span>{t('settings.relayNodes.name')}</span>
          <Input value={name} onChange={event => setName(event.target.value)} />
        </label>
        {entry?.directory && <label className="block space-y-1"><span>{t('settings.relayNodes.region')}</span>
          <select className="block w-full rounded-md border bg-background px-2 py-1" value={region} onChange={event => setRegion(event.target.value)}>
            <option value="">{t('settings.relayNodes.automatic')}</option>
            {[...new Set([...(entry.region ? [entry.region] : []), ...entry.regions])].map(item => <option key={item}>{item}</option>)}
          </select>
        </label>}
        <label className="block space-y-1"><span>{t('settings.relayNodes.accessCode')}</span>
          <Input type="password" autoComplete="new-password" value={code ?? ''} placeholder={entry?.hasAccessCode ? t('settings.relayNodes.savedCode') : undefined}
            onChange={event => setCode(event.target.value)} />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void run(async () => {
            const response = await relaySettingsRequest<{ code: string }>('code', {});
            if (generation === getRuntimeEndpointGeneration()) { setCode(response.code); setCommand(true); }
          })}>{t('settings.relayNodes.generate')}</Button>
          {code && <Button type="button" variant="ghost" size="sm" onClick={() => setCommand(!command)}>{t('settings.relayNodes.command')}</Button>}
          {entry?.hasAccessCode && code === undefined && <Button type="button" size="sm" variant="ghost" onClick={() => setCode('')}>{t('settings.relayNodes.clearCode')}</Button>}
        </div>
        {command && code && <div className="space-y-2">
          <p className="typography-meta text-muted-foreground">{t('settings.relayNodes.commandHelp')}</p>
          <pre tabIndex={0} className="whitespace-pre-wrap break-all rounded-md border bg-muted p-3 font-mono text-xs">
            {'docker run -d --restart unless-stopped -p 127.0.0.1:<http-port>:8090 -p <udp-port>:3478/udp -e VARIN_RELAY_ACCESS_CODES='
              + "'" + code.replaceAll("'", "'\\''") + "'"
              + ' -e VARIN_RELAY_STUN_PORT=3478 -e VARIN_RELAY_STUN_URL=stun:<domain>:<udp-port> varin-relay'}
          </pre>
        </div>}
        {error && <p role="alert" className="typography-meta text-[var(--status-error)]">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t('settings.common.actions.cancel')}</Button>
          <Button type="submit" disabled={busy || !address.trim()}>{t('settings.relayNodes.save')}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

export function RelayNodesSettings({ refreshKey }: { refreshKey?: number }) {
  const { t } = useI18n();
  const generation = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  const [status, setStatus] = React.useState<Status>();
  const [editing, setEditing] = React.useState<Entry | 'add'>();
  const [removing, setRemoving] = React.useState<{ entry: Entry; devices: Device[] }>();
  const [transfer, setTransfer] = React.useState<{ mode: 'import' | 'export'; text: string }>();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const fetchStatus = React.useCallback(async (signal?: AbortSignal) => {
    const value = await relaySettingsRequest<Status>('status', undefined, 'GET', signal);
    if (!signal?.aborted && generation === getRuntimeEndpointGeneration()) setStatus(value);
  }, [generation]);
  React.useEffect(() => {
    setStatus(undefined); setEditing(undefined); setTransfer(undefined); setRemoving(undefined); setError('');
    const controller = new AbortController();
    void fetchStatus(controller.signal).catch(() => {});
    return () => controller.abort();
  }, [fetchStatus, refreshKey]);
  const run = async (job: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await job(); }
    catch (cause) { if (generation === getRuntimeEndpointGeneration()) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (generation === getRuntimeEndpointGeneration()) setBusy(false); }
  };
  if (!status) return null;
  const rows = editableRows(status);
  const entries = status.entries.filter(entry => !entry.official);
  const save = async (nodes: Row[]) => {
    const next = await relaySettingsRequest<Status>('nodes', { nodes, expectedRevision: status.revision }, 'PUT');
    if (generation === getRuntimeEndpointGeneration()) setStatus(next);
  };
  const describeReport = (report: Report | undefined) => t(report?.refusal === 'access_code' ? 'settings.relayNodes.codeRejected'
    : report?.refusal === 'busy' ? 'settings.relayNodes.busy' : report?.refusal === 'protocol' ? 'settings.relayNodes.protocol' : report?.state === 'connected'
      ? 'settings.relayNodes.reachable' : report?.refusal ? 'settings.relayNodes.unreachable' : 'settings.relayNodes.onDemand');
  return <>
    <ObjectRow title={t('settings.relayNodes.title')} description={t('settings.relayNodes.description')} end={status.editable && <Button variant="outline" size="sm" disabled={busy}
      onClick={() => setEditing('add')}><Icon name="add" className="size-3.5" />{t('settings.relayNodes.add')}</Button>} />
    {entries.map(entry => {
      const index = rows.findIndex(row => row.id === entry.id);
      const move = (offset: number) => void run(async () => {
        const reordered = [...rows];
        const [row] = reordered.splice(index, 1);
        if (!row) return;
        reordered.splice(index + offset, 0, row);
        await save(reordered);
      });
      return <ObjectRow key={entry.id} title={entry.name || new URL(entry.address).hostname}
        description={<>
          <span className="block break-all">{entry.address}</span>
          <span className="block">{entry.error ? t('settings.relayNodes.invalidDirectory') : entry.registered
            ? t('settings.relayNodes.registered', { count: String(entry.registered) }) : describeReport(entry.reports.find(report => report.refusal) ?? entry.probe?.[0]?.status)}
            {entry.region && ' · ' + entry.region}{entry.lastRegisteredAt && ' · ' + new Date(entry.lastRegisteredAt).toLocaleString()}</span>
          {entry.probe?.map(probe => <span key={probe.url} className="block break-all">{new URL(probe.url).hostname} · {describeReport(probe.status)}
            {probe.stun !== undefined && ' · STUN ' + t(probe.stun ? 'settings.relayNodes.reachable' : 'settings.relayNodes.unreachable')}</span>)}
        </>}
        end={<div className="flex flex-wrap items-center justify-end gap-1">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
            await relaySettingsRequest('verify', { id: entry.id });
            await fetchStatus();
          })}>{t('settings.relayNodes.verify')}</Button>
          {index >= 0 && <>
            {rows.length > 1 && <>
              <Button size="icon" variant="ghost" aria-label={t('settings.relayNodes.moveUp')} disabled={busy || index < 1} onClick={() => move(-1)}><Icon name="arrow-up" className="size-3.5" /></Button>
              <Button size="icon" variant="ghost" aria-label={t('settings.relayNodes.moveDown')} disabled={busy || index >= rows.length - 1} onClick={() => move(1)}><Icon name="arrow-down" className="size-3.5" /></Button>
            </>}
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(entry)}>{t('settings.relayNodes.edit')}</Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
              const { devices } = await relaySettingsRequest<{ devices: Device[] }>('affected', { ids: [entry.id] });
              if (generation === getRuntimeEndpointGeneration()) setRemoving({ entry, devices });
            })}>{t('settings.relayNodes.remove')}</Button>
          </>}
        </div>} />;
    })}
    {status.entries.filter(entry => entry.official && entry.enabled && entry.directory && entry.regions.length > 0).map(entry =>
      <ObjectRow key={entry.id} title={t('settings.officialRelay.title')} description={t('settings.relayNodes.region')}
        end={<select aria-label={t('settings.relayNodes.region')} className="rounded-md border bg-background px-2 py-1" value={entry.region ?? ''}
          onChange={event => { const region = event.target.value; void run(async () => {
            const next = await relaySettingsRequest<Status>('official-region', { region });
            if (generation === getRuntimeEndpointGeneration()) setStatus(next);
          }); }}>
          <option value="">{t('settings.relayNodes.automatic')}</option>
          {entry.regions.map(region => <option key={region}>{region}</option>)}
        </select>} />
    )}
    {status.editable && <div className="flex gap-2 px-3 py-2">
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setTransfer({ mode: 'import', text: '' })}>{t('settings.relayNodes.import')}</Button>
      {rows.length > 0 && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(async () => {
        const exported = await relaySettingsRequest('export');
        if (generation === getRuntimeEndpointGeneration()) setTransfer({ mode: 'export', text: JSON.stringify(exported, null, 2) });
      })}>{t('settings.relayNodes.export')}</Button>}
    </div>}
    {error && <p role="alert" className="typography-meta text-[var(--status-error)]">{error}</p>}
    {editing && <RelayNodeEditor entry={editing === 'add' ? undefined : editing} onClose={() => setEditing(undefined)} onSaved={() => void run(fetchStatus)} onVerified={() => void run(fetchStatus)} />}
    {removing && <Dialog open onOpenChange={open => { if (!open && !busy) setRemoving(undefined); }}><DialogContent>
      <DialogHeader><DialogTitle>{t('settings.relayNodes.remove')}</DialogTitle>
        <DialogDescription>{t('settings.relayNodes.removeHelp')}</DialogDescription></DialogHeader>
      {removing.devices.map(device => <p key={device.id} className="typography-meta">{device.label}</p>)}
      {error && <p role="alert">{error}</p>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={() => setRemoving(undefined)}>{t('settings.common.actions.cancel')}</Button>
        <Button disabled={busy} onClick={() => void run(async () => {
          await save(rows.filter(row => row.id !== removing.entry.id)); setRemoving(undefined);
        })}>{t('settings.relayNodes.remove')}</Button></DialogFooter>
    </DialogContent></Dialog>}
    {transfer && <Dialog open onOpenChange={open => { if (!open && !busy) setTransfer(undefined); }}><DialogContent>
      <DialogHeader><DialogTitle>{t(transfer.mode === 'import' ? 'settings.relayNodes.import' : 'settings.relayNodes.export')}</DialogTitle>
        <DialogDescription>{t('settings.relayNodes.secretHelp')}</DialogDescription></DialogHeader>
      <textarea className="min-h-40 w-full rounded-md border bg-background p-2 font-mono text-sm" value={transfer.text}
        readOnly={transfer.mode === 'export'} onChange={event => setTransfer({ ...transfer, text: event.target.value })} />
      {error && <p role="alert">{error}</p>}
      <DialogFooter>
        {transfer.mode === 'export' ? <Button onClick={() => void navigator.clipboard.writeText(transfer.text)}>{t('settings.relayNodes.copy')}</Button>
          : <Button disabled={busy || !transfer.text.trim()} onClick={() => void run(async () => {
            const data = JSON.parse(transfer.text);
            if (data?.version !== 1 || !Array.isArray(data.nodes)) throw new Error(t('settings.relayNodes.invalidExport'));
            const next = await relaySettingsRequest<Status>('nodes', data, 'PUT');
            if (generation === getRuntimeEndpointGeneration()) { setStatus(next); setTransfer(undefined); }
          })}>{t('settings.relayNodes.import')}</Button>}
      </DialogFooter>
    </DialogContent></Dialog>}
  </>;
}
