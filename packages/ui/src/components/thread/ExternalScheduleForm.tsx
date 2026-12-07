import React from 'react';
import { getRuntimeEndpointGeneration, type BotsAPI, type BotSummary, type ExternalAgentsAPI, type ExternalConversation, type ExternalScheduleInput, type ThreadIdentity, type ThreadsAPI } from '@varin/application-client';
import type { Followup } from '@varin/protocol';
import { useI18n } from '@/lib/i18n';
import { isPastFollowup, followupStatus, followupTrigger } from '@/lib/followupPresentation';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { WorkButton } from '@/components/conversation/WorkProcessParts';
import { ThreadEventArrangements } from './ThreadEventArrangements';
import { FollowupOccurrences } from './ThreadFollowups';
import { composerWorkflowFailure } from './composerWorkflowState';

export function ExternalScheduleForm({ api, threads, bots, conversation, initialText }: {
  api: ExternalAgentsAPI; threads: ThreadsAPI; bots: BotsAPI; conversation: ExternalConversation; initialText: string;
}) {
  const { t } = useI18n();
  const [host] = React.useState(getRuntimeEndpointGeneration);
  const [profiles, setProfiles] = React.useState<BotSummary[]>();
  const [botId, setBotId] = React.useState('');
  const [identity, setIdentity] = React.useState<ThreadIdentity | null>();
  const [rows, setRows] = React.useState<Followup[]>([]);
  const [at, setAt] = React.useState('');
  const [instruction, setInstruction] = React.useState(initialText);
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState('');
  const [revision, refresh] = React.useReducer(value => value + 1, 0);
  const request = React.useRef<ExternalScheduleInput | null>(null);
  const inFlight = React.useRef(false);
  const alive = React.useRef(true);
  React.useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = React.useCallback(() => alive.current && host === getRuntimeEndpointGeneration(), [host]);
  React.useEffect(() => {
    const controller = new AbortController();
    void bots.list(controller.signal).then(values => {
      if (!current() || controller.signal.aborted) return;
      const available = values.filter(bot => !bot.archived && !bot.deletion);
      setProfiles(available);
      setBotId(available[0]?.id ?? '');
    }, error => { if (current() && !controller.signal.aborted) setError(composerWorkflowFailure(error)); });
    return () => controller.abort();
  }, [bots, current]);
  const followups = threads.followups;
  React.useEffect(() => {
    const controller = new AbortController();
    setIdentity(undefined); setRows([]);
    if (botId) void bots.sessions.list(botId, controller.signal).then(values => {
      if (!current() || controller.signal.aborted) return;
      const available = values.filter(session => !session.thread.archived);
      const selected = available.find(session => session.primary) ?? available[0];
      setIdentity(selected?.identity ?? null);
    }).catch(error => { if (current() && !controller.signal.aborted) setError(composerWorkflowFailure(error)); });
    return () => controller.abort();
  }, [botId, bots, current]);
  React.useEffect(() => {
    if (!identity) return;
    const controller = new AbortController();
    void Promise.all([followups.arrangements(identity, botId, controller.signal), followups.list(identity, controller.signal)]).then(pages => {
      if (!current() || controller.signal.aborted) return;
      setRows([...new Map(pages.flat().filter(row => row.external_conversation_id === conversation.id).map(row => [row.id, row])).values()]);
    }, error => { if (current() && !controller.signal.aborted) setError(composerWorkflowFailure(error)); });
    return () => controller.abort();
  }, [botId, conversation.id, current, followups, identity, revision]);
  const act = async (work: () => Promise<unknown>) => {
    if (inFlight.current || !current()) return;
    inFlight.current = true; setPending(true); setError('');
    try { await work(); if (current()) refresh(); }
    catch (error) { if (current()) setError(composerWorkflowFailure(error)); }
    finally { inFlight.current = false; if (current()) setPending(false); }
  };
  const atMs = new Date(at).getTime();
  const valid = identity && atMs > Date.now() && instruction.trim();
  const schedule = () => act(async () => {
    if (!identity || !valid && !request.current) return;
    const input = request.current ??= { key: crypto.randomUUID(), threadId: identity.threadId, branchId: identity.branchId, botId, atMs, instruction };
    // The Catalog admits by key. Retain it if the HTTP response was lost.
    try { await api.schedule(conversation.id, input); }
    catch (error) {
      if (error && typeof error === 'object' && 'status' in error && [400, 401, 403, 404, 409, 422].includes(Number(error.status))) request.current = null;
      throw error;
    }
    request.current = null;
    if (current()) { setAt(''); setInstruction(''); }
  });
  const records = (item: Followup) => <FollowupOccurrences api={followups} identity={{ runtime: 'agent', threadId: item.thread_id, branchId: item.branch_id }}
    item={item} family={threads.family} mediaRead={threads.mediaRead} mediaContent={threads.mediaContent} />;
  const locked = pending || !!request.current;
  return <div className="space-y-3 typography-ui-label">
    {!profiles && !error && <p role="status">{t('external.schedule.loading')}</p>}
    {profiles?.length === 0 && <p>{t('external.schedule.noBot')}</p>}
    {!!profiles?.length && <Select value={botId} disabled={locked} onValueChange={value => { setIdentity(undefined); setRows([]); setError(''); setBotId(value); }}>
      <SelectTrigger className="w-full" aria-label={t('external.schedule.bot')}><SelectValue /></SelectTrigger>
      <SelectContent>{profiles.map(bot => <SelectItem key={bot.id} value={bot.id}>{bot.name}</SelectItem>)}</SelectContent>
    </Select>}
    {identity === null && <WorkButton disabled={locked} onClick={() => void act(async () => {
      const { entry } = await bots.entry(botId);
      if (current()) setIdentity(entry);
    })}>{t('external.schedule.useEntry')}</WorkButton>}
    {identity && <>
      <label className="block space-y-1"><span>{t('followups.trigger.at')}</span><Input type="datetime-local" value={at} disabled={locked} onChange={event => setAt(event.target.value)} /></label>
      <label className="block space-y-1"><span>{t('followups.instructions')}</span><Textarea rows={3} value={instruction} disabled={locked} onChange={event => setInstruction(event.target.value)} /></label>
      <WorkButton variant="default" disabled={pending || !valid && !request.current} onClick={() => void schedule()}>{t(request.current ? 'composer.menu.retry' : 'followups.create')}</WorkButton>
      {rows.filter(item => item.trigger.kind === 'at').map(item => <details key={item.id} className="rounded-lg border p-2">
        <summary>{followupTrigger(item, t)} · {followupStatus(item, t)}</summary>
        {records(item)}
        {!isPastFollowup(item) && <WorkButton disabled={pending} onClick={() => void act(() => followups.control({
          runtime: 'agent', threadId: item.thread_id, branchId: item.branch_id, followupId: item.id, expectedRevision: item.revision, action: 'cancel',
        }))}>{t('external.manage.cancel')}</WorkButton>}
      </details>)}
      <ThreadEventArrangements key={botId} api={followups} identity={identity} botId={botId} followups={rows} pending={pending}
        act={act} records={records} fixedDestination={conversation.title} fixedExternalId={conversation.id} />
    </>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </div>;
}
