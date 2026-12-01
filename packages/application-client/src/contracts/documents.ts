import type {
  DocumentsWorkspaceEditAPI,
  VarinWorkspaceEditSurfaceChange,
  VarinWorkspaceEditSurfaceReceipt,
} from '../documents-workspace-edit.js';
import type { Subscription } from './surface.js';
import type { AgentInputContext, AgentInputSnapshotConsumer } from '@varin/protocol';

export interface VarinWorkspaceIdentity {
  nativeSource?:{workspaceId:string;executionWorkspaceId:string;branchId:string;scope?:string};
  workspaceId: string;
  hostId: string;
  epoch: number;
}

export interface VarinResourceReference {
  workspaceId: string;
  resourceId: string;
}

export interface VarinResourceIdentity {
  coordinationId: string;
  /** Registered references to this same target, including the requested reference. */
  aliases: VarinResourceReference[];
}

export interface WorkspaceMutationOwner {
  kind: string;
  id: string;
  generation?: number;
}

export interface WorkspaceMutationToken {
  workspaceId: string;
  epoch: number;
  owner: WorkspaceMutationOwner;
}

/** File encoding capabilities supplied by the native file owner. */
export interface VarinTextCodec {
  encoding: string;
  label: string;
  read: boolean;
  write: boolean;
  bom: boolean;
  defaultBom: boolean;
  stateful: boolean;
}

/** Resolved disk representation bound to the original raw document revision. */
export interface VarinTextFormat {
  encoding: string;
  bom: boolean;
  lineEnding: 'lf' | 'crlf' | 'cr' | 'mixed' | 'none';
  defaultLineEnding: 'lf' | 'crlf' | 'cr';
  source: string;
}

export interface VarinDocumentReadOptions {
  encoding?: string;
  /** Explicit user reinterpretation, never an automatically detected preference. */
  rememberEncoding?: boolean;
}

export type VarinDocumentReadResult =
  | {
      status: 'ready';
      epoch: number;
      resource: VarinResourceReference;
      revision: string;
      content: string;
      encoding: string;
      bom: boolean;
      format?: VarinTextFormat;
      byteLength: number;
      modifiedAt?: string;
    }
  | {
      status: 'missing';
      epoch: number;
      resource: VarinResourceReference;
      format?: VarinTextFormat;
    }
  | {
      status: 'binary';
      epoch: number;
      resource: VarinResourceReference;
      revision: string;
      byteLength: number;
      mime?: string;
    }
  | {
      status: 'unsupported-encoding';
      epoch: number;
      resource: VarinResourceReference;
      revision: string;
      byteLength: number;
      candidates?: string[];
    };

/** Edits use UTF-16 offsets in the LF-normalized text at the original raw revision. */
export interface VarinTextEdit {
  start: number;
  end: number;
  text: string;
}

export interface VarinDocumentWriteRequest {
  token: WorkspaceMutationToken;
  resource: VarinResourceReference;
  content: string;
  encoding: string;
  bom: boolean;
  expectedRevision: string | null;
  /** Interpretation returned by the read at expectedRevision; never re-resolve mutable settings. */
  sourceFormat?: VarinTextFormat;
  edits?: VarinTextEdit[];
  lineEnding?: 'lf' | 'crlf' | 'cr' | 'mixed';
  /** Set only for an explicit format conversion. Updated after the original write receipt. */
  rememberEncoding?: boolean;
  operationId: string;
}

/** Durable save intent. Authentication/mutation tokens are supplied by the active connection. */
export type VarinDocumentPendingSave = Omit<VarinDocumentWriteRequest, 'token'>;

export type VarinDocumentWriteResult =
  | { status: 'written'; revision: string; byteLength: number; encoding?: string; bom?: boolean; format?: VarinTextFormat; modifiedAt?: string }
  | { status: 'conflict'; current: Omit<VarinDocumentReadResult, 'content'> }
  | { status: 'stale-epoch'; currentEpoch: number };

export interface VarinDocumentMoveRequest {
  token: WorkspaceMutationToken;
  from: VarinResourceReference;
  to: VarinResourceReference;
  expectedRevision: string;
  operationId: string;
}

export type VarinDocumentMoveResult =
  | { status: 'moved'; resource: VarinResourceReference; revision: string; byteLength: number; modifiedAt?: string }
  | { status: 'missing'; resource: VarinResourceReference }
  | { status: 'target-exists'; resource: VarinResourceReference }
  | { status: 'conflict'; current: Omit<VarinDocumentReadResult, 'content'> }
  | { status: 'stale-epoch'; currentEpoch: number };

export interface VarinDocumentDeleteRequest {
  token: WorkspaceMutationToken;
  resource: VarinResourceReference;
  expectedRevision: string;
  operationId: string;
}

export type VarinDocumentDeleteResult =
  | { status: 'deleted'; resource: VarinResourceReference }
  | { status: 'missing'; resource: VarinResourceReference }
  | { status: 'conflict'; current: Omit<VarinDocumentReadResult, 'content'> }
  | { status: 'stale-epoch'; currentEpoch: number };

type VarinWorkspaceFileEventPosition = {
  /** Present for an observed Documents operation, never inferred from an OS notification. */
  operationId?: string;
  sourceId: string;
  generation: number;
  sequence: number;
};

export type VarinWorkspaceFileEvent = VarinWorkspaceFileEventPosition & (
  | { kind: 'created' | 'changed' | 'deleted'; resource: VarinResourceReference; revision?: string }
  | { kind: 'invalidated'; resource: VarinResourceReference; reason: 'entry-changed' }
  | { kind: 'moved'; from: VarinResourceReference; resource: VarinResourceReference; revision?: string }
  | { kind: 'reset'; reason: 'overflow' | 'reconnected' | 'authority-changed' | 'gap' }
);

export type VarinDirtyStateBarrierEvent = {
  action: 'acquire' | 'release';
  barrierId: string;
  caseSensitive: boolean;
  kind: 'dirty-state-barrier';
  paths: string[];
  workspaceId: string;
};

export type VarinDocumentSurfaceOperationEvent = {
  action: 'capture' | 'apply' | 'undo' | 'restore' | 'workspace-edit';
  kind: 'surface-operation';
  operationId: string;
  requestId: string;
  workspaceId: string;
};

export type VarinDocumentWatchEvent =
  | VarinWorkspaceFileEvent
  | VarinDirtyStateBarrierEvent
  | VarinDocumentSurfaceOperationEvent;

export interface VarinDocumentRecoveryJournalSummary {
  journalId: string;
  resource: VarinResourceReference;
  revision: number;
  baseRevision: string | null;
  epoch: number;
  updatedAt: string;
  byteLength: number;
}

export interface VarinDirtyBufferResource {
  baseRevision: string | null;
  normalizeLineEndings?: boolean;
  sourceFormat?: VarinTextFormat;
  /** Hash of the editor-normalized buffer text, not the serialized file bytes. */
  bufferHash?: string;
  documentInstanceId?: string;
  encoding?: string;
  bom?: boolean;
  lineEnding?: 'lf' | 'crlf' | 'cr';
  localEditRevision: number;
  resource: VarinResourceReference;
}

export interface VarinDocumentSurfaceBinding {
  baseRevision: string | null;
  baseFormat?: VarinTextFormat;
  normalizeLineEndings?: boolean;
  bufferHash: string;
  documentInstanceId: string;
  encoding: string;
  bom: boolean;
  lineEnding: 'lf' | 'crlf' | 'cr';
  localEditRevision: number;
  resource: VarinResourceReference;
}

export interface VarinDocumentSurfaceOperationTarget extends VarinDocumentSurfaceBinding {
  newText?: string;
  expectedAppliedRevision?: number;
  expectedAppliedHash?: string;
  restoreState?: {
    baseFormat?: VarinTextFormat;
    normalizeLineEndings?: boolean;
    edits?: VarinTextEdit[];
    baseContent: string;
    baseRevision: string | null;
    encoding: string;
    bom: boolean;
    lineEnding: 'lf' | 'crlf' | 'cr';
  };
}

export interface VarinDocumentSurfaceOperationPayload {
  workspaceEdit?: VarinWorkspaceEditSurfaceChange;
  action: 'capture' | 'apply' | 'undo' | 'restore' | 'workspace-edit';
  barrierId?: string;
  operationId: string;
  requestId: string;
  targets: VarinDocumentSurfaceOperationTarget[];
  workspaceId: string;
}

export interface VarinDocumentSurfaceOperationResourceResult {
  resource: VarinResourceReference;
  status: 'captured' | 'applied' | 'undone' | 'restored' | 'failed';
  documentInstanceId?: string;
  beforeLocalEditRevision?: number;
  beforeHash?: string;
  afterLocalEditRevision?: number;
  afterHash?: string;
  content?: string;
  baseContent?: string;
  edits?: VarinTextEdit[];
  message?: string;
}

export interface VarinDocumentSurfaceOperationCompletion {
  workspaceEdit?: VarinWorkspaceEditSurfaceReceipt;
  generation: number;
  ownerId: string;
  operationId: string;
  requestId: string;
  resources: VarinDocumentSurfaceOperationResourceResult[];
  workspaceId: string;
}

export interface VarinAgentInputSnapshotResource extends VarinDirtyBufferResource {
  edits?: VarinTextEdit[];
  content: string;
  encoding: string;
  bom: boolean;
}

export interface VarinAgentInputSnapshotCaptureRequest {
  generation: number;
  ownerId: string;
  resources: VarinAgentInputSnapshotResource[];
  consumer: AgentInputSnapshotConsumer;
}

export interface VarinDirtyBufferPublication {
  generation: number;
  ownerId: string;
  resources: VarinDirtyBufferResource[];
  updatedAt: string;
  workspaceId: string;
}

export type VarinDocumentRecoveryReadResult =
  | {
      status: 'ready';
      journal: VarinDocumentRecoveryJournalSummary;
      content: string;
      encoding: string;
      bom: boolean;
      sourceFormat?: VarinTextFormat;
      edits?: VarinTextEdit[];
      pendingSave?: VarinDocumentPendingSave;
      pendingEdits?: VarinTextEdit[];
      pendingSaveReconciled?: boolean;
      lineEnding?: 'lf' | 'crlf' | 'cr';
      normalizeLineEndings?: boolean;
    }
  | { status: 'missing'; journalId: string }
  | { status: 'malformed'; journalId: string };

export interface VarinDocumentRecoveryWriteRequest {
  token: WorkspaceMutationToken;
  workspaceId: string;
  recoverySessionId: string;
  resource: VarinResourceReference;
  content: string;
  encoding: string;
  bom: boolean;
  sourceFormat?: VarinTextFormat;
  edits?: VarinTextEdit[];
  pendingSave?: VarinDocumentPendingSave;
  pendingEdits?: VarinTextEdit[];
  lineEnding?: 'lf' | 'crlf' | 'cr';
  normalizeLineEndings?: boolean;
  baseRevision: string | null;
  expectedRevision: number | null;
}

export type VarinDocumentRecoveryWriteResult =
  | { status: 'written'; journal: VarinDocumentRecoveryJournalSummary }
  | { status: 'conflict'; journal: VarinDocumentRecoveryJournalSummary }
  | { status: 'missing'; journalId: string }
  | { status: 'stale-epoch'; currentEpoch: number };

export interface DocumentsAPI extends DocumentsWorkspaceEditAPI {
  /** Codecs supplied by the actual file owner, not by the renderer locale. */
  textEncodings?(): Promise<VarinTextCodec[]>;
  setWorkspaceRetention?(request:{workspaceId:string;ownerId:string;retained:boolean}):Promise<{retained:boolean}>;
  ackDirtyStateBarrier?(request: {
    barrierId: string;
    generation: number;
    ownerId: string;
    workspaceId: string;
  }): Promise<{ acknowledged: boolean }>;
  clearDirtyBuffers(request: {
    generation: number;
    ownerId: string;
    workspaceId: string;
  }): Promise<{ cleared: boolean }>;
  captureAgentInputSnapshot?(request: VarinAgentInputSnapshotCaptureRequest): Promise<AgentInputContext>;
  releaseAgentInputSnapshot?(request: { context: AgentInputContext; consumer: AgentInputSnapshotConsumer }): Promise<{ released: boolean }>;
  readSurfaceOperation?(request: {
    generation: number;
    ownerId: string;
    requestId: string;
    workspaceId: string;
  }): Promise<VarinDocumentSurfaceOperationPayload>;
  completeSurfaceOperation?(request: VarinDocumentSurfaceOperationCompletion): Promise<{ accepted: boolean }>;
  resolveWorkspace(input: { path?: string; workspaceId?: string }): Promise<VarinWorkspaceIdentity>;
  /** Opaque Host and canonical-target identity for coordinating aliases of one file. Never use it as an open path. */
  resolveResourceIdentity(resource: VarinResourceReference): Promise<VarinResourceIdentity>;
  /** Null proves the registered roots cannot intersect; candidate admission failures still reject. */
  resolveResourceIdentity(resource: VarinResourceReference, options: { withinWorkspaceId: string }): Promise<VarinResourceIdentity | null>;
  read(resource: VarinResourceReference, options?: VarinDocumentReadOptions): Promise<VarinDocumentReadResult>;
  write(request: VarinDocumentWriteRequest): Promise<VarinDocumentWriteResult>;
  move(request: VarinDocumentMoveRequest): Promise<VarinDocumentMoveResult>;
  delete(request: VarinDocumentDeleteRequest): Promise<VarinDocumentDeleteResult>;
  watch(
    workspaceId: string,
    listener: (event: VarinDocumentWatchEvent) => void,
    options?: {
      dirtyOwner?: { generation: number; ownerId: string };
      signal?: AbortSignal;
    },
  ): Subscription;
  listRecoveryJournals(request: {
    workspaceId: string;
    recoverySessionId?: string;
  }): Promise<VarinDocumentRecoveryJournalSummary[]>;
  publishDirtyBuffers(request: {
    generation: number;
    ownerId: string;
    resources: VarinDirtyBufferResource[];
    workspaceId: string;
  }): Promise<VarinDirtyBufferPublication>;
  readRecoveryJournal(journalId: string): Promise<VarinDocumentRecoveryReadResult>;
  writeRecoveryJournal(request: VarinDocumentRecoveryWriteRequest): Promise<VarinDocumentRecoveryWriteResult>;
  deleteRecoveryJournal(request: {
    token: WorkspaceMutationToken;
    journalId: string;
    expectedRevision: number;
  }): Promise<
    | { status: 'deleted' }
    | { status: 'missing' }
    | { status: 'conflict'; journal: VarinDocumentRecoveryJournalSummary }
    | { status: 'stale-epoch'; currentEpoch: number }
  >;
}

export type WorkspaceContentSearchHit = {
  resource: VarinResourceReference;
  line: number;
  column: number;
  preview: string;
};

export type WorkspaceContentSearchResult =
  | { status: 'ready'; generation: number; hits: WorkspaceContentSearchHit[] }
  | { status: 'empty'; generation: number }
  | { status: 'cancelled'; generation: number }
  | { status: 'failure'; generation: number; message: string };

export interface WorkspaceContentSearchRequest {
  workspaceId: string;
  query: string;
  maxResults?: number;
  includeHidden?: boolean;
}

export interface WorkspaceSearchAPI {
  searchContent(
    request: WorkspaceContentSearchRequest,
    options?: {
      signal?: AbortSignal;
      onBatch?: (hits: WorkspaceContentSearchHit[]) => void;
    },
  ): Promise<WorkspaceContentSearchResult>;
}
