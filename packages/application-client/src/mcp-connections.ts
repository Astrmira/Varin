/** Application Host MCP configuration and sign-in, independent of conversation runtimes. */
import { runtimeFetch } from './transport/runtime-fetch.js';
import { getRuntimeEndpointGeneration } from './transport/runtime-switch.js';
export interface AuthorizationState { id: string; status: 'pending' | 'completed' | 'cancelled' | 'failed'; authorizationUrl?: string; deviceCode?: string; message?: string }
export interface McpConfigurationSource { path: string; scope: 'global' | 'project' }
export interface McpConfigurationServer {
  name: string; source: string; override?: string; enabled: boolean; exposure: string;
  officialPreset?: string;
  canReplaceKey?: boolean;
  /** Settings catalog only; cached declarations do not imply a live connection. */
  tools?: { name: string; description: string; inputSchema: Record<string, unknown> }[];
  toolsSource?: 'connection' | 'cache';
  status: string; cachedToolCount: number; connectedToolCount: number; error?: string;
  /** This view owns a holder; releasing it may leave other consumers connected. */
  holdsConnection: boolean;
  /** The configured action is available; this does not guarantee network connectivity. */
  canConnect: boolean;
  /** An eligible OAuth action, not proof that the server supports OAuth. */
  canSignIn: boolean;
  signInRequired: boolean;
  /** The original MCP credential store contains a grant that can be removed. */
  canSignOut: boolean;
}
export interface McpOfficialPreset {
  id: string;
  catalog: string;
  url: string;
  name: string;
  description: { en: string; zh: string };
  docs: string;
  group?: string;
  groupName?: string;
  plugin?: string;
  auth: 'key' | 'oauth' | 'client-oauth';
  optionalWrite?: boolean;
  existing: string[];
}
export interface McpOfficialSetup {
  preset: string;
  catalog: string;
  url: string;
  name?: string;
  key?: string;
  clientId?: string;
  clientSecret?: string;
  write?: boolean;
}
export interface McpConfigurationSnapshot {
  view: string; sources: McpConfigurationSource[]; servers: McpConfigurationServer[]; issues: string[];
}
export interface McpConfigurationDocument { path: string; content: string; revision: string; exists: boolean }
export function createMcpConnectionsHttpAPI(generation = getRuntimeEndpointGeneration()) {
  const post = async <T>(action: string, value: unknown, signal?: AbortSignal): Promise<T> => {
    const check = () => { signal?.throwIfAborted(); if (generation !== getRuntimeEndpointGeneration()) throw new Error('Application Host changed. Reload settings.'); };
    check();
    const response = await runtimeFetch(`/api/mcp/${action}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value), ...(signal ? { signal } : {}) });
    const result = await response.json(); check();
    if (!response.ok) throw new Error(result.message ?? 'MCP configuration request failed');
    return result as T;
  };
  return {
    open: (cwd?: string, signal?: AbortSignal) => post<McpConfigurationSnapshot>('open', { cwd }, signal),
    read: (view: string, signal?: AbortSignal) => post<McpConfigurationSnapshot>('read', { view }, signal),
    readDocument: (view: string, path: string, signal?: AbortSignal) => post<McpConfigurationDocument>('document/read', { view, path }, signal),
    saveDocument: (view: string, path: string, content: string, expectedRevision: string, signal?: AbortSignal) => post<McpConfigurationDocument>('document/save', { view, path, content, expectedRevision }, signal),
    installOfficial: (cwd: string | undefined, setup: McpOfficialSetup, signal?: AbortSignal) =>
      post<{ name: string }>('official/install', { cwd, ...setup }, signal),
    replaceKey: (view: string, name: string, key: string, signal?: AbortSignal) =>
      post<McpConfigurationSnapshot>('official/key', { view, name, key }, signal),
    removeOfficial: (view: string, name: string, signal?: AbortSignal) =>
      post<McpConfigurationSnapshot>('official/remove', { view, name }, signal),
    command: (view: string, name: string, command: 'connect' | 'reconnect' | 'disconnect' | 'sign-out', signal?: AbortSignal) => post<McpConfigurationSnapshot>('command', { view, name, command }, signal),
    signIn: (view: string, name: string, signal?: AbortSignal) => post<AuthorizationState>('authorization/start', { view, name }, signal),
    authorization: (view: string, id: string, signal?: AbortSignal) => post<AuthorizationState>('authorization/read', { view, id }, signal),
    reply: (view: string, id: string, redirect: string) => post<void>('authorization/reply', { view, id, redirect }),
    cancelAuthorization: (view: string, id: string) => post<void>('authorization/cancel', { view, id }),
    close: (view: string) => post<void>('close', { view }),
  };
}
