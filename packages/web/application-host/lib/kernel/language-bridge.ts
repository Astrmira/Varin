import { waitWithSignal } from '../cancellation.js';
import type { LanguageQuery } from './protocol.generated.js';
import type { LanguageToolOwner, LanguageResult } from './language-owner.js';
import { ReverseCallChannel, reverseCallRecord as record, reverseCallText as text, type ReverseCallResponse } from './reverse-call-channel.js';

export type PrivateLanguageResponse = ReverseCallResponse<'language', LanguageResult>;
export const unavailableLanguageResult = (message: string): LanguageResult => ({ status: 'unavailable', items: [], omissions: { outOfScope: 0, unmappable: 0, stale: 0, unavailable: 0 }, message });
const validQuery = (value: unknown): value is LanguageQuery => {
  if (!record(value) || !['runId','threadId','grantId','path'].every(key => text(value[key]))
    || !record(value.source) || !['workspace_id','execution_workspace_id'].every(key => text(record(value.source) ? value.source[key] : undefined))
    || !['live_root','materialized','fixed_branch','native_workspace'].includes(String(value.source.mode))
    || !(value.physicalRoot === null || record(value.physicalRoot) && ['hostId','canonicalRoot','rootId'].every(key => text(record(value.physicalRoot) ? value.physicalRoot[key] : undefined)))
) return false;
  const noPosition = value.line === undefined && value.character === undefined;
  const position = [value.line, value.character].every(item => Number.isSafeInteger(item) && Number(item) >= 0 && Number(item) <= 4294967295);
  switch (value.method) {
    case 'definition': case 'references': case 'hover':
      return position && value.query === undefined && value.direction === undefined;
    case 'diagnostics': case 'document_symbols': case 'structure':
      return noPosition && value.query === undefined && value.direction === undefined;
    case 'workspace_symbols':
      return noPosition && typeof value.query === 'string' && value.direction === undefined;
    case 'call_hierarchy':
      return position && value.query === undefined && (value.direction === 'incoming' || value.direction === 'outgoing');
    default: return false;
  }
};
/** Only private kernel frames reach this adapter. Calls never enter a serial Host queue. */
export class LanguageBridge {
  private owner?: LanguageToolOwner;
  private readonly channel: ReverseCallChannel<'language', LanguageQuery, LanguageResult>;
  constructor(currentEpoch: () => string | null, send: (response: PrivateLanguageResponse) => Promise<void>, transportFailed: () => void) {
    this.channel = new ReverseCallChannel('language', currentEpoch, send, transportFailed, validQuery);
  }
  get frameKinds(): readonly string[] { return this.channel.frameKinds; }
  setOwner(owner: LanguageToolOwner): void {
    if (this.owner && this.owner !== owner) throw new Error('Language owner is already connected');
    this.owner = owner;
  }
  async releaseSource(match: { runId?: string; grantId?: string }): Promise<void> {
    this.channel.cancelWhere(query => (match.runId === undefined || query.runId === match.runId)
      && (match.grantId === undefined || query.grantId === match.grantId),
    new DOMException('Language source retired', 'AbortError'));
    await this.owner?.releaseSource?.(match);
  }
  close(): void {
    void this.channel.close(new DOMException('Language channel closed', 'AbortError'));
    void this.owner?.releaseSource?.({}).catch(() => undefined); // Unknown process exits remain owned by the supervisor.
  }
  consume(value: unknown): boolean {
    return this.channel.consume(value, async ({ query, signal, reply }) => {
      let result: LanguageResult;
      try {
        result = query && this.owner ? await waitWithSignal(this.owner(query, signal), signal)
          : unavailableLanguageResult(this.owner ? 'Invalid language query' : 'Language owner is unavailable');
      } catch (error) {
        result = signal.aborted ? { ...unavailableLanguageResult('Language query cancelled'), status: 'cancelled' }
          : unavailableLanguageResult(error instanceof Error ? error.message : 'Language query failed');
      }
      await reply(result);
    }, () => new DOMException('Language query cancelled', 'AbortError'));
  }
}
