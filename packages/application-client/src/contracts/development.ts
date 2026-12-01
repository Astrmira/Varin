import type { Subscription } from './surface.js';

export type VarinTaskConfigurationType = 'node' | 'process' | 'npm';

export type VarinTaskConfiguration = {
  id: string;
  label: string;
  type: VarinTaskConfigurationType;
  script?: string;
  command?: string;
  args?: string[];
};

export type VarinTaskListResult =
  | { status: 'ready'; workspaceId: string; configurations: VarinTaskConfiguration[] }
  | { status: 'failure'; workspaceId: string; message: string; configurations: [] };

export type VarinTaskRunStatus =
  | { status: 'running' | 'stopped' | 'failed'; workspaceId: string; runId?: string; taskId?: string; generation?: number; message?: string; exitCode?: number };

export type VarinTaskEvent =
  | { kind: 'status'; snapshot: VarinTaskRunStatus }
  | { kind: 'output'; runId: string; channel: string; text: string };

export interface WorkspaceTasksAPI {
  list(workspaceId: string): Promise<VarinTaskListResult>;
  run(request: { workspaceId: string; taskId: string }): Promise<VarinTaskRunStatus>;
  cancel(request: { workspaceId: string; runId: string }): Promise<VarinTaskRunStatus>;
  subscribe(
    workspaceId: string,
    listener: (event: VarinTaskEvent) => void,
    options?: { signal?: AbortSignal },
  ): Subscription;
  disposeWorkspace(workspaceId: string): Promise<void>;
}

export type VarinDebugSessionStatus =
  | { status: 'absent'; workspaceId: string; message?: string }
  | {
      status: 'starting' | 'running' | 'paused' | 'stopped' | 'failed';
      workspaceId: string;
      sessionId?: string;
      generation?: number;
      adapterId?: string;
      message?: string;
      reason?: string;
    };

export type VarinBreakpoint = {
  resourceId: string;
  line: number;
};

export type VarinDebugBreakpointMutationRequest = {
  workspaceId: string;
  resourceId: string;
  lines: number[];
} & (
  | { expectedSessionId: string; expectedGeneration: number }
  | { expectedSessionId: null; expectedGeneration: null }
);

export type VarinDebugBreakpointsResult = {
  status: 'ready' | 'stale';
  workspaceId: string;
  sessionId?: string;
  generation?: number;
  breakpoints: VarinBreakpoint[];
};

export type VarinDebugBreakpointListResult = VarinDebugBreakpointsResult & {
  status: 'ready';
};

export type VarinDebugThread = {
  id: number;
  name: string;
};

export type VarinDebugStackFrame = {
  id: number;
  name: string;
  line: number;
  column: number;
  resourceId?: string;
};

export type VarinDebugScope = {
  name: string;
  variablesReference: number;
};

export type VarinDebugVariable = {
  name: string;
  value: string;
  variablesReference: number;
  type?: string;
};

export type VarinDebugFeatureResult<T> =
  | { status: 'ready'; workspaceId: string; sessionId?: string; generation?: number; value: T }
  | { status: 'absent'; workspaceId?: string }
  | { status: 'failed'; workspaceId?: string; sessionId?: string; generation?: number; message: string };

export type VarinDebugEvent =
  | { kind: 'status'; snapshot: VarinDebugSessionStatus }
  | { kind: 'breakpoints'; snapshot: VarinDebugBreakpointListResult }
  | { kind: 'output'; sessionId: string; channel: string; text: string };

export interface WorkspaceDebugAPI {
  getStatus(workspaceId: string): Promise<VarinDebugSessionStatus>;
  listBreakpoints(workspaceId: string): Promise<VarinDebugBreakpointListResult>;
  setBreakpoints(request: VarinDebugBreakpointMutationRequest): Promise<VarinDebugBreakpointsResult>;
  start(request: { workspaceId: string; program?: string; languageId?: string; adapterId?: string }): Promise<VarinDebugSessionStatus>;
  stop(request: { workspaceId: string }): Promise<VarinDebugSessionStatus>;
  continue(request: { workspaceId: string }): Promise<VarinDebugSessionStatus>;
  pause(request: { workspaceId: string }): Promise<VarinDebugSessionStatus>;
  stepOver(request: { workspaceId: string }): Promise<VarinDebugSessionStatus>;
  stepIn(request: { workspaceId: string }): Promise<VarinDebugSessionStatus>;
  stepOut(request: { workspaceId: string }): Promise<VarinDebugSessionStatus>;
  getThreads(request: { workspaceId: string }): Promise<VarinDebugFeatureResult<VarinDebugThread[]>>;
  getStack(request: { workspaceId: string; threadId: number }): Promise<VarinDebugFeatureResult<VarinDebugStackFrame[]>>;
  getScopes(request: { workspaceId: string; frameId: number }): Promise<VarinDebugFeatureResult<VarinDebugScope[]>>;
  getVariables(request: { workspaceId: string; variablesReference: number }): Promise<VarinDebugFeatureResult<VarinDebugVariable[]>>;
  evaluate(request: { workspaceId: string; expression: string; frameId?: number }): Promise<VarinDebugFeatureResult<string>>;
  listWatch(workspaceId: string): Promise<{ status: 'ready'; workspaceId: string; expressions: string[] }>;
  addWatch(request: { workspaceId: string; expression: string }): Promise<{ status: 'ready' | 'failed'; workspaceId: string; expressions?: string[]; message?: string }>;
  removeWatch(request: { workspaceId: string; expression: string }): Promise<{ status: 'ready'; workspaceId: string; expressions: string[] }>;
  subscribe(
    workspaceId: string,
    listener: (event: VarinDebugEvent) => void,
    options?: { signal?: AbortSignal },
  ): Subscription;
  disposeWorkspace(workspaceId: string): Promise<void>;
}

export type VarinTestItem = {
  id: string;
  label: string;
  resourceId?: string;
  line?: number;
  status?: 'running' | 'passed' | 'failed';
  message?: string;
  stack?: string;
};

export type VarinTestDiscoverResult =
  | { status: 'ready' | 'empty' | 'absent' | 'cancelled'; workspaceId: string; tests: VarinTestItem[] }
  | { status: 'failure'; workspaceId: string; message: string; tests: [] };

export type VarinTestRunStatus =
  | { status: 'absent' | 'idle' | 'empty' | 'running' | 'stopped' | 'failed'; workspaceId: string; runId?: string; generation?: number; providerId?: string; message?: string };

export type VarinTestEvent =
  | { kind: 'status'; snapshot: VarinTestRunStatus }
  | { kind: 'test'; runId: string; generation: number; test: VarinTestItem }
  | { kind: 'output'; channel: string; runId: string; generation: number; text: string }
  | { kind: 'finished'; runId: string; generation: number; results?: VarinTestItem[] };

export interface WorkspaceTestAPI {
  discover(request: { workspaceId: string; providerId?: string }): Promise<VarinTestDiscoverResult>;
  run(request: { workspaceId: string; testIds?: string[]; providerId?: string }): Promise<VarinTestRunStatus>;
  cancel(request: { workspaceId: string }): Promise<VarinTestRunStatus>;
  getStatus(workspaceId: string): Promise<VarinTestRunStatus>;
  subscribe(
    workspaceId: string,
    listener: (event: VarinTestEvent) => void,
    options?: { signal?: AbortSignal },
  ): Subscription;
  disposeWorkspace(workspaceId: string): Promise<void>;
}
