import React from 'react';
import { getRuntimeEndpointGeneration, type ExternalAgentsAPI, type ExternalNativeJoinStage, type ExternalNativeHistorySelection } from '@varin/application-client';
import { openExternalConversationFromNavigation } from '@/lib/agent-runtime/threadNavigation';
import { useExternalAgentStore } from '@/stores/useExternalAgentStore';
import type { ScannedSession } from './useExternalSessionScan';

export type JoinStage = ExternalNativeJoinStage | { step: 'queued' };
export type JoinProgress = {
  pending: ReadonlySet<string>; total: number; processed: number; percent: number; stopping: boolean;
  current?: { row: ScannedSession; stage: ExternalNativeJoinStage };
};
type JoinTask = { id: string; controller: AbortController; ready: boolean; stopping: boolean };

export function useExternalSessionJoin(api: ExternalAgentsAPI, host: number, owner: ExternalNativeHistorySelection['resourceOwner'],
  open: boolean, close: () => void, joined: (row: ScannedSession, id: string) => void) {
  const [batch, setBatch] = React.useState<JoinProgress>();
  const [copying, setCopying] = React.useState(false);
  const [failures, setFailures] = React.useState<Record<string, string>>({});
  const [summary, setSummary] = React.useState<{ added: number; failed: number; skipped: number }>();
  const [error, setError] = React.useState<string>();
  const active = React.useRef<JoinTask | undefined>(undefined);
  const joinKeys = React.useRef(new Map<string, string>());
  const copyKeys = React.useRef(new Map<string, string>());
  React.useEffect(() => {
    if (open) {
      setBatch(undefined); setCopying(false); setFailures({}); setSummary(undefined); setError(undefined);
    }
    return () => { active.current?.controller.abort(); active.current = undefined; };
  }, [open]);
  const isCurrent = (task: JoinTask) => active.current === task && !task.controller.signal.aborted && host === getRuntimeEndpointGeneration();
  const start = () => {
    if (!open || active.current || host !== getRuntimeEndpointGeneration()) return;
    const task = { id: crypto.randomUUID(), controller: new AbortController(), ready: false, stopping: false };
    active.current = task;
    setError(undefined); setSummary(undefined);
    return task;
  };
  const stop = async (task: JoinTask) => {
    try { await api.stopJoiningNativeSessions(task.id, task.controller.signal); }
    catch (failure) {
      if (!isCurrent(task)) return;
      task.stopping = false;
      setBatch(value => value && { ...value, stopping: false });
      setError(message(failure));
    }
  };
  const stopAfterCurrent = () => {
    const task = active.current;
    if (!task || task.stopping) return;
    task.stopping = true;
    setBatch(value => value && { ...value, stopping: true });
    if (task.ready) void stop(task);
  };
  const request = (row: ScannedSession) => ({ configurationId: row.agent.id, reference: row.session.reference });
  const placement = owner ? { resourceOwner: owner } : {};

  const add = async (rows: ScannedSession[], openAfter = false) => {
    if (!rows.length) return;
    const task = start();
    if (!task) return;
    const known = rows.flatMap(({ session }) => session.recordBytes && session.recordBytes > 0 ? [session.recordBytes] : []);
    const average = known.length ? known.reduce((sum, size) => sum + size, 0) / known.length : 1;
    const pending = new Map<string, { row: ScannedSession; size: number }>();
    const sessions = rows.map(row => {
      const reference = row.session.reference;
      const key = joinKeys.current.get(reference) ?? crypto.randomUUID();
      joinKeys.current.set(reference, key);
      pending.set(key, { row, size: row.session.recordBytes && row.session.recordBytes > 0 ? row.session.recordBytes : average });
      return { ...request(row), key, ...(row.session.previouslyDeleted ? { rejoinDeleted: true as const } : {}) };
    });
    const weight = [...pending.values()].reduce((sum, item) => sum + item.size, 0);
    let settled = 0, added = 0, failed = 0, openId: string | undefined;
    const update = (current?: JoinProgress['current'], size = 0) => setBatch({
      pending: new Set([...pending.values()].map(item => item.row.session.reference)),
      total: rows.length, processed: added + failed, stopping: task.stopping,
      percent: pending.size ? Math.floor(100 * (settled + size * share(current?.stage)) / weight) : 100,
      ...(current ? { current } : {}),
    });
    setFailures(old => {
      const next = { ...old };
      for (const row of rows) delete next[row.session.reference];
      return next;
    });
    update();
    try {
      await api.joinNativeSessions({ batchId: task.id, sessions, ...placement }, event => {
        if (!isCurrent(task)) return;
        if (event.kind === 'ready') {
          task.ready = true;
          if (task.stopping) void stop(task);
          return;
        }
        if (event.kind === 'done') return;
        const item = pending.get(event.kind === 'progress' ? event.key : event.receipt.key);
        if (!item) return;
        if (event.kind === 'progress') {
          update({ row: item.row, stage: event.stage }, item.size);
          return;
        }
        const result = event.receipt;
        const ref = item.row.session.reference;
        pending.delete(result.key);
        settled += item.size;
        if ('error' in result) {
          failed++;
          setFailures(old => ({ ...old, [ref]: result.error }));
        } else {
          added++;
          joinKeys.current.delete(ref);
          joined(item.row, result.id);
          if (openAfter) openId = result.id;
        }
        update();
      }, task.controller.signal);
      if (!isCurrent(task)) return;
      if (openId) {
        await openExternalConversationFromNavigation(openId, { historyImported: true });
        if (isCurrent(task)) close();
      } else setSummary({ added, failed, skipped: pending.size });
    } catch (failure) {
      if (isCurrent(task)) setError(message(failure));
    } finally {
      if (isCurrent(task)) {
        if (added) void useExternalAgentStore.getState().refresh();
        active.current = undefined;
        setBatch(undefined);
      }
    }
  };
  const openOrCopy = async (row: ScannedSession, copy: boolean) => {
    const task = start();
    if (!task) return;
    setCopying(true);
    try {
      let id = row.session.conversationId;
      if (copy) {
        const ref = row.session.reference;
        const key = copyKeys.current.get(ref) ?? crypto.randomUUID();
        copyKeys.current.set(ref, key);
        id = (await api.copyNativeSession({ ...request(row), ...placement, key }, task.controller.signal)).id;
        copyKeys.current.delete(ref);
      }
      if (!id || !isCurrent(task)) return;
      await openExternalConversationFromNavigation(id, { historyImported: copy });
      if (isCurrent(task)) close();
    } catch (failure) {
      if (isCurrent(task)) setError(message(failure));
    } finally {
      if (isCurrent(task)) { active.current = undefined; setCopying(false); }
    }
  };
  return { add, openOrCopy, batch, copying, failures, summary, error, stopAfterCurrent };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
function share(stage?: ExternalNativeJoinStage) {
  if (stage?.step === 'read') return (stage.fraction ?? 0) * .9;
  return stage?.step === 'write' ? .95 : 0;
}
