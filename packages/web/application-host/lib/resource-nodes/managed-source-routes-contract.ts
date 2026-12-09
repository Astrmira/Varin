import type { ManagedSourceService } from './managed-remote-types.js';

export const MANAGED_EXECUTION_PATH = '/api/harness/managed-execution/v1';

type Body = Record<string, unknown>;
const object = (input: unknown): Body => input && typeof input === 'object' && !Array.isArray(input) ? input as Body : {};
const mcpAction = (kind: unknown, operation: unknown, actions: readonly string[]) =>
  kind === 'mcp' && actions.includes(String(object(operation).kind));

export const isManagedMcpObservation = (input: unknown): boolean => {
  const operation = object(input);
  return mcpAction(operation.kind, operation.action, ['changed', 'resource_watch', 'interaction_watch']);
};

const permitsCleanup = (body: Body): boolean => {
  const operation = object(body.operation);
  return mcpAction(operation.kind, operation.action, [
    'release', 'derivation_inspect', 'derivation_release', 'child_inspect', 'child_release',
    'task_inspect', 'task_cancel', 'task_release', 'resource_inspect', 'resource_release',
    'interaction_inspect', 'interaction_ack', 'interaction_release', 'interaction_close',
  ]);
};

export interface ManagedSourceRoute {
  access: 'source' | 'receipt';
  settle: boolean | ((body: Body) => boolean);
  response?: 'any';
  supportsBinaryWrite?: boolean;
  allowDuringDrain?: (body: Body) => boolean;
}

const observe = { access: 'source', settle: false } satisfies ManagedSourceRoute;
const effect = { access: 'source', settle: true } satisfies ManagedSourceRoute;
const receipt = { access: 'receipt', settle: false } satisfies ManagedSourceRoute;
const cleanup = { access: 'receipt', settle: true } satisfies ManagedSourceRoute;

/** The JSON source API offers the same method names to both owners. The target
 * alone authenticates the caller and decides whether a disconnect cancels work. */
export const managedSourceRoutes = {
  terminal: effect,
  projectManagement: { ...effect, response: 'any' },
  externalProjectSource: effect,
  externalCapture: effect,
  externalDetect: observe,
  externalInspect: observe,
  externalSettings: observe,
  externalNativeSessions: { ...observe, settle: (body: Body) => object(body.query).action === 'fork' },
  externalTerminal: { ...observe, settle: (body: Body) => body.action === 'open' },
  externalFile: { ...observe, settle: (body: Body) => object(body.input).action === 'write' },
  externalConfigure: observe,
  externalInstallations: observe,
  externalInstallationLog: { ...observe, response: 'any' },
  externalPrepare: observe,
  externalBinding: observe,
  externalSpawn: effect,
  externalControl: cleanup,
  externalRemovePrivateSource: effect,
  workspace: { ...observe, settle: (body: Body) => !['open', 'locations', 'list', 'bytes', 'readlink', 'filename-search', 'content-search'].includes(String(object(body.command).kind)) },
  attachmentBegin: observe,
  attachmentPath: observe,
  recovery: effect,
  scriptBinding: observe,
  scriptSpawn: effect,
  scriptControl: cleanup,
  processAccess: observe,
  processControl: cleanup,
  processWrite: effect,
  processResize: effect,
  capabilities: observe,
  handoff: { ...receipt, response: 'any' },
  integrationReceipt: { ...receipt, response: 'any' },
  fileReceipt: { ...receipt, response: 'any' },
  codeExchange: observe,
  resolve: observe,
  skills: observe,
  files: observe,
  prepare: observe,
  bind: observe,
  authorize: { ...observe, response: 'any' },
  execute: effect,
  service: { ...effect, response: 'any', supportsBinaryWrite: true, allowDuringDrain: permitsCleanup,
    settle: (body: Body) => !isManagedMcpObservation(body.operation) },
  cancelService: cleanup,
  observe: receipt,
  releaseReceipt: cleanup,
  cancel: cleanup,
  release: { ...cleanup, response: 'any' },
  inspectScope: { ...receipt, response: 'any' },
  releaseScope: cleanup,
  inspectReadScope: receipt,
  closeReadScope: receipt,
  fileObservation: receipt,
} satisfies Partial<Record<keyof ManagedSourceService, ManagedSourceRoute>>;

export type ManagedSourceRouteMethod = keyof typeof managedSourceRoutes;
export const managedSourcePath = (method: ManagedSourceRouteMethod): string => `/sources/${method}`;

/** Stream calls keep their own backpressure and completion handlers. */
export const managedSourceStreamRoutes = {
  attachmentContent: { method: 'POST', path: '/sources/attachmentContent' },
  terminalStream: { method: 'POST', path: '/sources/terminalStream' },
  workspaceAsset: { method: 'POST', path: '/sources/workspaceAsset' },
  workspaceUpload: { method: 'POST', path: '/sources/workspaceUpload' },
  processSubscribe: { method: 'POST', path: '/sources/processSubscribe', accept: 'application/x-ndjson' },
  externalNativeHistoryBatch: { method: 'POST', path: '/sources/externalNativeHistoryBatch', accept: 'application/x-ndjson' },
  externalNativeHistoryAdvance: { method: 'POST', path: '/sources/externalNativeHistoryAdvance' },
  attachmentPut: { method: 'PUT', path: '/sources/attachments/objects/:objectHash' },
} as const;

export type ManagedSourceStreamMethod = keyof typeof managedSourceStreamRoutes;

const job = '/jobs/:coordinatorHostId/:backendJobId';
const shell = '/shell/:coordinatorHostId/:processId';

export const managedExecutionRoutes = {
  submitJob: { method: 'POST', path: '/jobs/submit' },
  inspectJob: { method: 'GET', path: job },
  readJob: { method: 'GET', path: `${job}/output` },
  killJob: { method: 'POST', path: `${job}/kill` },
  releaseJob: { method: 'POST', path: `${job}/release` },
  collectOutput: { method: 'POST', path: `${job}/outputs` },
  readOutput: { method: 'GET', path: '/outputs/:outputId' },
  shellExec: { method: 'POST', path: '/shell/exec' },
  shellRead: { method: 'GET', path: shell },
  shellWrite: { method: 'POST', path: `${shell}/write` },
  shellKill: { method: 'POST', path: `${shell}/kill` },
  setShellScopeSleeping: { method: 'POST', path: '/shell/scope-state' },
} as const;

export type ManagedExecutionRoute = keyof typeof managedExecutionRoutes;
type RouteParams<Path> = Path extends `${string}:${infer Name}/${infer Rest}`
  ? Name | RouteParams<Rest>
  : Path extends `${string}:${infer Name}` ? Name : never;
export type ManagedExecutionParams<Route extends ManagedExecutionRoute> = Record<RouteParams<typeof managedExecutionRoutes[Route]['path']>, string>;

export const managedExecutionEndpoint = <Route extends ManagedExecutionRoute>(route: Route, params: ManagedExecutionParams<Route>) => {
  const { method, path } = managedExecutionRoutes[route];
  return {
    method,
    path: path.replace(/:([A-Za-z]+)/g, (_segment, key: keyof ManagedExecutionParams<Route>) => encodeURIComponent(params[key])),
  };
};
