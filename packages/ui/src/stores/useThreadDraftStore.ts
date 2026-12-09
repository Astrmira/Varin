import { create } from 'zustand';
import { ChangeSet, Text, type EditorState } from '@codemirror/state';
import { composerMarkerObjectId, mapComposerReferences, type ComposerReference } from '@/components/chat/composer/editor/references';
import type { ComposerMarkerObject } from '@/components/chat/composer/editor/markers';
import { mapInteractionRanges, type InteractionRange } from '@/components/chat/composer/editor/interactionRanges';
import type { EditorContextAttachment } from '@/lib/agent-editor/types';
import type { InlineCommentDraft } from './useInlineCommentDraftStore';
import type { Attachment, ImageAttachment } from '@varin/protocol';
import type { ContentReference, ContentReferenceInput, ThreadAgentChoice, ThreadIdentity, ThreadModel, ThreadPrepareSource, ThreadPreparedSource, ThreadsAPI } from '@varin/application-client';
import { getRuntimeEndpointGeneration } from '@varin/application-client';
import { useUIStore } from './useUIStore';
import { readUnsentComposer, writeUnsentComposer } from './utils/unsentComposerStorage';

export type ThreadPendingInput = {
  fingerprint: string;
  directoryImportIds?: readonly string[];
  editorText: string;
  editorImages?: readonly ImageAttachment[];
  fileIds?: readonly string[];
  selectedAttachmentIds?: readonly string[];
  goalObjective?: string;
  goalBudget?: number;
  editorContext?: readonly EditorContextAttachment[];
  markerObjectIds?: readonly string[];
  markerOccurrenceIds?: readonly string[];
  inlineContext?: ReadonlyArray<{ key: string; drafts: readonly InlineCommentDraft[] }>;
  preparedSource?: ThreadPreparedSource | null;
  status: 'sending' | 'waiting' | 'unknown';
  inboxId?: string;
} & (
  | { kind: 'submit'; acceptedRunId?: string; acceptedInputId?: string; input: Parameters<ThreadsAPI['submit']>[0] }
  | { kind: 'enqueue'; input: Parameters<ThreadsAPI['enqueue']>[0] }
  | { kind: 'continue'; input: Parameters<NonNullable<ThreadsAPI['collaboration']>['continueChild']>[0] }
);
/** A retained document reference, never the original upload bytes or a filesystem grant. */
export interface ThreadMaterialAttachment {
  snapshotId: string;
  filename: string;
  sourceHash?: string;
  format?: 'pdf' | import('@varin/protocol').OfficeFormat;
}
/** Original bytes stay in memory until the original upload owner confirms its fixed reference. */
export interface DraftFileAttachment {
  id: string;
  filename: string;
  mimeType: string;
  data: Blob;
  imageReference?: number;
  annotation?: import('@/lib/images/annotations').ImageAnnotationDocument;
  uploadKey?: string;
  status: 'selected' | 'preparing' | 'ready' | 'failed';
  attachment?: Attachment;
  preparedScope?: string;
  preparationHost?: number;
  error?: string;
}
export interface DraftSourceSelection {
  /** Display only; never used to resolve physical ownership. */
  locationLabel?: string;
  selection?: ThreadPrepareSource['selection'];
  /** Original project registration, checked after resolving the actual owner. */
  expectedWorkspaceId?: string;
  path: string;
  resourceOwner: ThreadPrepareSource['resourceOwner'];
  mode: ThreadPrepareSource['mode'];
  contentMode: ThreadPrepareSource['content']['mode'];
  captureScopes: string[];
}
export interface DraftSelectedAttachment { id: string; host: number; filename: string; selection: import('@varin/protocol').AttachmentSelection; sourceKey?: string; attachment?: Attachment }
export interface ThreadFirstSend extends ContentReferenceInput {
  directoryImportIds?: readonly string[];
  imageObjects?: readonly ComposerMarkerObject[];
  materials?: ReadonlyArray<{ snapshotId: string }>;
  attachmentImageReferences?: Record<string, number>;
  markerObjectIds?: readonly string[];
  markerOccurrenceIds?: readonly string[];
  selectedAttachments?: readonly DraftSelectedAttachment[];
  referenceScope?: string;
  skills?: import('@varin/application-client').ThreadSkillSelection[];
  references?: import('@varin/application-client').ThreadObjectReference[];
  key: string;
  text: string;
  editorText: string;
  images: ImageAttachment[];
  files: DraftFileAttachment[];
  model?: ThreadModel;
  harness?: { draftId: string; options: NonNullable<import('@varin/application-client').ThreadSubmit['harnessOptions']> };
  agent?: ThreadAgentChoice;
  workspacePath?: string;
  sourceSelection?: DraftSourceSelection;
  /** Explicit chat-only source intent, distinct from omitted/inherited source. */
  sourceDisabled?: boolean;
  editorContext: readonly EditorContextAttachment[];
  inlineContext: ReadonlyArray<{ key: string; drafts: readonly InlineCommentDraft[] }>;
  goalObjective?: string;
  goalBudget?: number;
  status: 'sending' | 'failed';
  error?: string;
}
export type ThreadMessagePreview = Pick<ThreadFirstSend, 'key' | 'editorText' | 'images' | 'files' | 'selectedAttachments' | 'attachmentImageReferences' | 'contentReferences' | 'contentReferenceOccurrences'>;

export type MessageDraftContents = Pick<ThreadDraft, 'text' | 'images' | 'materials' | 'files' | 'references' | 'interactions' |
  'editorState' | 'markerObjects' | 'retainedContentReferences' | 'selectedAttachments' | 'directoryImports'>;

export interface ThreadDraft {
  messageEdit?: { request: import('@varin/application-client').ThreadMessageEdit; previous: MessageDraftContents; appliedHead?: string | null };
  directoryImports?: import('@/lib/agent-runtime/directoryImports').DirectoryImportDraft[];
  /** Frozen at draft creation. Navigation moves never reselect this work's project/source. */
  organization?: import('@varin/application-client').ConversationOrganizationPlacement;
  projectId?: string;
  /** Original creation default consumed once; explicit source changes never reapply it. */
  creationDefaultsApplied?: boolean;
  botId?: string;
  botMemory?: import('@varin/application-client').BotConversationMemorySettings;
  /** Bound content and media objects share this draft's CodeMirror history. */
  markerObjects?: readonly ComposerMarkerObject[];
  editorState?: EditorState;
  /** Retain captures reachable through undo until this draft/history is released. */
  retainedContentReferences?: readonly ContentReference[];
  /** Unsent edits of historical images, owned by this conversation's local draft. */
  imageAnnotations?: Record<string, import('@/lib/images/annotations').ImageAnnotationDocument>;
  /** Latest explicit action per source; retry snapshots share this draft's in-memory lifetime. */
  interactionSends?: Record<string, { fingerprint: string; pending?: ThreadPendingInput; receipt?: { status: 'sent' | 'queued'; inputId?: string } }>;
  interactions?: readonly InteractionRange[];
  interactionAttachments?: Record<string, string>;
  selectedAttachments?: readonly DraftSelectedAttachment[];
  composerWorkflow?: import('@/components/thread/composerWorkflowState').ComposerWorkflowState;
  references?: readonly import('@/components/chat/composer/editor/references').ComposerReference[];
  harnessId?: string | null;
  externalConversationId?: string;
  /** Idempotent preparation identity, retained after uncertain create/connection results. */
  externalPreparationKey?: string;
  externalConversationHost?: number;
  externalInput?: import('@varin/application-client').ExternalInput & { key: string };
  /** Keep the original delivery target when reconciling an uncertain send. */
  externalInputOptions?: import('@varin/application-client').ExternalSendOptions;
  externalInputSnapshot?: { editorText: string; markerObjectIds?: readonly string[]; markerOccurrenceIds?: readonly string[]; images: readonly ImageAttachment[]; fileIds?: readonly string[] };
  externalModels?: Record<string, string>;
  externalOptions?: Record<string, { thinking?: string; mode?: string; config?: Record<string, string> }>;
  text: string;
  images: import('@/lib/images/annotations').EditableImageAttachment[];
  materials: ThreadMaterialAttachment[];
  /** Next-input selection. The active picker reads the Run, not this draft. */
  model?: ThreadModel;
  /** A picker choice becomes this Bot conversation's model when its first message is sent. */
  botModelOverride?: boolean;
  /** Consumed model transitions survive closing/reopening this in-memory draft. */
  modelObservation?: {
    preference?: { model: ThreadModel | null };
    run?: { id: string; active: boolean; model: ThreadModel };
  };
  workFocus?: import('@varin/protocol').WorkFocusId;
  preparedSource: ThreadPreparedSource | null;
  workspacePath?: string;
  goalArmed?: boolean;
  pendingInput?: ThreadPendingInput;
  inboxObservations?: string[];
  identity?: ThreadIdentity;
  files?: DraftFileAttachment[];
  firstSend?: ThreadFirstSend;
  /** Paint the accepted first input until its native history snapshot arrives. */
  firstMessageReceipt?: ThreadMessagePreview & { text: string; inputId: string };
  outgoingMessage?: ThreadMessagePreview & { expectedHead: string | null; inputId?: string };
  sendError?: string;
  sourceSelection?: DraftSourceSelection;
  /** Explicit chat-only source intent, distinct from omitted/inherited source. */
  sourceDisabled?: boolean;
  /** Unsent collaboration input and exact per-recipient attempts, retained in memory only. */
  collaboration?: {
    afterCurrent?: boolean;
    targets: ThreadIdentity[];
    reply?: import('@varin/protocol').MessageFeedEntry;
    /** A receipt consumes the original editor batch, even after uncertain retry. */
    snapshot?: { editorText: string; markerObjectIds?: readonly string[]; markerOccurrenceIds?: readonly string[];
      images: readonly ImageAttachment[]; fileIds?: readonly string[]; selectedAttachmentIds?: readonly string[] };
    attempts?: Array<{ request: Parameters<NonNullable<ThreadsAPI['messages']>['send']>[1]; receipt?: import('@varin/protocol').MessageReceipt; error?: string }>;
    sending?: boolean;
  };
}
export function sameThreadModel(left: ThreadModel | null | undefined, right: ThreadModel | null | undefined): boolean {
  return left === right || Boolean(left && right && left.providerId === right.providerId && left.modelId === right.modelId
    && left.thinkingLevel === right.thinkingLevel && Object.is(left.temperature, right.temperature));
}
export const EMPTY_THREAD_DRAFT: ThreadDraft = Object.freeze({ text: '', images: [], materials: [], preparedSource: null });
type SavedComposer = Pick<ThreadDraft, 'text' | 'references' | 'markerObjects' | 'interactions' | 'inboxObservations'>;

function savedComposerKey(key: string, identity?: ThreadIdentity): string | undefined {
  // The live draft store also accepts workflow keys built by appending a suffix.
  if (!key.startsWith('["') || !key.endsWith('"]')) return;
  let parts: unknown;
  try { parts = JSON.parse(key); } catch { return; }
  if (!Array.isArray(parts) || parts.length !== 3) return;
  const [host, thread, branch] = parts;
  if (typeof host !== 'string' || typeof thread !== 'string' || typeof branch !== 'string') return;
  // A materialized Thread keeps its live composer key but saves under its actual identity.
  if (identity) return JSON.stringify([host, identity.threadId, identity.branchId]);
  if (thread !== 'draft' && branch) return key;
}

function readSavedComposer(key: string): SavedComposer | undefined {
  if (!useUIStore.getState().persistChatDraft) return;
  const storageKey = savedComposerKey(key);
  if (!storageKey) return;
  const json = readUnsentComposer(storageKey);
  if (!json) return;
  try {
    const saved = JSON.parse(json) as SavedComposer & { inboxObservation?: { inboxId: string } };
    if (typeof saved.text !== 'string') throw new Error('Invalid saved draft');
    const host = getRuntimeEndpointGeneration();
    return { text: saved.text, interactions: saved.interactions, references: saved.references?.map(reference => ({ ...reference, host })),
      markerObjects: saved.markerObjects?.map(object => ({ ...object, host })), inboxObservations: saved.inboxObservations ?? (saved.inboxObservation ? [saved.inboxObservation.inboxId] : undefined) };
  } catch {
    writeUnsentComposer(storageKey, null);
  }
}

function saveComposer(key: string, next: ThreadDraft, previous: ThreadDraft) {
  if (!useUIStore.getState().persistChatDraft || (next.text === previous.text && next.references === previous.references
    && next.markerObjects === previous.markerObjects && next.interactions === previous.interactions && next.identity === previous.identity
    && next.pendingInput?.inboxId === previous.pendingInput?.inboxId && next.inboxObservations === previous.inboxObservations)) return;
  const storageKey = savedComposerKey(key, next.identity);
  if (!storageKey) return;
  // Save text and structured text quotes. Uploads, image bytes, undo history and send attempts live with the live composer.
  const markerObjects = next.markerObjects?.filter(object => object.payload.kind === 'quote' && !object.payload.reference.image);
  const savedIds = new Set(markerObjects?.map(object => object.id));
  const references: ComposerReference[] = [], removed: { from: number; to: number }[] = [];
  for (const ref of next.references ?? []) {
    const objectId = composerMarkerObjectId(ref);
    if (objectId && !savedIds.has(objectId)) removed.push({ from: ref.from, to: ref.to });
    else if (!['attachment', 'draft-file', 'backend-command'].includes(ref.target.kind)) references.push(ref);
  }
  const changes = removed.length ? ChangeSet.of(removed, next.text.length) : undefined;
  const text = changes ? changes.apply(Text.of(next.text.split('\n'))).toString() : next.text;
  const inboxObservations = next.pendingInput?.inboxId && !next.inboxObservations?.includes(next.pendingInput.inboxId)
    ? [...next.inboxObservations ?? [], next.pendingInput.inboxId] : next.inboxObservations;
  if (!text.trim() && !inboxObservations?.length) { writeUnsentComposer(storageKey, null); return; }
  const saved: SavedComposer = { text, inboxObservations, references: changes ? mapComposerReferences(references, changes) : references, markerObjects,
    interactions: changes && next.interactions ? mapInteractionRanges(next.interactions, changes) : next.interactions };
  writeUnsentComposer(storageKey, JSON.stringify(saved));
}

/** Durable composer content is separate from execution receipts and the editor's live state. */
export const useThreadDraftStore = create<{
  drafts: Record<string, ThreadDraft>;
  patch(key: string, patch: Partial<ThreadDraft> | ((draft: ThreadDraft) => Partial<ThreadDraft>)): void;
  remove(key: string): void;
}>((set) => ({
  drafts: {},
  patch: (key, patch) => set(state => {
    const draft = state.drafts[key] ?? { ...EMPTY_THREAD_DRAFT, ...readSavedComposer(key) };
    const change = typeof patch === 'function' ? patch(draft) : patch;
    const next = { ...draft, ...change };
    if (typeof change.text === 'string' && change.text !== draft.text) {
      let from = 0, to = draft.text.length, end = change.text.length;
      while (from < to && from < end && draft.text[from] === change.text[from]) from++;
      while (to > from && end > from && draft.text[to - 1] === change.text[end - 1]) { to--; end--; }
      const changes = ChangeSet.of({ from, to, insert: change.text.slice(from, end) }, draft.text.length);
      if (change.interactions === undefined && draft.interactions?.length) next.interactions = mapInteractionRanges(draft.interactions, changes);
      if (change.references === undefined && draft.references?.length) next.references = mapComposerReferences(draft.references, changes);
    }
    if (change.markerObjects && change.markerObjects !== draft.markerObjects && change.retainedContentReferences === undefined) {
      const retained = new Map((draft.retainedContentReferences ?? []).map(reference => [reference.ref, reference]));
      for (const object of change.markerObjects) {
        const reference = object.payload.kind === 'quote' ? object.payload.reference : object.payload.contentReference;
        if (reference) retained.set(reference.ref, reference);
      }
      next.retainedContentReferences = [...retained.values()];
    }
    if (change.images?.some(image => image.reference === undefined)) {
      let reference = Math.max(0, ...(next.files ?? []).map(file => file.imageReference ?? 0), ...change.images.map(image => image.reference ?? 0));
      next.images = change.images.map(image => image.reference === undefined ? { ...image, reference: ++reference } : image);
    }
    if (sameThreadModel(draft.model, next.model)) next.model = draft.model;
    // Empty/unchanged updates are observations, not new draft generations.
    if (state.drafts[key] && Object.keys(next).every(key => Object.is(draft[key as keyof ThreadDraft], next[key as keyof ThreadDraft]))) return state;
    saveComposer(key, next, draft);
    return { drafts: { ...state.drafts, [key]: next } };
  }),
  remove: key => set(state => {
    const storageKey = savedComposerKey(key, state.drafts[key]?.identity);
    if (storageKey) writeUnsentComposer(storageKey, null);
    const drafts = { ...state.drafts }; delete drafts[key]; return { drafts };
  }),
}));
