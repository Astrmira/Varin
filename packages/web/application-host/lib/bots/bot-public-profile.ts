import type { BotSummary } from '@varin/application-client';
import type { BotScopeView } from '../kernel/protocol.generated.js';

function projectDeletion(deletion: NonNullable<BotSummary['deletion']>): NonNullable<BotSummary['deletion']> {
  const { operationId, error } = deletion;
  if (!error) return { operationId, error: null };
  const conflict = error.replace(/^operation error: conflict: /, '');
  if (conflict === 'Bot control does not match the current activity gate'
      || conflict === 'Original Bot gate is unavailable') {
    return { operationId, reason: 'activity-changed', error: 'The Bot state changed during cleanup. Retry deletion.' };
  }
  if (/^Bot deletion is (waiting for an executor to stop|blocked by (an active model request or unresolved tool effect|original Run))\b/.test(conflict)) {
    return { operationId, reason: 'work-pending', error: 'The Bot still has work or effects to settle. Retry deletion once they are resolved.' };
  }
  return { operationId, error: 'Bot cleanup needs attention. Retry its deletion.' };
}

/** Shared Bot configuration remains shared; execution details require the caller's Catalog scope. */
export function projectPublicBotProfile(bot: BotSummary, scope?: BotScopeView): BotSummary {
  const threads = new Set(scope?.threads.map(thread => thread.thread_id) ?? []);
  const runs = new Set(scope?.runs.map(run => run.runId) ?? []);
  const activity = bot.activity;
  const { execution: _execution, ...publicActivity } = activity ?? {};
  return { ...bot, ...(activity ? { activity: {
    ...publicActivity,
    state: activity.state, operationId: activity.operationId, planned: activity.planned, machines: activity.machines,
    work: activity.work.filter(work => threads.has(work.threadId) && runs.has(work.runId)),
    // These diagnostic IDs have no Thread attribution in the profile record. Do not
    // mistake a shared lifecycle record for authority to disclose execution handles.
    error: activity.error ? 'The Bot lifecycle needs attention. Retry its current operation.' : null,
  } } : {}), ...(bot.deletion ? { deletion: projectDeletion(bot.deletion) } : {}) };
}
