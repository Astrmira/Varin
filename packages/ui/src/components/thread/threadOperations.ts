import type { ThreadSnapshot } from '@varin/application-client';

export interface QuestionScope { run: ThreadSnapshot['activeRun'] | undefined; launch: ThreadSnapshot['launch'] | undefined }

export function deliveryReview(value: unknown) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const review = value as Record<string, unknown>;
  return (review.mode === 'rule' || review.mode === 'once') && typeof review.action === 'string'
    && Array.isArray(review.fields) && Array.isArray(review.artifacts) ? review : null;
}

export function savedDelivery(operation: ThreadSnapshot['operations'][number]) {
  if (!operation.host_job?.deferredEffect) return null;
  const completion = operation.call_completion;
  const value = completion?.kind === 'job_accepted' ? completion.content?.data : undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  return data.status === 'rule_saved' ? deliveryReview(data.delivery) : null;
}

/** Presentation of the original native question. This never grants permission or starts a Run. */
export function canRespondToQuestion(operation: ThreadSnapshot['operations'][number], { run, launch }: QuestionScope): boolean {
  if (!run || operation.executor !== 'ask_user' || operation.run_id !== run.id
    || operation.phase !== 'waiting' || operation.cancel_requested || run.cancel_requested
    || ['completed', 'failed', 'cancelled'].includes(run.state)) return false;
  if (run.state === 'waiting' && run.waiting_on === operation.waiting_on) return true;
  if ((operation.intent as { kind?: string } | null)?.kind === 'harness_question') return operation.handed_off;
  const acceptance = operation.call_completion;
  return launch?.run_id === run.id && launch.selection.driver.kind === 'extension'
    && operation.handed_off && acceptance?.kind === 'job_accepted'
    && acceptance.operation_id === operation.id && acceptance.phase === 'awaiting_user'
    && acceptance.effect === 'none' && acceptance.lifetime === 'thread';
}

export function hasPendingThreadInteraction(operations: ThreadSnapshot['operations'] | undefined, scope: QuestionScope): boolean {
  return operations?.some(operation => {
    if (canRespondToQuestion(operation, scope)) return true;
    if (operation.phase !== 'waiting' || operation.cancel_requested || operation.result?.kind !== 'control') return false;
    const value = operation.result.value;
    const permission = value && typeof value === 'object' && 'permission' in value ? value.permission : null;
    return permission !== null && typeof permission === 'object' && 'decision' in permission && permission.decision === null;
  }) ?? false;
}

export function canCancelOperation(operation: ThreadSnapshot['operations'][number], waitingOn?: string | null, questionScope?: QuestionScope): boolean {
  if (operation.executor === 'ask_user' && questionScope) return canRespondToQuestion(operation, questionScope);
  const subscription = operation.mcp_resource_subscription;
  if (subscription) return subscription.availability !== 'closed' || !subscription.localReleased;
  const task = operation.host_job?.mcpTask;
  return task ? !operation.cancel_requested && (task.task.status === 'working' || task.task.status === 'input_required')
    : operation.phase !== 'terminal' && (operation.executor !== 'ask_user' || waitingOn === operation.waiting_on);
}
