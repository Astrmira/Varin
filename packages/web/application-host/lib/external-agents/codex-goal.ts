import { ExternalAgentError, type ExternalSessionGoalCommand, type ExternalSessionGoal } from '@varin/application-client';
import { HarnessProtocolError, record, text, type HarnessTransport } from './transport.js';

export async function codexGoal(peer: HarnessTransport, threadId: string, command: ExternalSessionGoalCommand,
  signal?: AbortSignal): Promise<ExternalSessionGoal | null> {
  const params = command.action === 'set' ? { threadId, origin: 'user', objective: command.objective,
    ...(command.tokenBudget === undefined ? {} : { tokenBudget: command.tokenBudget }) }
    : command.action === 'clear' ? { threadId, origin: 'user' } : { threadId };
  const response = await peer.request(`thread/goal/${command.action}`, params, { signal }).catch(error => {
    if (error instanceof HarnessProtocolError && error.code === -32601)
      throw new ExternalAgentError('native_goal_unsupported', 'This Codex version does not offer session goals', 409);
    throw error;
  });
  if (command.action === 'clear') return codexGoal(peer, threadId, { action: 'get' }, signal);
  if (response.goal === null) return null;
  const goal = record(response.goal);
  const objective = text(goal.objective), status = text(goal.status);
  if (goal.threadId !== threadId || !objective || !status) throw new Error('Codex did not return the goal for this session');
  return { objective, status, ...(typeof goal.tokenBudget === 'number' ? { tokenBudget: goal.tokenBudget } : {}),
    ...(typeof goal.tokensUsed === 'number' ? { tokensUsed: goal.tokensUsed } : {}) };
}
