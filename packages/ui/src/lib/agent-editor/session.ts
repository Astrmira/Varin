import { getHostSessionResource } from '@varin/application-client';
import type { DocumentIdentity } from '@/lib/documents/types';
import type { AgentFileChangeHint, EditorSessionLink } from './types';

const agentEditorSession = Symbol('Agent editor coordination');
const emptyHints: AgentFileChangeHint[] = [];
const linkKey = ({ workspaceId, resourceId }: DocumentIdentity) => `${workspaceId}\0${resourceId}`;

function createAgentEditorSession(signal: AbortSignal) {
  type WorkspaceHints = {
    entries: Map<string, AgentFileChangeHint>;
    listeners: Set<() => void>;
    snapshot?: AgentFileChangeHint[];
  };
  const hints = new Map<string, WorkspaceHints>();
  const links = new Map<string, EditorSessionLink>();
  const workspace = (id: string) => {
    let state = hints.get(id);
    if (!state) hints.set(id, state = { entries: new Map(), listeners: new Set() });
    return state;
  };
  const resetHints = () => {
    for (const state of hints.values()) {
      if (!state.entries.size) continue;
      state.entries.clear();
      delete state.snapshot;
      for (const listener of state.listeners) listener();
    }
  };
  signal.addEventListener('abort', () => {
    resetHints();
    hints.clear();
    links.clear();
  }, { once: true });

  return {
    signal,
    getHints(id: string): AgentFileChangeHint[] {
      const state = hints.get(id);
      if (!state?.entries.size) return emptyHints;
      return state.snapshot ??= [...state.entries.values()]
        .sort((left, right) => right.at - left.at || left.resourceId.localeCompare(right.resourceId));
    },
    subscribeHints(id: string, listener: () => void): () => void {
      if (signal.aborted) return () => {};
      const state = workspace(id);
      state.listeners.add(listener);
      return () => {
        state.listeners.delete(listener);
        if (hints.get(id) === state && !state.listeners.size && !state.entries.size) hints.delete(id);
      };
    },
    peekHint(identity: DocumentIdentity): AgentFileChangeHint | undefined {
      return hints.get(identity.workspaceId)?.entries.get(identity.resourceId);
    },
    recordHint(hint: AgentFileChangeHint): AgentFileChangeHint | undefined {
      if (signal.aborted) return undefined;
      const state = workspace(hint.workspaceId);
      const existing = state.entries.get(hint.resourceId);
      if (existing?.runtimeKey === hint.runtimeKey && existing.threadKey === hint.threadKey && existing.toolCallId === hint.toolCallId) return existing;
      if (hint.fromResourceId) state.entries.delete(hint.fromResourceId);
      state.entries.set(hint.resourceId, hint);
      delete state.snapshot;
      for (const listener of state.listeners) listener();
      return hint;
    },
    resetHints,
    rememberLink(link: EditorSessionLink): void {
      if (!signal.aborted) links.set(linkKey(link.identity), link);
    },
    peekLink(identity: DocumentIdentity): EditorSessionLink | undefined {
      return links.get(linkKey(identity));
    },
  };
}

export const getAgentEditorSession = () => getHostSessionResource(agentEditorSession, createAgentEditorSession);
