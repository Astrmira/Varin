/**
 * recall tool — search workspace + user memory of past sessions and decisions.
 *
 * Current contract: lib/knowledge/DOCUMENTATION.md.
 *
 * recall(query, k=5): text `${n} memories for "${query}"\n` + each
 * `- [${scope}] ${title or first line} (${via}, #${id})`
 *
 * Workspace store + user store merged by score. User store only allows
 * knowledge nodes. Promotion = a new suggestion with scope: 'user'.
 */

import type { KnowledgeStore, RecallResult } from "../knowledge/store.js";
import { scopeOfScopeId } from "../knowledge/owner-scope.js";
import {
  recallSources,
  type KnowledgeRecallDetails,
  type KnowledgeVectorRuntime,
  type MemoryRecallAssociation,
  type MemoryRecallSource,
} from "../knowledge/vectors/index.js";

// ── Types ──────────────────────────────────────────────────────────

export interface RecallToolResult {
  text: string;
  results: RecallResult[];
  details: KnowledgeRecallDetails;
}

export interface RecallToolDeps {
  /** The session's owning-scope store — workspace, bot, or session (BC3). */
  workspaceStore: KnowledgeStore;
  userStore: KnowledgeStore | null;
  /** The session's own session-scope store, when one exists. */
  sessionStore?: KnowledgeStore | null;
  workspaceId?: string;
  sessionId?: string;
  /** Durable work keys whose produced memories are delivered first. */
  associated?: MemoryRecallAssociation;
  vectors?: KnowledgeVectorRuntime;
}

// ── Tool execution ─────────────────────────────────────────────────

export async function executeRecall(
  query: string,
  k: number,
  deps: RecallToolDeps,
  signal?: AbortSignal,
): Promise<RecallToolResult> {
  signal?.throwIfAborted();
  const sources: MemoryRecallSource[] = [{
    authority: deps.workspaceStore,
    scope: deps.workspaceId === undefined ? "workspace" : scopeOfScopeId(deps.workspaceId),
    scopeId: deps.workspaceId ?? "workspace",
  }];
  if (deps.sessionStore && deps.sessionId) {
    sources.push({ authority: deps.sessionStore, scope: "session", scopeId: `session:${deps.sessionId}` });
  }
  if (deps.userStore) sources.push({ authority: deps.userStore, scope: "user", scopeId: "user" });
  const recalled = await recallSources({
    sources,
    query,
    k,
    ...(deps.workspaceId === undefined ? {} : { workspaceId: deps.workspaceId }),
    ...(deps.associated ? { associated: deps.associated } : {}),
    ...(deps.vectors ? { vectors: deps.vectors } : {}),
    ...(signal ? { signal } : {}),
  });
  const all = recalled.results;

  const lines = all.map((r) => {
    const payload = r.node.payload as Record<string, unknown>;
    const scope = (payload["scope"] as string) ?? "workspace";
    const content = (payload["content"] as string) ?? "";
    const title = content.split("\n")[0] ?? content;
    return `- [${scope}] ${title} (${r.via}, #${r.node.id})`;
  });

  const text = `${all.length} memories for "${query}"\n${lines.join("\n")}`;
  return { text, results: all, details: recalled.details };
}

// ── Prompt ─────────────────────────────────────────────────────────

export const RECALL_PROMPT_SNIPPET =
  "recall: search this workspace's memory of past sessions and decisions";
