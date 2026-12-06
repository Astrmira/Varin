import { validToolOrigin } from './protocol.generated.js';
import { resourceQueryFailure, type ResourceQuery, type ResourceOwner, type ResourceToolResult } from './resource-owner.js';
import { ReverseCallChannel, reverseCallRecord as record, reverseCallText as text, type ReverseCallResponse } from './reverse-call-channel.js';

export type PrivateResourceResponse = ReverseCallResponse<'resource', ResourceToolResult>;
const keys = (value: Record<string, unknown>, allowed: string[]) => Object.keys(value).every(key => allowed.includes(key));
const validRequest = (value: unknown): value is ResourceQuery['request'] => record(value) && (
  value.kind === 'organization' && text(value.operationId) && ['executors', 'external_sessions', 'create_bot_conversation', 'external_metadata', 'labels', 'create_conversation', 'ensure_initialized'].includes(String(value.action)) && record(value.input) && keys(value, ['kind', 'operationId', 'action', 'input'])
  || value.kind === 'attachment_report' && Array.isArray(value.refs) && value.refs.every(text) && (value.sourceThreadId === undefined && value.sourceBranchId === undefined || text(value.sourceThreadId) && text(value.sourceBranchId)) && keys(value, ['kind', 'refs', 'sourceThreadId', 'sourceBranchId'])
  || value.kind === 'attachment_prepare' && text(value.operationId) && text(value.targetThreadId) && (value.targetBranchId === undefined || typeof value.targetBranchId === 'string') && Array.isArray(value.attachments)
    && (value.location === undefined || text(value.location)) && keys(value, ['kind', 'operationId', 'targetThreadId', 'targetBranchId', 'attachments', 'location'])
  || value.kind === 'attachment_release' && text(value.operationId) && text(value.targetThreadId) && (value.targetBranchId === undefined || typeof value.targetBranchId === 'string') && keys(value, ['kind', 'operationId', 'targetThreadId', 'targetBranchId'])
  || value.kind === 'attachment' && text(value.ref) && (value.view === undefined || ['path', 'bytes', 'content'].includes(String(value.view))) && ['offset', 'limit'].every(key => value[key] === undefined || Number.isSafeInteger(value[key]) && Number(value[key]) >= (key === 'offset' ? 0 : 1)) && keys(value, ['kind', 'ref', 'view', 'offset', 'limit'])
  || value.kind === 'skill' && text(value.resourceId) && (value.activationId === undefined || text(value.activationId)) && keys(value, ['kind', 'resourceId', 'activationId'])
  || value.kind === 'skill-resource' && text(value.resourceId) && typeof value.relativePath === 'string'
    && (value.activationId === undefined || text(value.activationId)) && keys(value, ['kind', 'resourceId', 'relativePath', 'activationId'])
  || value.kind === 'instruction-scope' && typeof value.targetPath === 'string'
    && (value.targetType === undefined || value.targetType === 'file' || value.targetType === 'directory')
    && keys(value, ['kind', 'targetPath', 'targetType'])
  || value.kind === 'ui' && text(value.ref)
    && (value.view === undefined || ['summary', 'source', 'state', 'screen', 'structure'].includes(String(value.view)))
    && (value.file === undefined || typeof value.file === 'string')
    && ['startLine', 'endLine', 'offset', 'limit'].every(key => value[key] === undefined || Number.isSafeInteger(value[key]) && Number(value[key]) >= (key === 'offset' ? 0 : 1))
    && keys(value, ['kind', 'ref', 'view', 'file', 'startLine', 'endLine', 'offset', 'limit']));
const validQuery = (value: unknown): value is ResourceQuery => record(value) && text(value.runId) && validToolOrigin(value.origin)
  && text(value.callId) && validRequest(value.request)
  && (value.request.kind === 'organization' ? value.resourceCheckpointId == null || text(value.resourceCheckpointId) : text(value.resourceCheckpointId))
  && keys(value, ['runId', 'origin', 'callId', 'resourceCheckpointId', 'request']);

/** The private kernel channel owns call/epoch identity. A model never selects source or snapshot. */
export class ResourceBridge {
  private owner?: ResourceOwner;
  private readonly channel: ReverseCallChannel<'resource', ResourceQuery, ResourceToolResult>;
  constructor(currentEpoch: () => string | null, send: (response: PrivateResourceResponse) => Promise<void>, transportFailed: () => void) {
    this.channel = new ReverseCallChannel('resource', currentEpoch, send, transportFailed, validQuery);
  }
  get frameKinds(): readonly string[] { return this.channel.frameKinds; }
  setOwner(owner: ResourceOwner): void {
    if (this.owner && this.owner !== owner) throw new Error('Resource owner is already connected');
    this.owner = owner;
  }
  close(): void {
    void this.channel.close(new DOMException('Resource channel closed', 'AbortError'));
  }
  consume(value: unknown): boolean {
    return this.channel.consume(value, async ({ query, signal, reply }) => {
      let result: ResourceToolResult;
      try {
        result = !query ? resourceQueryFailure('invalid', 'Invalid resource query')
          : !this.owner ? resourceQueryFailure('unavailable', 'Resource owner is unavailable', query)
            // The reply is also the native caller's drain receipt. Cancellation
            // must wait for the original reader/transfer, not just stop observing it.
            : await this.owner(query, signal);
      } catch {
        result = resourceQueryFailure(signal.aborted ? 'cancelled' : 'unavailable',
          signal.aborted ? 'Resource query was cancelled' : 'Resource owner could not read the bound view');
      }
      if (signal.aborted) result = resourceQueryFailure('cancelled', 'Resource query was cancelled');
      await reply(result);
    }, () => new DOMException('Resource query cancelled', 'AbortError'));
  }
}
