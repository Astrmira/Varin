import { projectPublicBotProfile } from './bot-public-profile.js';
import type { BotSummary } from '@varin/application-client';
import { assertRequestAccess, currentRequestPrincipal } from '../kernel/request-principal.js';
import { parseConversationOrganizationPlacement } from '@varin/application-client';
import type { Express, Request, RequestHandler, Response } from "express";
import { HarnessServiceError } from "../service-error.js";
import { BotProfileConflictError, BotProfileMutationError, parseBotModelSelection, type BotModelSelection, type BotService } from "./bot-service.js";
import type { ComputerService } from "../computer/computer-service.js";
import { botScopeId } from "../knowledge/owner-scope.js";
import { createHash } from "node:crypto";
import type { MemoryService } from "../memory/memory-service.js";
import { KnowledgeMutationError, type Knowledge, type MemoryConflict } from "../knowledge/store.js";
import type { AgentRuntimeClient } from '../kernel/agent-runtime-client.js';
import { projectBotPresence, populateNeedPreviews } from './bot-presence.js';
import { BotOrganizationConflict } from './bot-organization.js';
import { registerBotAppearanceRoutes } from './bot-appearance-routes.js';
import type { ConversationMemorySettings } from '../memory/memory-organization-runtime.js';
import type { ParagraphMessage } from '../memory/organize-paragraph.js';

/**
 * Bot routes (BC0): the durable Bot catalog plus entry/work resolution. These
 * are Host-level surfaces — not session-scoped — because a Bot's identity and
 * work association intentionally outlive any one session or workspace.
 */
export interface BotRoutesOptions {
  bots: BotService;
  computers?: Pick<ComputerService, "workDesktops" | "listArtifacts">;
  memory?: MemoryService;
  conversationMemory?: { owns(botId: string, threadId: string): Promise<boolean>; read(threadId: string): Promise<ConversationMemorySettings>;
    write(threadId: string, value: ConversationMemorySettings): Promise<void> };
  memoryDecision?(scopeId?: string): Promise<string | undefined>;
  memoryMeasurements?(scopeId: string): { rounds: number; elapsedMs: number; timeouts: number; corrections: number } | undefined;
  memoryParagraphs?(item: Knowledge): Promise<ParagraphMessage[]>;
  locateForgetting?(item: Knowledge, messages: ParagraphMessage[], botId?: string): Promise<string[]>;
  work?: Pick<AgentRuntimeClient, 'botMatters' | 'updateBotMatter' | 'botScope' | 'botActivity' | 'activeOperations'>;
  requireAuth?: RequestHandler;
}

const noAuth: RequestHandler = (_request, _response, next) => next();
const botIdOf = (request: Request): string => String(request.params.botId ?? "").trim();

const parseModel = (value: unknown): BotModelSelection | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const parsed = parseBotModelSelection(value);
  if (parsed) return parsed;
  throw new HarnessServiceError("invalid-params", "model must contain providerId, modelId and an optional valid thinkingLevel, or be null");
};

const sendError = (response: Response, error: unknown, fallback: string): void => {
  if (error instanceof BotOrganizationConflict) {
    response.status(409).json({ code: 'conflict', error: error.message }); return;
  }
  if (error instanceof BotProfileConflictError) {
    response.status(409).json({ code: 'conflict', error: error.message, revision: error.revision });
    return;
  }
  if (error instanceof BotProfileMutationError) {
    response.status(503).json({ code: 'propagation-failed', error: error.message, saved: true, bot: projectPublicBotProfile(error.bot), stage: error.stage });
    return;
  }
  if (error instanceof KnowledgeMutationError) {
    response.status(error.code === 'conflict' ? 409 : error.code === 'not-found' ? 404 : 400).json({ code: error.code, error: error.message });
    return;
  }
  if (error instanceof HarnessServiceError) {
    const status = error.harnessCode === "invalid-params" ? 400
      : error.harnessCode === "not-found" ? 404
        : 500;
    response.status(status).json({ code: error.harnessCode, error: error.message });
    return;
  }
  response.status(500).json({ error: error instanceof Error ? error.message : fallback });
};

export function registerBotRoutes(app: Express, { bots, computers, memory, work, conversationMemory,
  memoryDecision, memoryMeasurements, memoryParagraphs, locateForgetting, requireAuth = noAuth }: BotRoutesOptions): void {
  registerBotAppearanceRoutes(app, bots, requireAuth);
  const publicBot = async (bot: BotSummary | null): Promise<BotSummary | null> => {
    if (!bot) return null;
    const scope = bot.activity?.work.length && work ? await work.botScope(bot.id, undefined, false, currentRequestPrincipal() ?? null).catch(() => undefined) : undefined;
    return projectPublicBotProfile(bot, scope);
  };

  app.get('/api/harness/bots/organization', requireAuth, async (_request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    try { response.json(await bots.organization.read()); }
    catch (error) { sendError(response, error, 'Unable to read Bot groups'); }
  });
  app.post('/api/harness/bots/organization', requireAuth, async (request, response) => {
    try { response.json(await bots.organization.update(request.body)); }
    catch (error) { sendError(response, error, 'Unable to update Bot groups'); }
  });
  app.post('/api/harness/bots/primary', requireAuth, async (_request: Request, response: Response) => {
    response.setHeader('Cache-Control', 'no-store');
    try { response.json({ bot: await publicBot(await bots.primary()) }); }
    catch (error) { sendError(response, error, 'Unable to open the assistant'); }
  });
  app.get("/api/harness/bots", requireAuth, async (_request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      response.json({ bots: await Promise.all((await bots.list()).map(publicBot)) });
    } catch (error) {
      sendError(response, error, "Unable to list bots");
    }
  });
  app.get('/api/harness/bots/:botId/matters', requireAuth, async (request: Request, response: Response) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      if (!work || !await bots.get(botIdOf(request))) throw new HarnessServiceError('not-found', 'Bot work is unavailable');
      response.json({ matters: await work.botMatters(botIdOf(request), undefined, currentRequestPrincipal() ?? null) });
    } catch (error) { sendError(response, error, 'Unable to read followed work'); }
  });
  const runtimeOf = async (request: Request) => {
    const bot = await bots.get(botIdOf(request));
    if (!bot) throw new HarnessServiceError('not-found', 'Unknown Bot');
    if (!work) throw new HarnessServiceError('unavailable', 'The Bot runtime is unavailable');
    return { bot, work };
  };
  /** Dispatches, reports, the user's changes, quiet rounds and schedules across every Bot conversation. */
  app.get('/api/harness/bots/:botId/activity', requireAuth, async (request: Request, response: Response) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const count = (name: 'before' | 'limit') => {
        const value = request.query[name];
        if (value === undefined) return undefined;
        const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
        if (!Number.isSafeInteger(parsed) || (name === 'limit' && parsed === 0)) throw new HarnessServiceError('invalid-params', `${name} must be a ${name === 'limit' ? 'positive' : 'non-negative'} integer`);
        return parsed;
      };
      const before = count('before'); const limit = count('limit');
      const { bot, work: runtime } = await runtimeOf(request);
      response.json(await runtime.botActivity({ botId: bot.id, principalId: currentRequestPrincipal() ?? null, ...(before === undefined ? {} : { before }), ...(limit === undefined ? {} : { limit }) }));
    } catch (error) { sendError(response, error, 'Unable to read Bot activity'); }
  });
  /** Who waits for the user, which work runs and which conversation replies. Pushed as `varin:bot-presence`. */
  app.get('/api/harness/bots/:botId/presence', requireAuth, async (request: Request, response: Response) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const { bot, work: runtime } = await runtimeOf(request);
      response.json({ presence: await populateNeedPreviews(projectBotPresence(bot, await runtime.botScope(bot.id, undefined, false, currentRequestPrincipal() ?? null)), (thread, branch) => runtime.activeOperations(thread, branch)) });
    } catch (error) { sendError(response, error, 'Unable to read Bot presence'); }
  });
  app.post('/api/harness/bots/:botId/matters', requireAuth, async (request: Request, response: Response) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      if (!work || !await bots.get(botIdOf(request))) throw new HarnessServiceError('not-found', 'Bot work is unavailable');
      if (request.body?.botId !== botIdOf(request)) throw new HarnessServiceError('invalid-params', 'Bot work owner differs from the selected assistant');
      response.json({ matter: await work.updateBotMatter(request.body, undefined, currentRequestPrincipal() ?? null) });
    } catch (error) { sendError(response, error, 'Unable to update followed work'); }
  });

  app.post("/api/harness/bots", requireAuth, async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      if (request.body?.runtime !== undefined) throw new HarnessServiceError("invalid-params", "Bot runtime selection is unsupported");
      const name = request.body?.name;
      if (name !== undefined && typeof name !== "string") {
        throw new HarnessServiceError("invalid-params", "name must be a string");
      }
      const instructions = request.body?.instructions;
      if (instructions !== undefined && typeof instructions !== "string") {
        throw new HarnessServiceError("invalid-params", "instructions must be a string");
      }
      const model = parseModel(request.body?.model);
      const appearance = request.body?.appearance;
      response.status(201).json({ bot: await publicBot(await bots.create({
        ...(typeof name === "string" ? { name } : {}),
        ...(typeof instructions === "string" ? { instructions } : {}),
        ...(model !== undefined && model !== null ? { model } : {}),
        ...(appearance === undefined ? {} : { appearance }),
      })) });
    } catch (error) {
      sendError(response, error, "Unable to create bot");
    }
  });

  app.get("/api/harness/bots/:botId", requireAuth, async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      const bot = await bots.get(botIdOf(request));
      if (!bot) throw new HarnessServiceError("not-found", "Unknown bot");
      response.json({ bot: await publicBot(bot) });
    } catch (error) {
      sendError(response, error, "Unable to read bot");
    }
  });

  app.post("/api/harness/bots/:botId/update", requireAuth, async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      const body = request.body ?? {};
      if (body.runtime !== undefined || body.entry !== undefined) throw new HarnessServiceError("invalid-params", "A Bot runtime and entry cannot be changed");
      if (body.name !== undefined && typeof body.name !== "string") throw new HarnessServiceError("invalid-params", "name must be a string");
      if (body.instructions !== undefined && body.instructions !== null && typeof body.instructions !== "string") throw new HarnessServiceError("invalid-params", "instructions must be a string or null");
      if (body.pinned !== undefined && typeof body.pinned !== "boolean") throw new HarnessServiceError("invalid-params", "pinned must be a boolean");
      if (body.expectedRevision !== undefined && (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0))
        throw new HarnessServiceError('invalid-params', 'expectedRevision must be a non-negative safe integer');
      const bot = await bots.update(botIdOf(request), {
        ...(body.expectedRevision === undefined ? {} : { expectedRevision: body.expectedRevision as number }),
        ...(body.pinned === undefined ? {} : { pinned: body.pinned as boolean }),
        ...(body.name !== undefined ? { name: body.name as string } : {}),
        ...(body.instructions !== undefined ? { instructions: body.instructions as string | null } : {}),
        ...(body.model !== undefined ? { model: parseModel(body.model) ?? null } : {}),
        ...(body.appearance === undefined ? {} : { appearance: body.appearance }),
      });
      if (!bot) throw new HarnessServiceError("not-found", "Unknown or archived bot");
      response.json({ bot: await publicBot(bot) });
    } catch (error) {
      sendError(response, error, "Unable to update bot");
    }
  });

  app.post("/api/harness/bots/:botId/archive", requireAuth, async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      const bot = await bots.archive(botIdOf(request));
      if (!bot) throw new HarnessServiceError("not-found", "Unknown bot");
      response.json({ bot: await publicBot(bot) });
    } catch (error) {
      sendError(response, error, "Unable to archive bot");
    }
  });

  app.delete('/api/harness/bots/:botId', requireAuth, async (request: Request, response: Response) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const bot = await bots.remove(botIdOf(request));
      response.status(bot ? 202 : 200).json({ bot: await publicBot(bot) });
    } catch (error) { sendError(response, error, 'Unable to delete Bot'); }
  });

  for (const action of ["sleep", "wake", "restore", "retry"] as const) {
    app.post(`/api/harness/bots/:botId/${action}`, requireAuth, async (request: Request, response: Response) => {
      response.setHeader("Cache-Control", "no-store");
      try {
        const bot = await bots[action](botIdOf(request));
        if (!bot) throw new HarnessServiceError("not-found", "Unknown Bot");
        response.json({ bot: await publicBot(bot) });
      } catch (error) { sendError(response, error, `Unable to ${action} Bot`); }
    });
  }

  const memoryOwner = async (request: Request) => {
    if (!memory) throw new HarnessServiceError("unavailable", "Bot memory service is unavailable");
    if (request.params.botId === undefined) return { scope: 'user' as const, ownerId: null };
    const bot = await bots.get(botIdOf(request));
    if (!bot) throw new HarnessServiceError("not-found", "Unknown Bot");
    if (request.query.scope === 'user') return { scope: 'user' as const, ownerId: null };
    if (request.query.scope === 'session') {
      const threadId = request.query.threadId;
      if (typeof threadId !== 'string' || !(await bots.listSessions(bot.id)).some(session => session.identity.threadId === threadId)) {
        throw new HarnessServiceError('not-found', 'Unknown Bot conversation');
      }
      return { scope: 'session' as const, ownerId: threadId };
    }
    if (request.query.scope !== undefined && request.query.scope !== 'bot') throw new HarnessServiceError('invalid-params', 'Unknown memory scope');
    return { scope: "bot" as const, ownerId: bot.id };
  };
  const memoryRevision = (item: Knowledge) => createHash("sha256").update(JSON.stringify([
    item.content, item.trigger, item.status, item.invalidAt ?? null,
  ])).digest("hex");
  const memoryId = (request: Request) => {
    const id = Number(request.params.memoryId);
    if (!Number.isSafeInteger(id) || id < 0) throw new HarnessServiceError("invalid-params", "Invalid memory id");
    return id;
  };
  const memoryItem = (item: Knowledge, conflict?: MemoryConflict) => ({ id: item.id, content: item.content, trigger: item.trigger,
    createdAt: item.createdAt, sourceKind: item.source?.kind ?? null, revision: memoryRevision(item), inactive: item.invalidAt !== undefined,
    origin: item.memory?.origin ?? 'model', formedAt: item.memory?.formedAt ?? item.createdAt, revisedAt: item.memory?.revisedAt,
    paragraphs: item.source?.paragraphs ?? [], ...(conflict ? { conflict } : {}) });
  app.post('/api/harness/bots/:botId/memory/history/clear', requireAuth, async (request, response) => {
    try {
      const owner = await memoryOwner(request);
      const ids: unknown = request.body?.ids;
      if (!Array.isArray(ids) || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new HarnessServiceError('invalid-params', 'Retired history IDs required');
      response.json(await memory!.clearHistory(owner, ids as number[]));
    } catch (error) { sendError(response, error, 'Unable to clear memory history'); }
  });
  const listMemory = async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      const owner = await memoryOwner(request);
      const [items, pending] = await Promise.all([
        memory!.list(owner, { activeOnly: request.query.includeInactive !== 'true' }), memory!.conflicts(owner),
      ]);
      const conflicts = new Map(pending.map(conflict => [conflict.id, conflict]));
      response.json({ items: items.filter(item => item.forgottenAt === undefined).map(item => memoryItem(item, conflicts.get(item.id))) });
    } catch (error) { sendError(response, error, "Unable to read Bot memory"); }
  };
  app.get('/api/harness/bots/:botId/memory', requireAuth, listMemory);
  app.get('/api/bot-memory/user', requireAuth, listMemory);
  const organizationReport = async (request: Request, response: Response) => {
    try {
      const owner = await memoryOwner(request);
      const [records, items, decision] = await Promise.all([
        memory!.organizations(owner), memory!.list(owner, {}), memoryDecision?.(request.params.botId ? botScopeId(botIdOf(request)) : undefined),
      ]);
      response.json({ records, decision: decision ?? null, restorations: items.filter(item => item.memory?.restoredAt !== undefined).length,
        ...(request.params.botId ? { recall: memoryMeasurements?.(botScopeId(botIdOf(request))) } : {}) });
    } catch (error) { sendError(response, error, 'Unable to read memory organization'); }
  };
  app.get('/api/harness/bots/:botId/memory-organization', requireAuth, organizationReport);
  app.get('/api/bot-memory/user/organization', requireAuth, organizationReport);
  const memorySettings = async (request: Request, response: Response) => {
    try {
      if (!conversationMemory) throw new HarnessServiceError('unavailable', 'Conversation memory settings unavailable');
      const threadId = String(request.params.threadId);
      await assertRequestAccess({ threads: [threadId] }, request.method === 'POST' ? 'write' : 'read');
      if (!await conversationMemory.owns(botIdOf(request), threadId))
        throw new HarnessServiceError('not-found', 'Unknown Bot conversation');
      if (request.method === 'POST') {
        const { recallShared, writeShared } = request.body ?? {};
        if (typeof recallShared !== 'boolean' || typeof writeShared !== 'boolean')
          throw new HarnessServiceError('invalid-params', 'Two memory settings are required');
        await conversationMemory.write(threadId, { recallShared, writeShared });
      }
      response.json(await conversationMemory.read(threadId));
    } catch (error) { sendError(response, error, 'Unable to update conversation memory settings'); }
  };
  app.get('/api/harness/bots/:botId/sessions/:threadId/memory-settings', requireAuth, memorySettings);
  app.post('/api/harness/bots/:botId/sessions/:threadId/memory-settings', requireAuth, memorySettings);
  const previewForgetting = async (request: Request, response: Response) => {
    try {
      const { item, chain } = await memory!.get(await memoryOwner(request), memoryId(request));
      const messages = [...new Map((await Promise.all([item, ...(chain?.predecessors ?? [])]
        .map(row => memoryParagraphs?.(row) ?? []))).flat().map(message => [message.id, message])).values()];
      const selected = await locateForgetting?.(item, messages, request.params.botId ? botIdOf(request) : undefined) ?? [];
      response.json({ revision: memoryRevision(item), messages, selected });
    } catch (error) { sendError(response, error, 'Unable to locate the original messages'); }
  };
  app.post('/api/harness/bots/:botId/memory/:memoryId/forget-preview', requireAuth, previewForgetting);
  app.post('/api/bot-memory/user/:memoryId/forget-preview', requireAuth, previewForgetting);
  const readMemoryHistory = async (request: Request, response: Response) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      const { item, chain } = await memory!.get(await memoryOwner(request), memoryId(request));
      response.json({ items: (chain?.chain ?? [item]).filter(row => row.forgottenAt === undefined && !row.historyCleared).map(row => memoryItem(row)) });
    } catch (error) { sendError(response, error, 'Unable to read memory history'); }
  };
  app.get('/api/harness/bots/:botId/memory/:memoryId/history', requireAuth, readMemoryHistory);
  app.get('/api/bot-memory/user/:memoryId/history', requireAuth, readMemoryHistory);
  app.get("/api/harness/bots/:botId/memory/:memoryId/source", requireAuth, async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      const owner = await memoryOwner(request);
      response.json({ sources: await memory!.readSource(owner, memoryId(request), botIdOf(request)) });
    }
    catch (error) { sendError(response, error, "Unable to read memory sources"); }
  });
  const editMemory = async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      const owner = await memoryOwner(request);
      const id = memoryId(request);
      const { item, chain } = await memory!.get(owner, id);
      if (request.body?.revision !== memoryRevision(item)) {
        response.status(409).json({ error: "This memory changed. Refresh before editing it." });
        return;
      }
      const expected = { content: item.content, trigger: item.trigger, status: item.status, invalidAt: item.invalidAt ?? null };
      if (request.body?.action === "forget") {
        const selected: unknown = request.body.messageIds;
        const rows = [item, ...(chain?.predecessors ?? [])];
        if (rows.some(row => row.source?.paragraphs?.length) && !Array.isArray(selected))
          throw new HarnessServiceError('invalid-params', 'Review the original messages before forgetting this understanding');
        if (Array.isArray(selected)) {
          const messages = new Set((await Promise.all(rows.map(row => memoryParagraphs?.(row) ?? []))).flat().map(message => message.id));
          if (selected.some(id => typeof id !== 'string' || !messages.has(id))) throw new HarnessServiceError('invalid-params', 'A selected message is outside the original paragraphs');
        }
        await memory!.forget(owner, id, expected, undefined, Array.isArray(selected) ? [...new Set(selected)] as string[] : undefined);
      }
      else if (request.body?.action === 'restore') {
        const { item: previous } = await memory!.get(owner, Number(request.body.previousId));
        const { chain } = await memory!.get(owner, id);
        if (previous.id !== item.id && !chain?.chain.some(row => row.id === previous.id) || previous.forgottenAt !== undefined || memoryRevision(previous) !== request.body.previousRevision)
          throw new HarnessServiceError('invalid-params', 'The selected historical revision is unavailable');
        await memory!.correct(owner, id, { content: previous.content, trigger: previous.trigger,
          source: { kind: 'user-correction', ...(previous.source?.paragraphs ? { paragraphs: previous.source.paragraphs } : {}) }, expected, restoreRetired: item.invalidAt !== undefined });
      }
      else if (request.body?.action === 'archive') await memory!.archive(owner, id, expected);
      else if (request.body?.action === 'acceptConflict' || request.body?.action === 'keepConflict') {
        if (!Number.isSafeInteger(request.body.conflictAt)) throw new HarnessServiceError('invalid-params', 'A memory conflict is required');
        await memory!.resolveConflict(owner, item, request.body.conflictAt, request.body.action === 'acceptConflict' ? 'accept' : 'keep');
      }
      else if (request.body?.action === "correct" && typeof request.body.content === "string" && request.body.content.trim()) {
        await memory!.correct(owner, id, { content: request.body.content.trim(), trigger: item.trigger,
          source: { kind: "user-correction" }, expected });
      } else throw new HarnessServiceError("invalid-params", "Expected forget or a non-empty correction");
      response.json({ ok: true });
    } catch (error) { sendError(response, error, "Unable to update Bot memory"); }
  };
  app.post('/api/harness/bots/:botId/memory/:memoryId', requireAuth, editMemory);
  app.post('/api/bot-memory/user/:memoryId', requireAuth, editMemory);

  /**
   * Resolve (or create) the Bot's durable entry session. The UI navigates to
   * the returned sessionId like any other conversation; reopening the entry
   * re-attaches to the same bot-root Thread and work scope.
   */
  app.post("/api/harness/bots/:botId/entry", requireAuth, async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      const result = await bots.ensureEntry(botIdOf(request));
      response.json({ ...result, bot: await publicBot(result.bot) });
    } catch (error) {
      sendError(response, error, "Unable to open bot entry");
    }
  });

  app.get('/api/harness/bots/:botId/sessions/recent', requireAuth, async (request: Request, response: Response) => {
    response.setHeader('Cache-Control', 'no-store');
    try {
      response.json({ recent: await bots.recentSession(botIdOf(request)) });
    } catch (error) {
      sendError(response, error, 'Unable to open the most recent Bot conversation');
    }
  });

  /** The Bot's own conversations, primary entry first. */
  app.get("/api/harness/bots/:botId/sessions", requireAuth, async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      response.json({ sessions: await bots.listSessions(botIdOf(request), 'visible') });
    } catch (error) {
      sendError(response, error, "Unable to list Bot conversations");
    }
  });

  /** Start another conversation that shares the Bot identity, profile and memory. */
  app.post("/api/harness/bots/:botId/sessions", requireAuth, async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      const body = request.body ?? {};
      if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['key', 'organization', 'memory'].includes(key))) throw new HarnessServiceError('invalid-params', 'Unexpected Bot session creation field');
      if (body.key !== undefined && (typeof body.key !== 'string' || !body.key.trim())) throw new HarnessServiceError('invalid-params', 'A non-empty creation key is required');
      if (body.memory !== undefined && (typeof body.memory?.recallShared !== 'boolean' || typeof body.memory?.writeShared !== 'boolean'))
        throw new HarnessServiceError('invalid-params', 'Two memory settings are required');
      const options = body.key === undefined && body.organization === undefined && body.memory === undefined ? undefined : {
        ...(body.key === undefined ? {} : { key: body.key }),
        ...(body.organization === undefined ? {} : { organization: parseConversationOrganizationPlacement(body.organization) }),
        ...(body.memory === undefined ? {} : { memory: { recallShared: body.memory.recallShared, writeShared: body.memory.writeShared } }),
      };
      const session = await (options ? bots.createSession(botIdOf(request), options) : bots.createSession(botIdOf(request)));
      response.json({ session });
    } catch (error) {
      sendError(response, error, "Unable to start a Bot conversation");
    }
  });

  /** The Bot's associated work: threads owned by its owner scope. */
  app.get("/api/harness/bots/:botId/work", requireAuth, async (request: Request, response: Response) => {
    response.setHeader("Cache-Control", "no-store");
    try {
      const bot = await bots.get(botIdOf(request));
      if (!bot) throw new HarnessServiceError("not-found", "Unknown bot");
      const work = await bots.listWork(bot.id, true);
      const scopeId = botScopeId(bot.id);
      const [desktops, artifacts] = computers ? await Promise.all([
        computers.workDesktops(scopeId), computers.listArtifacts(scopeId),
      ]) : [[], []];
      response.json({ threads: work.map((item) => ({ ...item,
        desktops: desktops.filter((desktop) => desktop.work?.some((association) =>
          association.work.runtime === 'agent' && association.work.threadId === item.identity.threadId)),
        artifacts: artifacts.filter((artifact) => artifact.threadId === item.identity.threadId) }))
        .filter((item) => (item.purpose !== 'bot-root' && item.purpose !== 'session') || item.desktops.length > 0 || item.artifacts.length > 0) });
    } catch (error) {
      sendError(response, error, "Unable to list bot work");
    }
  });

}
