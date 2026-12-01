import { waitWithSignal } from '../cancellation.js';
import type { MemoryToolOwner, MemoryQuery, MemoryResult } from './memory-owner.js';

import { ReverseCallChannel, reverseCallRecord as record, reverseCallText as text, type ReverseCallResponse } from './reverse-call-channel.js';

export type PrivateMemoryResponse = ReverseCallResponse<'memory', MemoryResult>;
export const unavailableMemoryResult = (message: string): MemoryResult => ({ status: 'unknown', message });
const validQuery = (value: unknown): value is MemoryQuery => record(value) && text(value.runId)
  && ['synchronize', 'tool', 'receipt'].includes(String(value.action)) && record(value.scope);
/** Only private kernel frames reach this adapter. Calls never enter a serial Host queue. */
export class MemoryBridge {
  private owner?: MemoryToolOwner;
  // Cancelled original owner results remain only for this kernel epoch; close clears them.
  private readonly completed = new Map<string, MemoryResult>();
  private readonly channel: ReverseCallChannel<'memory', MemoryQuery, MemoryResult>;
  constructor(currentEpoch: () => string | null, send: (response: PrivateMemoryResponse) => Promise<void>, transportFailed: () => void) {
    this.channel = new ReverseCallChannel('memory', currentEpoch, send, transportFailed, validQuery);
  }
  get frameKinds(): readonly string[] { return this.channel.frameKinds; }
  setOwner(owner: MemoryToolOwner): void {
    if (this.owner && this.owner !== owner) throw new Error('Memory owner is already connected');
    this.owner = owner;
  }
  close(): void {
    this.completed.clear();
    void this.channel.close(new DOMException('Memory channel closed', 'AbortError'));
  }
  drainRuns(runIds: ReadonlySet<string>): Promise<void> {
    return this.channel.drain(query => runIds.has(query.runId), new DOMException('Bot domain execution suspended', 'AbortError'));
  }
  consume(value: unknown): boolean {
    return this.channel.consume(value, async ({ query, epoch, signal, reply, isCurrent }) => {
      const owner = this.owner;
      const originKey = query?.origin ? JSON.stringify([epoch, query.runId, query.origin]) : null;
      const work = Promise.resolve().then(async (): Promise<MemoryResult> => {
        if (!query || !owner) return unavailableMemoryResult(owner ? 'Invalid memory query' : 'Memory owner is unavailable');
        const result = await owner(query, signal);
        if (query.action === 'receipt' && originKey && result.status === 'ready' && !result.memoryReceipt) {
          const original = this.completed.get(originKey);
          if (original) return { ...result, executionReceipt: { executorStopped: true,
            outcome: original.status !== 'ready' && original.mutationNotStarted === true ? 'failed' : 'indeterminate',
            effect: original.status !== 'ready' && original.mutationNotStarted === true ? 'none' : 'unknown', result: original } };
        }
        return result;
      });
      const ownerSettled = work.then(result => {
        if (query?.action === 'tool' && originKey && isCurrent() && signal.aborted && result.status !== 'ready') {
          this.completed.set(originKey, result);
        }
      }, () => {
        if (query?.action === 'tool' && originKey && isCurrent()) {
          this.completed.set(originKey, unavailableMemoryResult('Original memory owner settled without a confirmed result'));
        }
      });
      let result: MemoryResult;
      try {
        result = await waitWithSignal(work, signal);
      } catch (error) {
        result = signal.aborted ? unavailableMemoryResult('Memory query cancelled; any dispatched mutation requires receipt reconciliation')
          : unavailableMemoryResult(error instanceof Error ? error.message : 'Memory query failed');
      }
      // The caller can stop waiting before the Knowledge transaction exits.
      void reply(result);
      await ownerSettled;
    }, () => new DOMException('Memory query cancelled', 'AbortError'));
  }
}
