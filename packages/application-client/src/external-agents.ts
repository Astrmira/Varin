import type { ContentReferenceInput } from './content-reference.js';
import type { Attachment, AttachmentSelection, TodoItem } from '@varin/protocol';
import { runtimeFetch } from './transport/runtime-fetch.js';
import { parseSseStream } from './transport/sse-stream.js';
import { readJsonLines } from './transport/json-lines.js';
import {
  getRuntimeEndpointGeneration,
  subscribeRuntimeEndpointWillChange,
} from './transport/runtime-switch.js';

export type ExternalHarness = 'codex' | 'claude' | 'pi' | 'acp';
export const CODEX_PERMISSION_PROFILE_OPTION = 'codex:permissions';
export const CODEX_SERVICE_TIER_OPTION = 'codex:service-tier';
const waitForExternalReconnect = (signal: AbortSignal) => new Promise<void>(resolve => {
  const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
  const timer = setTimeout(finish, 1500);
  signal.addEventListener('abort', finish, { once: true });
  if (signal.aborted) finish();
});
/** Explicit Host defaults for new drafts, never a remembered last-used choice. */
export interface ExternalAgentDefaults {
  model?: string;
  thinking?: string;
  mode?: string;
}
export interface ExternalAgentConfiguration {
  id: string;
  /** A built-in launch recipe used by an additional named configuration. */
  profileId?: string;
  name: string;
  harness: ExternalHarness;
  enabled: boolean;
  /** Installation discovery intent; enabled remains the compatibility projection. */
  availability?: 'auto' | 'enabled' | 'disabled';
  command: string;
  args: string[];
  defaults?: ExternalAgentDefaults;
}
export interface ExternalAgentProfile {
  id: string;
  productId?: string;
  name: string;
  harness: ExternalHarness;
  description: string;
  installUrl?: string;
  platforms: string[];
  platformArchitectures?: Record<string, string[]>;
  launch: { command: string; args: string[] };
  versionArgs?: string[];
  authentication?: string;
  compatibility?: string;
  installation?: { kind: 'npm' | 'archive' | 'external'; packageName?: string; community?: boolean };
  /** Some upstream servers only expose their version in the protocol handshake. */
  versionProbe?: 'handshake';
}
export interface ExternalAuthentication {
  methods: Array<{ id: string; name: string; description?: string; type: 'agent' | 'terminal'; command?: string; args?: string[] }>;
  guidance?: string;
}
export interface ExternalAgentConfigOption {
  id: string;
  name: string;
  category?: string;
  purpose?: 'permission';
  type?: 'select' | 'boolean';
  /** An adapter can expose choices before the Agent reports its effective default. */
  currentValue?: string | boolean | undefined;
  options: Array<{ value: string; name: string; description?: string; provider?: string }>;
}
export const EXTERNAL_IDLE_MINUTES = [15, 30, 60, 120, 240, 480, 1440, 0] as const;
export const EXTERNAL_IDLE_DEFAULT_MINUTES = 30;
export type ExternalIdleMinutes = typeof EXTERNAL_IDLE_MINUTES[number];
export interface ExternalAgentSettings {
  revision: number;
  profiles?: ExternalAgentProfile[];
  defaultAgent: string | null;
  agents: ExternalAgentConfiguration[];
  idleMinutes?: ExternalIdleMinutes;
  /** Standalone Resource Nodes take this setting from their local configuration file. */
  idleSettingSource?: 'file';
  /** Last negotiated catalogue for the same launch configuration and program version. */
  capabilityCache?: Record<string, ExternalAgentCapabilityCache>;
  host?: { platform: string; architecture: string };
  detections?: ExternalAgentDetection[];
  /** Auto-discovery configurations whose launch program was found on the execution Host. */
  discoveredAgentIds?: string[];
  /** Harness adapters with a native session reader on this Host. */
  nativeSessionReaders?: ExternalHarness[];
}
export type ExternalAgentSettingsInput = Pick<ExternalAgentSettings, 'agents' | 'defaultAgent' | 'idleMinutes'>;
export interface ExternalAgentCapabilityCache {
  capabilities: ExternalAgentCapabilities;
  agentVersion?: string;
  cachedAt: number;
}
export interface ExternalAgentDetection {
  checkedAt?: number;
  id: string;
  status: 'available' | 'missing' | 'failed';
  executable?: string;
  version?: string;
  message?: string;
  code?: string;
  managed?: { version: string; directory: string };
  origin?: ExternalProgramOrigin;
}

export type ExternalProgramOrigin =
  | { kind: 'npm'; packageName: string; prefix: string; onPath: boolean }
  | { kind: 'brew'; token: string; cask: boolean; prefix: string }
  | { kind: 'claude-native' }
  | { kind: 'bundled'; application: 'codex-desktop' | 'claude-acp' }
  | { kind: 'archive' | 'legacy-npm' | 'existing' };

export interface ExternalAgentUpdate {
  checkedAt: number;
  installedVersion?: string | undefined;
  version?: string | undefined;
  incompatible?: string | undefined;
  independentVersion?: string | undefined;
  rollback?: string | undefined;
  error?: string;
}

export interface ExternalAgentInstallation {
  configurationId: string;
  operationId?: string;
  operation: 'install' | 'check' | 'update' | 'rollback' | 'uninstall';
  status: 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled';
  stage: 'resolving' | 'downloading' | 'installing' | 'checking' | 'waiting' | 'activating' | 'removing';
  version?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  error?: string;
  code?: string;
  terminalCommand?: string;
  userPrefix?: string;
  userPrefixOnPath?: boolean;
  programKey?: string;
}
export interface ExternalAgentInstallations {
  revision: string;
  operations: ExternalAgentInstallation[];
  updates?: Record<string, ExternalAgentUpdate>;
  detections?: Record<string, ExternalAgentDetection>;
  writable?: false;
}
export type ExternalAgentInstallationRequest =
  | { action: 'state' }
  | { action: 'watch'; after: string }
  | { action: 'check-all'; force?: boolean }
  | { action: 'update-all' }
  | { action: 'install'; id: string; version?: string; location?: 'global' | 'user' }
  | { action: 'update'; id: string; location?: 'user'; operationId?: string }
  | { action: 'cancel'; id: string; operationId?: string }
  | { action: 'check' | 'check-independent' | 'rollback' | 'uninstall'; id: string };
/** Installation, configuration intent and negotiated session facts are independent. */
export interface ExternalExecutorInspection {
  configurationId: string;
  name: string;
  harness: ExternalHarness;
  availability: 'auto' | 'enabled' | 'disabled';
  installation: { status: 'installed' | 'missing' | 'failed' | 'unknown'; checkedAt?: number; version?: string; message?: string };
  defaults: ExternalAgentDefaults;
  connection: 'connected' | 'not_connected';
  authentication: 'unknown' | 'required' | 'connected';
  authenticationInstructions?: ExternalAuthentication;
  capabilitySource: 'connection' | 'cache' | 'unknown';
  capabilities?: ExternalAgentCapabilities;
  capabilitiesCheckedAt?: number;
}
export interface ExternalAgentModel {
  id: string;
  name: string;
  thinkingLevels?: string[] | undefined;
  thinkingLabels?: Record<string, string>;
  provider?: string;
  configOptions?: ExternalAgentConfigOption[];
}
export interface ExternalAgentCapabilities {
  historyFork?: boolean;
  resume: boolean;
  images: boolean;
  /** Input routes implemented by the actual local harness adapter. */
  files?: 'paths' | 'resource_links';
  steering: boolean;
  models: ExternalAgentModel[];
  modelsError?: string | undefined;
  /** A real native metadata query can retry model discovery without restarting. */
  modelsRefresh?: boolean;
  current?: { model?: string | undefined; thinking?: string | undefined; mode?: string | undefined };
  configOptions?: ExternalAgentConfigOption[];
  commands?: Array<{ name: string; description: string; inputHint?: string }>;
  protocol?: { name: string; version?: string; agentVersion?: string };
  authentication?: ExternalAuthentication;
  resumeMethods?: Array<'load' | 'resume'>;
  modes?: Array<{ id: string; name: string }>;
  modeKind?: 'work' | 'permission';
}
export interface ExternalConversation {
  terminalHandoff?: string;
  principalId?: string | null;
  id: string;
  configurationId: string;
  profileId?: string;
  harness: ExternalHarness;
  title: string;
  cwd: string;
  workspaceId?: string;
  executionSource?: import("@varin/protocol").LaunchSource;
  nativeWorkspace?: {resource_owner:{kind:'local'};mode:'native_workspace';workspace_id:string;execution_workspace_id:string;
    branch_id:string;revision:null;live_root:null;native_scope?:string};
  sessionId?: string;
  /** Fingerprint of the native session store on the execution Host. */
  nativeNamespace?: string;
  nativeHistoryBefore?: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  pinned: boolean;
  deleted: boolean;
  parent?: { threadId: string; branchId: string; operationId: string };
  activeTurn?: string;
  waitingForUser?: boolean;
  activityKind?: 'completion' | 'error';
  activityCursor?: number;
  readCursor?: number;
  needsReview?: boolean;
  privateWorkspace?: boolean;
}
export type ExternalTurnStatus =
  | 'awaiting_input'
  | 'queued'
  | 'preparing'
  | 'running'
  | 'waiting_user'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';
export interface ExternalInput extends ContentReferenceInput {
  attachmentImageReferences?: Record<string, number>;
  attachments?: AttachmentSelection[];
  config?: Record<string, string>;
  text: string;
  images?: Array<{ data: string; mimeType: string; reference?: number }>;
  model?: string;
  thinking?: string;
  mode?: string;
  /** Explicit profile selection from the conversation composer. */
  permissionProfile?: string;
}
/** Delivery intent is separate from the next turn's model and session options. */
export interface ExternalSendOptions {
  mode?: 'steer' | 'next_turn';
  /** Product turn identity captured when the user chose to supplement that turn. */
  expectedTurnId?: string;
}
export interface ExternalTurnExecution {
  model?: string;
  modelName?: string;
  thinking?: string;
  thinkingName?: string;
}
export interface ExternalTurn {
  control?: 'compact';
  settlementPending?: boolean;
  forkCheckpoint?: string;
  origin?: 'native_history';
  recordedOnly?: boolean;
  inputRevision?: number;
  inputPreview?: string;
  withdrawn?: boolean;
  arrangementOccurrenceId?: string;
  arrangementLaunch?: Pick<ExternalAgentConfiguration, 'command' | 'args'>;
  arrangementHoldReason?: string;
  blockedReason?: string;
  consumedByTurnId?: string;
  steering?: {
    state: 'accepted' | 'dispatching' | 'appended' | 'queued' | 'handled' | 'rejected' | 'unknown';
    targetTurnId: string;
    error?: string;
  };
  id: string;
  conversationId: string;
  key: string;
  status: ExternalTurnStatus;
  nativeId?: string;
  execution?: ExternalTurnExecution;
  error?: string;
  createdAt: number;
  updatedAt: number;
  usage?: {
    input?: number | undefined;
    output?: number | undefined;
    cachedInput?: number | undefined;
    cacheCreated?: number | undefined;
    inputIncludesCache?: boolean | undefined;
    scope?: 'turn' | 'last_request' | 'conversation' | undefined;
  };
}
export type ExternalContentBlock =
  | { kind: 'file_change'; path: string; before: string | null; after: string | null; beforeUnknown?: boolean }
  | { kind: 'file_patch'; path: string; patch: string; previousPath?: string }
  | { kind: 'resource'; uri: string; label: string; mimeType?: string; text?: string; textRange?: { start: number; length: number } }
  | { kind: 'terminal'; terminalId: string }
  | { kind: 'command'; commandId: string; exitCode?: number }
  | { kind: 'plan'; steps: Array<TodoItem & { id: string }>; explanation?: string }
  | { kind: 'activity'; entries: ExternalNativeActivity[] };

export interface ExternalNativeActivity {
  id: string;
  parentId?: string;
  kind: 'agent' | 'task';
  state: 'starting' | 'running' | 'idle' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  label?: string;
  summary?: string;
}

export type ExternalToolCategory = 'read' | 'search' | 'file_change' | 'command' | 'web' | 'agent' | 'other';
export interface ExternalToolObservation {
  name: string;
  input?: unknown;
  output?: unknown;
  status: 'running' | 'completed' | 'failed';
  nativeKind?: string;
  locations?: Array<{ path: string; line?: number }>;
  category?: ExternalToolCategory;
  path?: string | undefined;
  pattern?: string | undefined;
  command?: string | undefined;
  url?: string | undefined;
}

export type ExternalItem = ContentReferenceInput & {
  attachmentImageReferences?: Record<string, number>;
  attachments?: Attachment[];
  senderThreadId?: string;
  id: string;
  turnId: string;
  kind: 'user' | 'assistant' | 'reasoning' | 'tool' | 'notice' | 'plan';
  responseId?: string;
  phase?: 'commentary' | 'final_answer';
  text: string;
  complete?: boolean;
  images?: Array<{ data: string; mimeType: string; reference?: number }>;
  blocks?: ExternalContentBlock[];
  tool?: ExternalToolObservation;
};

export interface ExternalNativeHistorySelection {
  configurationId: string;
  resourceOwner?: import('@varin/protocol').SourceResourceOwner;
}
export interface ExternalNativeSession {
  reference: string;
  title: string;
  cwd: string;
  updatedAt?: number | undefined;
  recordBytes?: number;
  state: 'active' | 'idle' | 'unknown';
  fork?: boolean;
  forkAtTurn?: boolean;
  canResume?: boolean;
  historyAvailable?: boolean;
  conversationId?: string;
  previouslyDeleted?: true;
  project?: { id: string; label: string };
}
export interface ExternalNativeHistoryTurn {
  nativeId: string;
  forkCheckpoint?: string;
  status: 'completed' | 'failed' | 'cancelled' | 'running' | 'recorded';
  createdAt?: number | undefined;
  items: Array<Omit<ExternalItem, 'turnId'>>;
}
export interface ExternalNativeSessionPage {
  sessions: ExternalNativeSession[];
  nextCursor?: string | undefined;
}
export interface ExternalNativeSessionScan {
  sessions: ExternalNativeSession[];
  unavailableCount: number;
}
export type ExternalNativeAdoption = ExternalConversation & { adoptionStatus: 'added' | 'existing' };
export type ExternalNativeJoinInput = { configurationId: string; reference: string; key: string; rejoinDeleted?: true };
export type ExternalNativeJoinReceipt = { key: string } & (
  | Pick<ExternalNativeAdoption, 'id' | 'adoptionStatus'>
  | { error: string }
);
export type ExternalNativeJoinStage = { step: 'launch' | 'write' } | { step: 'read'; fraction?: number };
export type ExternalNativeJoinEvent =
  | { kind: 'ready' }
  | { kind: 'progress'; key: string; stage: ExternalNativeJoinStage }
  | { kind: 'result'; receipt: ExternalNativeJoinReceipt }
  | { kind: 'done' };
export interface ExternalNativeHistoryPage {
  session: ExternalNativeSession;
  turns: ExternalNativeHistoryTurn[];
  nextCursor?: string | undefined;
}
export interface ExternalSessionGoal {
  objective: string;
  status: string;
  tokenBudget?: number;
  tokensUsed?: number;
}
export type ExternalSessionGoalCommand = { action: 'get' } |
  { action: 'set'; key: string; objective: string; tokenBudget?: number | null } | { action: 'clear'; key: string };
export interface ExternalInteractionResponse {
  optionId?: string;
  answers?: Record<string, string[]>;
  text?: string;
  cancelled?: boolean;
  values?: Record<string, string | number | boolean | string[]>;
}
export type ExternalPermissionDecision = 'allow_once' | 'allow_always' | 'deny' | 'select';
export interface ExternalInteractionField {
  id: string;
  label: string;
  description?: string;
  type: 'text' | 'number' | 'boolean' | 'select' | 'multiselect';
  required?: boolean;
  options?: Array<{ value: string; label: string }>;
  defaultValue?: string | number | boolean | string[];
  integer?: boolean;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
}
/** Shared normalized-form validation; invalid answers keep the interaction open. */
export function isExternalInteractionValueValid(field: ExternalInteractionField, value: unknown): boolean {
  if (value === undefined) return !field.required;
  if (field.type === 'boolean') return typeof value === 'boolean';
  if (field.type === 'number') return typeof value === 'number' && Number.isFinite(value) &&
    (!field.integer || Number.isSafeInteger(value)) &&
    (field.minimum === undefined || value >= field.minimum) &&
    (field.maximum === undefined || value <= field.maximum);
  if (field.type === 'multiselect') return Array.isArray(value) && new Set(value).size === value.length &&
    value.every((entry) => typeof entry === 'string' && field.options?.some((option) => option.value === entry)) &&
    (field.minItems === undefined || value.length >= field.minItems) &&
    (field.maxItems === undefined || value.length <= field.maxItems);
  return typeof value === 'string' &&
    (field.minLength === undefined || [...value].length >= field.minLength) &&
    (field.maxLength === undefined || [...value].length <= field.maxLength) &&
    (field.type !== 'select' || Boolean(field.options?.some((option) => option.value === value)));
}
export interface ExternalInteraction {
  id: string;
  turnId: string;
  kind: 'permission' | 'question';
  fields?: ExternalInteractionField[];
  title: string;
  detail?: string;
  preview?: Pick<ExternalItem, 'tool' | 'blocks'>;
  options: Array<{ id: string; label: string; decision?: ExternalPermissionDecision }>;
  questions?: Array<{
    id: string;
    question: string;
    options?: Array<{ label: string; description?: string }>;
    multiple?: boolean;
  }>;
}
/** Protocol-reported context occupancy, independent from billable token usage. */
export interface ExternalContextUsage {
  used: number;
  size?: number;
}
export interface ExternalConnectionState {
  status: 'connecting' | 'connected' | 'sleeping' | 'disconnected' | 'failed';
  reason?: 'agent_exit' | 'agent_connection_lost' | 'device_lost' | 'resume_rejected' | 'authentication_required' | 'program_missing' | 'configuration_changed' | 'connection_error';
  error?: string;
  exitCode?: number | null;
  stderr?: string;
  authentication?: ExternalAuthentication;
  waitingForUpdate?: ExternalProgramUpdateWait;
}
export interface ExternalProgramUpdateWait {
  configurationId: string;
  operationId: string;
  programName: string;
  version?: string;
  canCancel: boolean;
}
export interface ExternalConnectionInfo {
  state: ExternalConnectionState;
  name: string;
  cwd: string;
  sessionId?: string;
  canResume?: boolean;
  capabilities?: ExternalAgentCapabilities;
  contextUsage?: ExternalContextUsage;
  program?: { version?: string; installedVersion?: string; rollback?: string; configurationId: string; resourceOwner?: import('@varin/protocol').SourceResourceOwner };
}
export interface ExternalConversationSnapshot {
  observationEpoch: string;
  observationRevision: number;
  conversation: ExternalConversation;
  turns: ExternalTurn[];
  items: ExternalItem[];
  previous?: number;
  connected: boolean;
  capabilities?: ExternalAgentCapabilities | undefined;
  capabilitiesSource?: 'live' | 'cached';
  connection?: ExternalConnectionState;
  contextUsage?: ExternalContextUsage;
  /** The current connection has no measurement, so this is from a previous turn. */
  contextUsageSource?: 'recorded';
  nativeActivity?: readonly ExternalNativeActivity[] | undefined;
  interactions: ExternalInteraction[];
}
export type ExternalObservationChange =
  | { kind: 'refresh' }
  | { kind: 'connection'; info: ExternalConnectionInfo }
  | { kind: 'item'; item: ExternalItem }
  | { kind: 'text_delta'; id: string; turnId: string; text: string; complete?: boolean | undefined }
  | { kind: 'tool_delta'; id: string; turnId: string; field: 'input' | 'output'; text: string }
  | { kind: 'native_activity'; activity: readonly ExternalNativeActivity[] }
  | { kind: 'unavailable'; message: string };
export type ExternalObservation = { epoch: string; revision: number } & ExternalObservationChange;
export interface ExternalDelegation {
  /** Original execution configuration, independent of the task name or role avatar. */
  configurationId?: string;
  profileId?: string;
  messageKind?: 'inform' | 'request';
  operationId: string;
  conversationId: string;
  parentThreadId: string;
  parentBranchId: string;
  name: string;
  avatar?: string;
  harness: ExternalHarness;
  state: string;
  turnId?: string;
  reportReady: boolean;
  acceptedAtMs: number;
  finishedAtMs?: number;
}
export interface ExternalScheduleInput {
  key: string;
  botId: string;
  threadId: string;
  branchId: string;
  atMs: number;
  instruction: string;
}
export interface ExternalAgentsAPI {
  settings(signal?: AbortSignal, resourceOwner?: import('@varin/protocol').SourceResourceOwner, discover?: boolean): Promise<ExternalAgentSettings>;
  configure(
    value: ExternalAgentSettingsInput,
    expectedRevision: number,
    key: string,
    resourceOwner?: import('@varin/protocol').SourceResourceOwner,
  ): Promise<ExternalAgentSettings>;
  installations(input: ExternalAgentInstallationRequest, signal?: AbortSignal, resourceOwner?: import('@varin/protocol').SourceResourceOwner): Promise<ExternalAgentInstallations>;
  installationLog(id: string, signal?: AbortSignal, resourceOwner?: import('@varin/protocol').SourceResourceOwner): Promise<string>;
  observeInstallations(listener: (state: ExternalAgentInstallations) => void | Promise<void>, signal: AbortSignal,
    resourceOwner?: import('@varin/protocol').SourceResourceOwner, unavailable?: (error: unknown) => void): Promise<void>;
  detect(id: string, signal?: AbortSignal, resourceOwner?: import('@varin/protocol').SourceResourceOwner): Promise<ExternalAgentDetection>;
  inspectExecutor(id: string, signal?: AbortSignal, resourceOwner?: import('@varin/protocol').SourceResourceOwner): Promise<ExternalExecutorInspection>;
  scanNativeSessions(input: ExternalNativeHistorySelection, signal?: AbortSignal): Promise<ExternalNativeSessionScan>;
  joinNativeSessions(input: { batchId: string; sessions: ExternalNativeJoinInput[]; resourceOwner?: ExternalNativeHistorySelection['resourceOwner'] },
    listener: (event: ExternalNativeJoinEvent) => void, signal?: AbortSignal): Promise<void>;
  stopJoiningNativeSessions(batchId: string, signal?: AbortSignal): Promise<void>;
  copyNativeSession(input: ExternalNativeHistorySelection & { reference: string; key: string }, signal?: AbortSignal): Promise<{ id: string }>;
  create(input: {
    key: string;
    configurationId: string;
    source?: {resourceOwner: import('@varin/protocol').SourceResourceOwner;path:string;expectedWorkspaceId?:string};
    cwd?: string;
    title?: string;
    organization?: import('./conversation-organization.js').ConversationOrganizationPlacement;
  }): Promise<ExternalConversation>;
  read(id: string, before?: number, signal?: AbortSignal): Promise<ExternalConversationSnapshot>;
  connect(id: string, signal?: AbortSignal): Promise<ExternalAgentCapabilities>;
  connectBound(identity: import('./threads.js').ThreadIdentity, wake: boolean, signal?: AbortSignal, methodId?: string): Promise<ExternalConnectionInfo>;
  authenticate(id: string, methodId: string): Promise<ExternalAgentCapabilities>;
  disconnect(id: string): Promise<void>;
  discardDraft(id: string): Promise<void>;
  observe(id: string, listener: (event: ExternalObservation) => void, signal: AbortSignal, branchId?: string): Promise<void>;
}

export class ExternalAgentError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly details?: { authentication?: ExternalAuthentication; [key: string]: unknown },
    readonly admission?: 'not_started',
  ) {
    super(message);
  }
}

export function createExternalAgentsHttpAPI(generation = getRuntimeEndpointGeneration()): ExternalAgentsAPI {
  const current = () => {
    if (generation !== getRuntimeEndpointGeneration())
      throw new ExternalAgentError('host_changed', 'Application Host changed', 409);
  };
  const post = (action: string, body: unknown, signal?: AbortSignal, accept?: string) => {
    current();
    return runtimeFetch(`/api/external-agents/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(accept ? { Accept: accept } : {}) },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  };
  const readResponse = async <T>(response: Response): Promise<T> => {
    const result = await response.json();
    if (!response.ok)
      throw new ExternalAgentError(
        result.code ?? 'external_agent_failed',
        result.error ?? 'External Agent request failed',
        response.status,
        result.details,
        result.admission === 'not_started' ? 'not_started' : undefined,
      );
    current();
    return result as T;
  };
  const request = async <T>(action: string, body: unknown, signal?: AbortSignal): Promise<T> =>
    readResponse(await post(action, body, signal));
  return {
    settings: (signal, resourceOwner, discover) => request('settings', {
      ...(resourceOwner ? { resourceOwner } : {}), ...(discover ? { discover } : {}),
    }, signal),
    configure: (value, expectedRevision, key, resourceOwner) => request('configure', { value, expectedRevision, key, ...(resourceOwner ? {resourceOwner} : {}) }),
    installations: (input, signal, resourceOwner) => request('installations', { input, ...(resourceOwner ? {resourceOwner} : {}) }, signal),
    installationLog: (id, signal, resourceOwner) => request('installation-log', { id, ...(resourceOwner ? {resourceOwner} : {}) }, signal),
    async observeInstallations(listener, signal, resourceOwner, unavailable) {
      let revision: string | undefined;
      while (!signal.aborted) {
        try {
          const snapshot = await request<ExternalAgentInstallations>('installations', {
            input: revision === undefined ? { action: 'state' } : { action: 'watch', after: revision },
            ...(resourceOwner ? { resourceOwner } : {}),
          }, signal);
          if (signal.aborted) return;
          await listener(snapshot);
          revision = snapshot.revision;
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof ExternalAgentError && error.status < 500) throw error;
          unavailable?.(error);
          revision = undefined;
          await waitForExternalReconnect(signal);
        }
      }
    },
    detect: (id, signal, resourceOwner) => request('detect', { id, ...(resourceOwner ? { resourceOwner } : {}) }, signal),
    inspectExecutor: (id, signal, resourceOwner) => request('inspect-executor', { id, ...(resourceOwner ? { resourceOwner } : {}) }, signal),
    scanNativeSessions: (input, signal) => request('scan-native-sessions', input, signal),
    async joinNativeSessions(input, listener, signal) {
      const response = await post('join-sessions', input, signal, 'application/x-ndjson');
      if (!response.ok) await readResponse(response);
      if (!response.body || response.headers.get('content-type')?.split(';')[0] !== 'application/x-ndjson')
        throw new Error('External session import results are unavailable');
      for await (const event of readJsonLines<ExternalNativeJoinEvent>(response.body, signal)) {
        current();
        listener(event);
        if (event.kind === 'done') return;
      }
      throw new Error('The external session import response ended before all results. Refresh the scan before retrying.');
    },
    stopJoiningNativeSessions: (batchId, signal) => request('stop-joining-sessions', { batchId }, signal),
    copyNativeSession: (input, signal) => request('copy-session', input, signal),
    create: (input) => request('create', input),
    read: (id, before, signal) => request('read', { id, before }, signal),
    connect: (id, signal) => request('connect', { id }, signal),
    connectBound: (identity, wake, signal, methodId) => request('connect-bound',
      { id: identity.threadId, branchId: identity.branchId, wake, ...(methodId ? { methodId } : {}) }, signal),
    authenticate: (id, methodId) => request('authenticate', { id, methodId }),
    disconnect: (id) => request('disconnect', { id }),
    discardDraft: (id) => request('discard-draft', { id }),
    async observe(id, listener, signal, branchId) {
      const controller = new AbortController(),
        abort = () => controller.abort();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      const remove = subscribeRuntimeEndpointWillChange(abort);
      try {
        while (!controller.signal.aborted) {
          let response: Response | undefined;
          try {
            response = await runtimeFetch('/api/external-agents/observe', {
              query: { id, ...(branchId ? { branchId } : {}) },
              signal: controller.signal,
              headers: { Accept: 'text/event-stream' },
            });
            if (!response.ok || !response.body) throw new Error('External Agent observation is unavailable');
            await parseSseStream(response.body, ({ data }) => {
              if (data) listener(JSON.parse(data) as ExternalObservation);
            }, { signal: controller.signal });
            if (!controller.signal.aborted) throw new Error('External Agent observation disconnected');
          } catch (error) {
            if (!controller.signal.aborted)
              listener({
                epoch: '',
                revision: 0,
                kind: 'unavailable',
                message: error instanceof Error ? error.message : String(error),
              });
          } finally {
            await response?.body?.cancel().catch(() => {});
          }
          if (!controller.signal.aborted) await waitForExternalReconnect(controller.signal);
        }
      } finally {
        controller.abort();
        remove();
        signal.removeEventListener('abort', abort);
      }
    },
  };
}
