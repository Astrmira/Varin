import type { ExternalAgentCapabilities, ExternalHarness, ExternalInput, ExternalInteraction, ExternalInteractionResponse, ExternalNativeHistoryTurn } from '@varin/application-client';
import { harnessHistoryEntry } from '@varin/application-client';
import type { HistoryItem, LaunchSource, QuestionAnswer } from '@varin/protocol';
import type { DriverRunOutcome } from '../kernel/protocol.generated.js';
import type { KernelClient } from '../kernel/kernel-client.js';
import type { HarnessHistoryCut } from './adapter.js';

export interface HarnessThreadBinding {
  configurationId: string;
  profileId: string;
  harness: ExternalHarness;
  cwd: string;
  source: LaunchSource | null;
  session: { namespace: string; sessionId: string } | null;
  capabilities: ExternalAgentCapabilities | null;
  terminalSessionId?: string;
  transport?: import('./managed-transport.js').ExternalTransportReceipt;
  historyIncomplete?: boolean;
  materialOwner?: string;
  privateWorkspaceId?: string;
  delegation?: { resource_owner?: import('@varin/protocol').SourceResourceOwner; launch: { command: string; args: string[] } };
  preparedLaunch?: import('../kernel/protocol.generated.js').HarnessLaunch;
}

export interface HarnessMessageEdit extends HarnessHistoryCut {
  navigation: { key: string; threadId: string; branchId: string; targetHeadId: string | null };
  session: NonNullable<HarnessThreadBinding['session']>;
}

export type HarnessTurnConfiguration = Pick<ExternalInput, 'model' | 'thinking' | 'mode' | 'permissionProfile' | 'config'>;

export interface HarnessRunInput {
  runId: string;
  threadId: string;
  branchId: string;
  epoch: number;
  binding: HarnessThreadBinding;
  configuration: HarnessTurnConfiguration;
  inputs: HistoryItem[];
}

export type HarnessRunExecutor = (input: HarnessRunInput, instanceId: string, signal: AbortSignal) => Promise<DriverRunOutcome>;

interface HarnessQuestionStatus {
  status: 'awaiting_user' | 'answered' | 'cancelled';
  answers?: QuestionAnswer[];
}

export async function askHarnessQuestion(
  kernel: KernelClient, request: Omit<ExternalInteraction, 'turnId'>, signal: AbortSignal, owner: {
    open(arguments_: unknown): Promise<void>;
    read(withdraw: boolean): Promise<HarnessQuestionStatus>;
  },
): Promise<ExternalInteractionResponse> {
  const questions = request.fields?.length ? request.fields.map(field => ({
    id: field.id, question: field.label, required: field.required ?? false, field,
    options: field.options?.map(option => ({ id: option.value, label: option.label })) ?? [],
  })) : request.questions?.length ? request.questions.map(question => ({
    id: question.id, question: question.question,
    selection: question.multiple ? 'multiple' : 'single',
    options: question.options?.map(option => ({ id: option.label, label: option.label })) ?? [],
  })) : [{ id: 'answer', question: request.title, options: request.options }];
  await owner.open({ questions });
  const result = await new Promise<HarnessQuestionStatus>((resolve, reject) => {
    let reading = false, dirty = false, settled = false;
    const finish = (answer: HarnessQuestionStatus | unknown, failed: boolean) => {
      settled = true;
      unsubscribe();
      releaseExit();
      signal.removeEventListener('abort', inspect);
      if (failed) reject(answer);
      else resolve(answer as HarnessQuestionStatus);
    };
    function inspect() {
      dirty = true;
      if (reading || settled) return;
      reading = true;
      void (async () => {
        while (dirty && !settled) {
          dirty = false;
          const answer = await owner.read(signal.aborted);
          if (answer.status !== 'awaiting_user' || signal.aborted) {
            finish(answer, false);
            return;
          }
        }
      })().catch(error => finish(error, true)).finally(() => { reading = false; if (dirty && !settled) inspect(); });
    }
    const unsubscribe = kernel.onAgentRuntimeEvent(event => { if (event.stream === 'durable') inspect(); });
    const releaseExit = kernel.subscribeExit(error => finish(error, true));
    signal.addEventListener('abort', inspect, { once: true });
    inspect();
  });
  if (result.status !== 'answered' || signal.aborted) return { cancelled: true };
  const answers = result.answers ?? [];
  if (request.fields?.length) {
    const values: NonNullable<ExternalInteractionResponse['values']> = {};
    for (const answer of answers) {
      if (answer.value !== undefined) values[answer.questionId] = answer.value as NonNullable<ExternalInteractionResponse['values']>[string];
    }
    return { values };
  }
  if (request.questions?.length) return { answers: Object.fromEntries(answers.map(answer => [answer.questionId,
    [...answer.selectedOptionIds, ...(answer.text.trim() ? [answer.text] : [])]])) };
  const first = answers[0];
  const optionId = first?.selectedOptionIds[0];
  return optionId === undefined ? { text: first?.text ?? '' } : { optionId };
}

/** The caller commits these chronological turns and their binding together. */
export function prepareHarnessImport(
  binding: HarnessThreadBinding,
  turns: ExternalNativeHistoryTurn[],
  { anchor, restoreImages }: { anchor?: string | null; restoreImages?: boolean } = {},
) {
  const anchorIndex = anchor ? turns.findIndex(turn => turn.nativeId === anchor) : -1;
  return turns.flatMap((turn, index) => {
    // A native conversation may currently be in use in the original application.
    // Observe the open turn on the next synchronization, after its original owner settles it.
    if (turn.status === 'running') return [];
    // Keep the anchor for the Catalog. Older turns need projection only for
    // restoring an image that was missing from a previous import.
    const items = index > anchorIndex ? turn.items : restoreImages ? turn.items.filter(item => item.kind === 'user' && item.images?.length) : [];
    if (index < anchorIndex && !items.length) return [];
    const state = turn.status === 'recorded' ? 'completed' : turn.status;
    return [{
      nativeId: turn.nativeId, state, configuration: {},
      entries: items.map(item => harnessHistoryEntry(binding.harness, item, binding.cwd)),
    }];
  });
}
