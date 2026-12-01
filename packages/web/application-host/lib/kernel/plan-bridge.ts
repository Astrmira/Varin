import { waitWithSignal } from '../cancellation.js';
import type { PlanOwner, PlanQuery, PlanResult } from './plan-owner.js';

import { ReverseCallChannel, reverseCallRecord as record, type ReverseCallResponse } from './reverse-call-channel.js';

export type PrivatePlanResponse = ReverseCallResponse<'plan', PlanResult>;
export const unavailablePlanResult = (message: string): PlanResult => ({ status: 'unknown', message });
const validQuery = (value: unknown): value is PlanQuery => record(value) && record(value.view) && record(value.origin)
  && ['read', 'mutate', 'receipt'].includes(String(value.action)) && record(value.arguments);
/** Only private kernel frames reach this adapter. Calls never enter a serial Host queue. */
export class PlanBridge {
  private owner?: PlanOwner;
  // Only unresolved original executions need transient stopping evidence. Epoch loss clears it.
  private readonly completed = new Map<string, boolean>();
  private readonly channel: ReverseCallChannel<'plan', PlanQuery, PlanResult>;
  constructor(currentEpoch: () => string | null, send: (response: PrivatePlanResponse) => Promise<void>, transportFailed: () => void) {
    this.channel = new ReverseCallChannel('plan', currentEpoch, send, transportFailed, validQuery);
  }
  get frameKinds(): readonly string[] { return this.channel.frameKinds; }
  setOwner(owner: PlanOwner): void {
    if (this.owner && this.owner !== owner) throw new Error('Plan owner is already connected');
    this.owner = owner;
  }
  close(): void {
    this.completed.clear();
    void this.channel.close(new DOMException('Plan channel closed', 'AbortError'));
  }
  drainRuns(runIds: ReadonlySet<string>): Promise<void> {
    return this.channel.drain(query => runIds.has(query.origin.runId), new DOMException('Bot domain execution suspended', 'AbortError'));
  }
  consume(value: unknown): boolean {
    return this.channel.consume(value, async ({ query, epoch, signal, reply, isCurrent }) => {
      const owner = this.owner;
      const originalKey = query ? JSON.stringify([epoch, query.origin, query.view, query.arguments]) : null;
      const work = Promise.resolve().then(async (): Promise<PlanResult> => {
        if (!query || !owner) return unavailablePlanResult(owner ? 'Invalid plan query' : 'Plan owner is unavailable');
        const result = await owner(query, signal);
        // A durable original mutation wins over short-lived executor evidence.
        if (query.action === 'receipt' && originalKey && result.status === 'ready' && !result.mutation) {
          const notStarted = this.completed.get(originalKey);
          if (notStarted !== undefined) return { ...result, executionReceipt: { origin: query.origin, view: query.view,
            executorStopped: true, outcome: notStarted ? 'failed' : 'indeterminate', effect: notStarted ? 'none' : 'unknown' } };
        }
        return result;
      });
      const ownerSettled = work.then(result => {
        if (query?.action === 'mutate' && owner && originalKey && isCurrent() && result.status !== 'ready') {
          this.completed.set(originalKey, result.mutationNotStarted === true);
        }
      }, () => {
        if (query?.action === 'mutate' && owner && originalKey && isCurrent()) this.completed.set(originalKey, false);
      });
      let result: PlanResult;
      try {
        result = await waitWithSignal(work, signal);
      } catch (error) {
        result = signal.aborted ? unavailablePlanResult('Plan query cancelled; any dispatched mutation requires receipt reconciliation')
          : unavailablePlanResult(error instanceof Error ? error.message : 'Plan query failed');
      }
      // The caller can stop waiting before the Knowledge transaction exits.
      void reply(result);
      await ownerSettled;
    }, () => new DOMException('Plan query cancelled', 'AbortError'));
  }
}
