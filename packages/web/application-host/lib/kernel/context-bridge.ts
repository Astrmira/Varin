import type { EnvironmentObservationPreparation } from '../environment-observations/runtime.js';
import { waitWithSignal } from '../cancellation.js';
import type { ContextPolicySnapshot } from './context-settings.js';
import type { ContextSummaryRecipe } from './protocol.generated.js';
import type { ContextRequestObservation, ContextTiming } from './context-timing.js';
import { parseVarinContextBudgetInput, type VarinContextBudgetInput, type VarinContextBudgetDecision } from '@varin/extension-contract';
import { ReverseCallChannel, reverseCallRecord as record, reverseCallText as text, type ReverseCallResponse } from './reverse-call-channel.js';

export type ContextQuery = {action:'prepare';runId:string;requestId:string;expectedRevision:number;observation?:ContextRequestObservation}
  | {action:'execution_environment';runId:string}
  | {action:'decide';runId:string;input:VarinContextBudgetInput}
  | {action:'compact';runId:string;requestId:string;throughId:string;expectedRevision:number;block:boolean;summaryRecipe:ContextSummaryRecipe};
export interface AcceptedContextJob { throughId:string; summaryRecipe:ContextSummaryRecipe; block:boolean }
export type ContextResult = {observations?:EnvironmentObservationPreparation;environment?:import('./protocol.generated.js').ExecutionEnvironment;accepted?:AcceptedContextJob;status:'ready';policy?:ContextPolicySnapshot;timing?:ContextTiming;external?:boolean;decision?:VarinContextBudgetDecision;summaryRecipe?:ContextSummaryRecipe;published?:boolean;jobRunId?:string} | {status:'failed';code:string;accepted?:AcceptedContextJob};
export interface ContextOwner {
  query(query:ContextQuery,signal:AbortSignal):Promise<ContextResult>;
  close():void;
}
export type PrivateContextResponse = ReverseCallResponse<'context', ContextResult>;
const valid = (value:unknown):value is ContextQuery => {
  if (!record(value) || !text(value.runId)) return false;
  if (value.action === 'execution_environment') return true;
  if (value.action === 'decide') { try { parseVarinContextBudgetInput(value.input); return true; } catch { return false; } }
  return text(value.requestId) && Number.isSafeInteger(value.expectedRevision) && Number(value.expectedRevision)>=0
    && (value.action==='prepare'
      && (value.observation===undefined || record(value.observation) && text(value.observation.identity)
        && Number.isSafeInteger(value.observation.estimatedTokens) && Number(value.observation.estimatedTokens)>=0)
      || value.action==='compact' && text(value.throughId) && typeof value.block==='boolean' && record(value.summaryRecipe));
};
/** Independent private owner calls; cancellation ends observation of an already accepted job. */
export class ContextBridge {
  private owner?: ContextOwner;
  private readonly channel: ReverseCallChannel<'context', ContextQuery, ContextResult>;
  constructor(currentEpoch: () => string | null, send: (response: PrivateContextResponse) => Promise<void>, transportFailed: () => void) {
    this.channel = new ReverseCallChannel('context', currentEpoch, send, transportFailed, valid);
  }
  get frameKinds(): readonly string[] { return this.channel.frameKinds; }
  setOwner(owner:ContextOwner):void {if(this.owner && this.owner!==owner) throw new Error('Context owner is already connected');this.owner=owner;}
  close(): void {
    void this.channel.close();
    this.owner?.close();
  }
  consume(value: unknown): boolean {
    return this.channel.consume(value, async ({ query, signal, reply }) => {
      let result: ContextResult;
      try {
        result = query && this.owner ? await waitWithSignal(this.owner.query(query, signal), signal)
          : { status: 'failed', code: 'context_owner_unavailable' };
      } catch {
        result = { status: 'failed', code: signal.aborted ? 'context_observation_cancelled' : 'context_preparation_failed' };
      }
      await reply(result);
    });
  }
}
