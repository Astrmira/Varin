import type { ChatMemoryOwner, ThreadMemoryAPI, ThreadMemoryPassage, ThreadMemorySelection } from "@varin/application-client";
import { KnowledgeMutationError, type MemoryParagraph } from "../knowledge/store.js";
import { botScopeId } from "../knowledge/owner-scope.js";
import type { MemoryService } from "./memory-service.js";
import type { BotHistory } from "./bot-history.js";
import type { ConversationMemorySettings } from "./memory-organization-runtime.js";

const SYSTEM = [
  "The user selected original messages to remember. Write what the Bot should understand about the user, their circumstances, or how to work with them in the future.",
  "The program attaches the selected messages as evidence. Write the understanding in its own words without recounting the conversation or quoting it.",
  'Return JSON {"memories":[{"content":"complete understanding","trigger":"when this would be useful"}]}. Use an empty array when the conversation does not establish an understanding worth keeping.',
].join("\n");
export function createThreadMemory(options: {
  history: BotHistory;
  memory: MemoryService;
  settings?(threadId: string): Promise<ConversationMemorySettings>;
  narrate(scopeId: string, system: string, prompt: string, signal: AbortSignal, selection: {
    requestKey: string; retryOf?: string; conversation: ThreadMemorySelection; messageIds: string[];
  }): Promise<string>;
}): ThreadMemoryAPI {
  const source = async (input: ThreadMemorySelection, sources: ThreadMemoryPassage[], signal?: AbortSignal) => {
    const botId = await options.history.owner(input, signal);
    if (!Array.isArray(sources) || !sources.length || !input.headId || sources.some(row => typeof row?.itemId !== "string" || !row.itemId))
      throw new KnowledgeMutationError("invalid", "Select original messages in this conversation");
    const refs = [...new Set(sources.map(row => row.itemId))];
    const passages = await Promise.all(refs.map(id => options.history.message(botId,
      { threadId: input.threadId, branchId: input.branchId }, input.headId, id, signal)));
    const paragraphs: MemoryParagraph[] = refs.map(id => ({ threadId: input.threadId, branchId: input.branchId, firstId: id, lastId: id }));
    const settings = await options.settings?.(input.threadId) ?? { recallShared: true, writeShared: true };
    const owner: ChatMemoryOwner = settings.writeShared ? { scope: "bot", ownerId: botId } : { scope: "session", ownerId: input.threadId };
    return { botId, owner, settings, paragraphs, passages };
  };
  const target = (input: { target: "owner" | "user"; expectedOwner: ChatMemoryOwner }, actual: ChatMemoryOwner) => {
    if (actual.scope !== input.expectedOwner?.scope || actual.ownerId !== input.expectedOwner?.ownerId)
      throw new KnowledgeMutationError("conflict", "The conversation's memory destination changed");
    if (input.target === "owner") return actual;
    if (input.target === "user" && actual.scope === "bot") return { scope: "user" as const, ownerId: null };
    throw new KnowledgeMutationError("invalid", "This conversation writes its own memory");
  };
  return {
    async preview(input, signal = new AbortController().signal) {
      const prepared = await source(input, input.sources, signal);
      if (typeof input.requestKey !== "string" || !input.requestKey.trim()) throw new KnowledgeMutationError("invalid", "A selection request key is required");
      const prompt = JSON.stringify(prepared.passages.map(row => ({ role: row.role, text: row.text })));
      const text = await options.narrate(botScopeId(prepared.botId), SYSTEM, prompt, signal, { requestKey: input.requestKey,
        ...(input.retryOf ? { retryOf: input.retryOf } : {}), conversation: { runtime: "agent", threadId: input.threadId, branchId: input.branchId, headId: input.headId },
        messageIds: prepared.paragraphs.map(pointer => pointer.firstId) });
      signal.throwIfAborted();
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed?.memories) || parsed.memories.some((row: {content?: unknown; trigger?: unknown}) =>
        typeof row?.content !== "string" || !row.content.trim() || typeof row.trigger !== "string")) throw new Error("The memory model returned an invalid draft");
      return { owner: prepared.owner, requestKey: input.requestKey,
        drafts: parsed.memories.map((row: { content: string; trigger: string }) => ({
          content: row.content.trim(), trigger: row.trigger.trim(),
          sources: prepared.passages.map(message => ({ itemId: message.id, text: message.text })),
        })) };
    },
    async save(input) {
      const draft = input.draft;
      if (!draft || typeof draft.content !== "string" || !draft.content.trim() || typeof draft.trigger !== "string")
        throw new KnowledgeMutationError("invalid", "A memory statement and cue are required");
      const prepared = await source(input, draft.sources);
      const owner = target(input, prepared.owner);
      const patch = { content: draft.content, trigger: draft.trigger,
        source: { kind: "user-extracted", threadId: input.threadId, paragraphs: prepared.paragraphs } };
      const result = await options.memory.remember(owner, patch);
      const session = { scope: "session" as const, ownerId: input.threadId };
      const copy = prepared.settings.writeShared && !prepared.settings.recallShared ? await options.memory.remember(session, patch) : undefined;
      return { owner, created: result.created, item: result.item,
        ...(copy ? { sessionCopy: { owner: session, created: copy.created, item: copy.item } } : {}) };
    },
    async undo(input) {
      const botId = await options.history.owner(input);
      if (!Array.isArray(input.receipts) || !input.receipts.length)
        throw new KnowledgeMutationError("invalid", "Saved memory receipts are required");
      const entries = await Promise.all(input.receipts.map(async receipt => {
        const owner = receipt?.owner, saved = receipt?.item;
        const validOwner = owner?.scope === "bot" && owner.ownerId === botId
          || owner?.scope === "session" && owner.ownerId === input.threadId
          || owner?.scope === "user" && owner.ownerId === null;
        if (!saved || !Number.isSafeInteger(saved.id) || saved.id < 1 || !validOwner)
          throw new KnowledgeMutationError("invalid", "Invalid saved memory receipt");
        const { item } = await options.memory.get(owner, saved.id);
        if (item.source?.kind !== "user-extracted" || item.source.threadId !== input.threadId
          || !item.source.paragraphs?.some(pointer => pointer.branchId === input.branchId)
          || item.content !== saved.content || item.trigger !== saved.trigger || item.status !== saved.status)
          throw new KnowledgeMutationError("conflict", "This saved understanding changed");
        return { owner, item };
      }));
      for (const { owner, item } of entries) {
        if (item.invalidAt !== undefined) continue;
        await options.memory.archive(owner, item.id, { content: item.content, trigger: item.trigger, status: "accepted", invalidAt: null });
      }
      return { undone: true };
    },
  };
}
