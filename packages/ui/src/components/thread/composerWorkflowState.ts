import { ThreadRequestError, type ThreadIdentity, type ThreadRememberInput, type ThreadRememberReceipt } from '@varin/application-client';
export interface ComposerRecipient { identity: ThreadIdentity; name: string; avatar?: string | null }
export type ComposerWorkflowRecipient = ComposerRecipient | { externalId: string; name: string; harness: import('@varin/application-client').ExternalHarness };
/** Disposable composer projection only. Original owners keep all save/send receipts. */
export interface ComposerWorkflowState {
  botHandoff?: { botId: string; target?: ThreadIdentity; pending?: import('@/stores/useThreadDraftStore').ThreadPendingInput; receipt?: boolean };
  assist?: { cancelRequested?: boolean; pending?: import('@varin/application-client').ThreadDispatchInput; rejected?: boolean;
    receipt?: import('@varin/application-client').ThreadDispatchReceipt; externalPending?: import('@varin/application-client').ExternalUserDispatchInput;
    externalReceipt?: Extract<import('@varin/application-client').ExternalUserDispatchReceipt, { kind: 'thread' }>; result?: string; failure?: string };
  handoff?: { rejected?: boolean; pending?: import('@varin/application-client').ThreadDispatchInput; receipt?: import('@varin/application-client').ThreadDispatchReceipt;
    externalPending?: import('@varin/application-client').ExternalUserDispatchInput; externalReceipt?: import('@varin/application-client').ExternalUserDispatchReceipt };
  recipient?: ComposerWorkflowRecipient;
  remember?: { pending?: ThreadRememberInput; rejected?: boolean; receipt?: ThreadRememberReceipt };
}

export const directedComposerKey = (draftKey: string, target: ThreadIdentity | string) =>
  `${draftKey}:directed:${JSON.stringify(typeof target === 'string' ? [target] : [target.threadId, target.branchId])}`;

/** Owner validation/CAS details are actionable; preserve them for these explicit workflows. */
export const composerWorkflowFailure = (cause: unknown): string => cause instanceof ThreadRequestError
  ? cause.detail || cause.message : cause instanceof Error ? cause.message : String(cause);
