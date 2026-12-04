import React from 'react';
import { Icon } from '@/components/icon/Icon';
import { getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged } from '@varin/application-client';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { After, Btn, Dot, Loading, Note, ObjectRow, Section } from '@/components/sections/shared/kit';
import { useI18n } from '@/lib/i18n';
import { relaySettingsRequest, type RelayEntry as Entry, type RelaySettingsStatus as Status } from './relay-settings-api';

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { OfficialRelayRow } from './OfficialRelaySettings';

export function RelayOrder({ order, disabled }: { order: number; disabled?: boolean }) {
  return <span className={`sk-lead-ic remote-access-order${disabled ? ' opacity-50' : ''}`} aria-hidden>{order}</span>;
}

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
  }, [generation]);
  React.useEffect(() => {
    const controller = new AbortController();
    void fetchStatus(controller.signal).catch(cause => { if (!controller.signal.aborted) setError(String(cause)); });
    return () => controller.abort();
  }, [fetchStatus, refreshKey]);
  const run = async (job: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await job(); }
    catch (cause) { if (generation === getRuntimeEndpointGeneration()) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (generation === getRuntimeEndpointGeneration()) setBusy(false); }
  };
  if (!status) return <Section title={t('settings.remoteAccess.relay')}>
    {error ? <Note kind="err" inPanel actions={<Btn sm busy={busy} onClick={() => void run(fetchStatus)}>{t('settings.varin.externalAccess.refresh')}</Btn>}>{error}</Note> : <Loading />}
  </Section>;
  const rows = editableRows(status);
  const entries = status.entries.filter(entry => !entry.official);
  const save = async (nodes: Row[]) => {
    const next = await relaySettingsRequest<Status>('nodes', { nodes, expectedRevision: status.revision }, 'PUT');
    if (generation === getRuntimeEndpointGeneration()) setStatus(next);
  };
  const describeReport = (report: Entry['reports'][number] | undefined) => t(report?.refusal === 'access_code' ? 'settings.relayNodes.codeRejected'
    : report?.refusal === 'busy' ? 'settings.relayNodes.busy' : report?.refusal === 'protocol' ? 'settings.relayNodes.protocol' : report?.state === 'connected'
      ? 'settings.relayNodes.reachable' : report?.refusal ? 'settings.relayNodes.unreachable' : 'settings.relayNodes.onDemand');
  const official = status.entries.find(entry => entry.official);
  return <>
    <Section title={t('settings.remoteAccess.relay')} description={t('settings.remoteAccess.relayHelp')}
      after={!entries.length && official && status.editable ? <After>{t('settings.remoteAccess.customRelayFirst')}</After> : null}
      actions={<>
        {status.editable && <Btn sm icon="add" disabled={busy} onClick={() => setEditing('add')}>{t('settings.relayNodes.add')}</Btn>}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Btn sm kind="ghost" icon="more" aria-label={t('settings.remoteAccess.actionsFor', { name: t('settings.remoteAccess.relay') })} /></DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem disabled={busy} onSelect={() => void run(fetchStatus)}>{t('settings.varin.externalAccess.refresh')}</DropdownMenuItem>
            {status.editable && <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={busy} onSelect={() => { setError(''); setTransfer({ mode: 'import', text: '' }); }}>{t('settings.relayNodes.import')}</DropdownMenuItem>
              <DropdownMenuItem disabled={busy || !rows.length} onSelect={() => void run(async () => {
                const exported = await relaySettingsRequest('export');
                if (generation === getRuntimeEndpointGeneration()) setTransfer({ mode: 'export', text: JSON.stringify(exported, null, 2) });
              })}>{t('settings.relayNodes.export')}</DropdownMenuItem>
            </>}
          </DropdownMenuContent>
        </DropdownMenu>
      </>}>
      {entries.map((entry, order) => {
        const index = rows.findIndex(row => row.id === entry.id);
        const move = (offset: number) => void run(async () => {
          const reordered = [...rows];
          const [row] = reordered.splice(index, 1);
          if (!row) return;
          reordered.splice(index + offset, 0, row);
          await save(reordered);
        });
        const report = entry.reports.find(report => report.refusal) ?? entry.probe?.[0]?.status;
        const hostname = new URL(entry.address).host;
        const title = entry.name || hostname;
        return <ObjectRow key={entry.id} className="remote-access-row" lead={<RelayOrder order={order + 1} />} title={title}
          description={<>
            <span className="remote-access-status"><Dot state={entry.registered ? 'ok' : entry.error || report?.refusal
              ? report?.refusal === 'busy' ? 'warn' : 'err' : report?.state === 'connected' ? 'ok' : 'idle'} />
              {entry.error ? t('settings.relayNodes.invalidDirectory') : entry.registered
                ? t('settings.relayNodes.registered', { count: String(entry.registered) }) : describeReport(report)}
              {entry.region && <> · {entry.region}</>}
              {title !== hostname && <> · <code className="sk-mono" title={entry.address}>{hostname}</code></>}
              {!entry.registered && entry.lastRegisteredAt && <> · {t('settings.remoteAccess.lastRegistration', { time: new Date(entry.lastRegisteredAt).toLocaleString() })}</>}
            </span>
            {entry.probe?.map(probe => <span key={probe.url} className="block">{new URL(probe.url).host} · {describeReport(probe.status)}
              {probe.stun !== undefined && ' · STUN ' + t(probe.stun ? 'settings.relayNodes.reachable' : 'settings.relayNodes.unreachable')}</span>)}
          </>}
          end={<DropdownMenu>
            <DropdownMenuTrigger asChild><Btn sm kind="ghost" icon="more" aria-label={t('settings.remoteAccess.actionsFor', { name: title })} /></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={busy || !entry.enabled} onSelect={() => void run(async () => {
                await relaySettingsRequest('verify', { id: entry.id });
                await fetchStatus();
              })}>{t('settings.relayNodes.verify')}</DropdownMenuItem>
              {index >= 0 && <>
                <DropdownMenuItem disabled={busy} onSelect={() => setEditing(entry)}>{t('settings.relayNodes.edit')}</DropdownMenuItem>
                {rows.length > 1 && <>
                  <DropdownMenuItem disabled={busy || index < 1} onSelect={() => move(-1)}>{t('settings.relayNodes.moveUp')}</DropdownMenuItem>
                  <DropdownMenuItem disabled={busy || index >= rows.length - 1} onSelect={() => move(1)}>{t('settings.relayNodes.moveDown')}</DropdownMenuItem>
                </>}
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" disabled={busy} onSelect={() => void run(async () => {
                  const { devices } = await relaySettingsRequest<{ devices: Device[] }>('affected', { ids: [entry.id] });
                  if (generation === getRuntimeEndpointGeneration()) setRemoving({ entry, devices });
                })}>{t('settings.relayNodes.remove')}</DropdownMenuItem>
              </>}
            </DropdownMenuContent>
          </DropdownMenu>} />;
      })}
      {official && <OfficialRelayRow status={status} entry={official}
        lead={<RelayOrder order={entries.length + 1} disabled={!official.enabled} />} onChange={setStatus} />}
      {error && !transfer && !removing && <Note kind="err" inPanel>{error}</Note>}
    </Section>
    {editing && <RelayNodeEditor entry={editing === 'add' ? undefined : editing} onClose={() => setEditing(undefined)} onSaved={() => void run(fetchStatus)} onVerified={() => void run(fetchStatus)} />}
    {removing && <Dialog open onOpenChange={open => { if (!open && !busy) setRemoving(undefined); }}><DialogContent>
      <DialogHeader><DialogTitle>{t('settings.relayNodes.remove')}</DialogTitle>
        <DialogDescription>{t('settings.relayNodes.removeHelp')}</DialogDescription></DialogHeader>
      {removing.devices.map(device => <p key={device.id} className="typography-meta">{device.label}</p>)}
      {error && <p role="alert">{error}</p>}
      <DialogFooter><Button variant="outline" disabled={busy} onClick={() => setRemoving(undefined)}>{t('settings.common.actions.cancel')}</Button>
        <Button variant="destructive" disabled={busy} onClick={() => void run(async () => {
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
        {transfer.mode === 'export' ? <Button onClick={() => void run(async () => { await navigator.clipboard.writeText(transfer.text); setTransfer(undefined); })}>{t('settings.relayNodes.copy')}</Button>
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
