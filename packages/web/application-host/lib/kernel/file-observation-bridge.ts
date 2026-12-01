import type { FileObservationOwner } from './file-observation-owner.js';
import type { FileObservationOwnerQuery, FileObservationOwnerResult, FileObservationOwnerHint } from './protocol.generated.js';
import { ReverseCallChannel, reverseCallRecord as record, reverseCallText as text, type ReverseCallResponse } from './reverse-call-channel.js';

export type PrivateFileObservationResponse = ReverseCallResponse<'file-observation', FileObservationOwnerResult>;
const position = (value: unknown): boolean => value === null || record(value) && text(value.sourceId)
  && Number.isSafeInteger(value.generation) && Number(value.generation) > 0 && Number.isSafeInteger(value.sequence) && Number(value.sequence) >= 0;
function validQuery(value: unknown): value is FileObservationOwnerQuery {
  if (!record(value)) return false;
  if(value.action==='release')return text(value.receiptId);
  if (value.action === 'close' || value.action === 'discard') return text(value.receiptId) && text(value.watchId)
    && (value.action === 'close' || text(value.token));
  const target = value.target;
  if (!['open','resume', 'begin', 'finish'].includes(String(value.action)) || !record(target)
    || !text(target.receiptId) || !text(target.followupId) || !text(target.sourceRunId) || !text(target.threadId)
    || !Number.isSafeInteger(target.sourceIndex) || Number(target.sourceIndex) < 0
    || !text(target.path) || typeof target.immutable !== 'boolean' || !record(target.source)
    || !text(target.source.workspace_id) || !text(target.source.execution_workspace_id)) return false;
  if (value.action === 'open'||value.action==='resume') return true;
  return text(value.watchId) && position(value.after) && (value.action === 'begin' || text(value.token));
}

/** Epoch-fenced owner rendezvous. Cancellation drains the same owner query; it does
 * not turn transport completion into a file fact or grant revocation. */
export class FileObservationBridge {
  private owner?: FileObservationOwner;
  private readonly channel: ReverseCallChannel<'file-observation', FileObservationOwnerQuery, FileObservationOwnerResult>;
  constructor(currentEpoch: () => string | null, send: (response: PrivateFileObservationResponse) => Promise<void>, transportFailed: () => void) {
    this.channel = new ReverseCallChannel('file-observation', currentEpoch, send, transportFailed, validQuery, ['invalidated']);
  }
  get frameKinds(): readonly string[] { return this.channel.frameKinds; }
  setOwner(owner: FileObservationOwner): void {
    if (this.owner && this.owner !== owner) throw new Error('File observation owner is already connected');
    this.owner = owner;
  }
  close(): void {
    void this.channel.close();
    this.owner?.reset();
  }
  consume(value: unknown): boolean {
    if (this.channel.consumeNotice(value, 'invalidated', frame => {
      if (frame.scope === 'root' && text(frame.rootId) && text(frame.canonicalRoot)
        || frame.scope === 'receipt' && text(frame.receiptId) && typeof frame.revoked === 'boolean') this.owner?.invalidate(frame as unknown as FileObservationOwnerHint);
    })) return true;
    return this.channel.consume(value, async ({ query, signal, reply }) => {
      const owner = this.owner;
      let result: FileObservationOwnerResult;
      try { result = !query ? { ok: false, code: 'invalid' }
        : !owner ? { ok: false, code: 'source_unavailable' } : await owner.query(query, signal); }
      catch { result = { ok: false, code: signal.aborted ? 'cancelled' : 'source_unavailable' }; }
      if (signal.aborted && result.ok && owner && query) {
        // A cancellation can win after open/begin allocated its own handle but
        // before Rust received that handle. Release only this query's resource.
        const cleanup = new AbortController().signal;
        if ((query.action === 'open'||query.action==='resume'&&'allocated'in result&&result.allocated) && 'watchId' in result) await owner.query({ action: 'close',
          receiptId: query.target.receiptId, watchId: result.watchId }, cleanup);
        if (query.action === 'begin' && 'token' in result) await owner.query({ action: 'discard',
          receiptId: query.target.receiptId, watchId: query.watchId, token: result.token }, cleanup);
        result = { ok: false, code: 'cancelled' };
      }
      await reply(result);
    });
  }
}
