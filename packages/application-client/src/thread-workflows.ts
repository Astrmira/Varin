import type { AgentMemoryScope } from '@varin/protocol';
import type { ThreadIdentity } from './threads.js';

/** A user-selected immutable history cut. Ranges are inclusive. */
export interface ConversationExportOptions {
  headId: string | null;
  firstItemId?: string;
  lastItemId?: string;
  format: 'markdown' | 'json';
  includeTools: boolean;
  includeAttachments: boolean;
}
export type ThreadExportSelection = ThreadIdentity & ConversationExportOptions;
export type ExternalExportSelection = ConversationExportOptions & { id: string };
export type ConversationWorkflowSource = ThreadIdentity | { runtime: 'external'; id: string };
export type ThreadMemoryDestination = { kind: 'bot' | 'session'; id: string } | { kind: 'user' } | AgentMemoryScope;
export interface ThreadRememberScope { destination: ThreadMemoryDestination; revision: string | number; label?: string }
export type ThreadRememberInput = ConversationWorkflowSource & {
  key: string;
  destination: ThreadMemoryDestination;
  revision: string | number;
  content: string;
  trigger?: string;
};
export interface ThreadRememberReceipt {
  id: number;
  destination: ThreadMemoryDestination;
  content: string;
  created: boolean;
}
export interface ThreadWorkflowsAPI {
  /** Streams the original owner's export into caller-provided local storage, never a JSON aggregate. */
  export(selection: ThreadExportSelection, destination: WritableStream<Uint8Array>, signal?: AbortSignal): Promise<void>;
  memoryScopes(identity: ConversationWorkflowSource, signal?: AbortSignal): Promise<ThreadRememberScope[]>;
  remember(input: ThreadRememberInput): Promise<ThreadRememberReceipt>;
}
