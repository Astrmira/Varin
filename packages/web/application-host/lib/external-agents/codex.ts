import {
  CODEX_PERMISSION_PROFILE_OPTION,
  CODEX_SERVICE_TIER_OPTION,
  ExternalAgentError,
  type ExternalAgentCapabilities,
  type ExternalAgentConfigOption,
  type ExternalItem,
  type ExternalInteractionResponse,
  type ExternalNativeActivity,
  type ExternalPermissionDecision,
} from '@varin/application-client';
import type { HarnessConnection, HarnessSink, HarnessInput } from './adapter.js';
import { assertSteeringContent, describeTurnExecution, HarnessSteeringRejected } from './adapter.js';
import { ContextUsage } from './context-usage.js';
import { formInteraction } from './interaction-form.js';
import { fileInputText } from './attachments.js';
import { dedicatedOptions } from './dedicated-options.js';
import { HarnessProtocolError, HarnessTransport, record, text, type RecordValue } from './transport.js';
import { codexChildActivity, codexObservedItem, initializeCodex } from './codex-history.js';
import { observedPlan } from './plan-content.js';
import { requestCodexPrediction } from './codex-prediction.js';
import { nativePages } from './native-sessions.js';

function serviceTierOption(model: RecordValue, current: string): ExternalAgentConfigOption | undefined {
  if (!Array.isArray(model.serviceTiers)) return;
  const tiers = model.serviceTiers.map(record).flatMap(tier => text(tier.id) && tier.id !== 'default'
    ? [{ value: text(tier.id), name: text(tier.name) || text(tier.id) }] : []);
  if (!tiers.length) return;
  const fast = tiers.length === 1 && tiers[0]!.value === 'fast';
  return { id: CODEX_SERVICE_TIER_OPTION, name: fast ? tiers[0]!.name : 'Service tier', category: 'model_config',
    type: fast ? 'boolean' : 'select', currentValue: fast ? current === 'fast' : current,
    options: [{ value: 'default', name: 'Standard' }, ...tiers] };
}

function approvalOption(decision: unknown, index: number) {
  const native = record(decision);
  let kind: ExternalPermissionDecision = 'select';
  let label = typeof decision === 'string' ? decision : JSON.stringify(decision);
  if (decision === 'accept') { kind = 'allow_once'; label = 'Allow once'; }
  else if (decision === 'acceptForSession') { kind = 'allow_always'; label = 'Allow for this session'; }
  else if (decision === 'decline') { kind = 'deny'; label = 'Deny'; }
  else if (decision === 'cancel') { kind = 'deny'; label = 'Cancel'; }
  else if (Object.hasOwn(native, 'acceptWithExecpolicyAmendment')) { kind = 'allow_always'; label = 'Allow with the proposed command rule'; }
  else if (Object.hasOwn(native, 'applyNetworkPolicyAmendment')) {
    const action = record(record(native.applyNetworkPolicyAmendment).network_policy_amendment).action;
    if (action === 'allow') { kind = 'allow_always'; label = 'Apply the proposed network allow rule'; }
    if (action === 'deny') { kind = 'deny'; label = 'Apply the proposed network deny rule'; }
  }
  return { id: typeof decision === 'string' ? decision : `decision:${index}`, label: label ?? 'Select', decision: kind };
}

async function readCodexCatalog(peer: HarnessTransport, method: 'model/list' | 'permissionProfile/list', params: RecordValue, data: unknown[]) {
  const catalog = method === 'model/list' ? 'model' : 'permission profile';
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const page = await peer.request(method, { ...params, ...(cursor ? { cursor } : {}) });
    if (!Array.isArray(page.data)) throw new Error(`Codex returned an invalid ${catalog} catalog`);
    data.push(...page.data);
    cursor = text(page.nextCursor) || undefined;
    if (cursor && cursors.has(cursor)) throw new Error(`Codex repeated its ${catalog} catalog cursor`);
    if (cursor) cursors.add(cursor);
  } while (cursor);
}

const codexSandboxProfiles: Record<string, string> = {
  readOnly: ':read-only', workspaceWrite: ':workspace', dangerFullAccess: ':danger-full-access',
};

function activeCodexPermission(snapshot: RecordValue) {
  const sandbox = text(record(snapshot.sandboxPolicy ?? snapshot.sandbox).type);
  return text(record(snapshot.activePermissionProfile).id) || codexSandboxProfiles[sandbox] || undefined;
}

export async function connectCodex(
  peer: HarnessTransport,
  cwd: string,
  existing?: string,
): Promise<HarnessConnection> {
  // Resume/start may publish occupancy before its response or the model catalog.
  const early: RecordValue[] = [];
  const stopEarly = peer.onMessage(message => {
    if (['thread/tokenUsage/updated', 'thread/status/changed', 'thread/settings/updated', 'item/started', 'item/completed'].includes(text(message.method))) early.push(message);
  });
  await initializeCodex(peer);
  const opened = await peer.request(
    existing ? 'thread/resume' : 'thread/start',
    existing ? { threadId: existing, cwd, excludeTurns: true } : { cwd },
  );
  const sessionId = text(record(opened.thread).id);
  if (!sessionId || (existing && existing !== sessionId))
    throw new Error('Codex did not return the original thread identity');
  let modelsError: string | undefined;
  let stopRequested = false;
  let modelData: unknown[] = [];
  const loadModels = async () => {
    const data: unknown[] = [];
    modelsError = undefined;
    try {
      await readCodexCatalog(peer, 'model/list', {}, data);
    } catch (error) {
      modelsError = String(error);
    }
    if (!modelsError || !modelData.length) modelData = data;
  };
  const profileData: unknown[] = [];
  const [, modeCatalog] = await Promise.all([
    loadModels(),
    peer.request('collaborationMode/list', {}).catch((): RecordValue => ({})),
    readCodexCatalog(peer, 'permissionProfile/list', { cwd: text(opened.cwd) || cwd }, profileData).catch(() => {}),
  ]);
  const profiles = profileData.map(record).flatMap(profile => {
    const id = text(profile.id), description = text(profile.description);
    return profile.allowed === true && id
      ? [{ value: id, name: id, ...(description ? { description } : {}) }]
      : [];
  });
  const permissionOption: ExternalAgentConfigOption | undefined = profiles.length ? {
    id: CODEX_PERMISSION_PROFILE_OPTION, name: 'Codex permissions', purpose: 'permission', type: 'select',
    currentValue: activeCodexPermission(opened),
    options: profiles,
  } : undefined;
  const modes = (Array.isArray(modeCatalog.data) ? modeCatalog.data : []).map(record)
    .filter(preset => text(preset.mode) && text(preset.name));
  let lastAcceptedModel = text(opened.model);
  let serviceTier = text(opened.serviceTier) || 'default';
  let reroutedModel: string | undefined;
  let settingsRevision = 0;

  const models = () =>
    modelData
      .map((value) => {
        const model = record(value);
        const efforts = (Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : []).map(record);
        const tier = serviceTierOption(model, serviceTier);
        return {
          id: text(model.model ?? model.id),
          name: text(model.displayName ?? model.model ?? model.id),
          ...(text(model.provider) ? { provider: text(model.provider) } : {}),
          thinkingLevels: efforts.map(value => text(value.reasoningEffort)).filter(Boolean),
          thinkingLabels: Object.fromEntries(efforts.flatMap(value => text(value.name) && text(value.reasoningEffort)
            ? [[text(value.reasoningEffort), text(value.name)]] : [])),
          ...(tier ? { configOptions: [tier] } : {}),
        };
      })
      .filter((value) => value.id);
  const capabilities: ExternalAgentCapabilities = {
    resume: true,
    images: true,
    files: 'paths',
    steering: true,
    modelsError,
    modelsRefresh: true,
    protocol: {
      name: 'codex-app-server',
      ...(text(record(opened.thread).cliVersion)
        ? { agentVersion: text(record(opened.thread).cliVersion) }
        : {}),
    },
    current: {
      ...(text(opened.model) ? { model: text(opened.model) } : {}),
      ...(text(opened.reasoningEffort) ? { thinking: text(opened.reasoningEffort) } : {}),
      ...(text(record(opened.collaborationMode).mode) ? { mode: text(record(opened.collaborationMode).mode) } : {}),
    },
    models: models(),
    modes: modes.map(preset => ({ id: text(preset.mode), name: text(preset.name) })),
    ...(permissionOption ? { configOptions: [permissionOption] } : {}),
  };
  let predictionsSupported = true;
  let sink: HarnessSink | undefined;
  let turnId: string | undefined;
  let dispatched = false;
  let compaction = false;
  let settled = false;
  let identity: Promise<string | undefined> = Promise.resolve(undefined);
  let identify: ((id: string | undefined) => void) | undefined;
  let interactions = new AbortController();
  let buffered: RecordValue[] = [];
  const pendingInteractions = new Map<string, AbortController>();
  let finish: ((result: Awaited<ReturnType<HarnessConnection['prompt']>>) => void) | undefined;
  let reject: ((error: Error) => void) | undefined;
  let failure: Error | undefined;
  const failures = new Set<(error: Error) => void>();
  const changed = new Set<() => void>();
  const markFailed = (error: Error) => {
    if (failure) return;
    failure = error;
    interactions.abort(error);
    identify?.(undefined);
    reject?.(error);
    for (const listener of failures) listener(error);
  };
  const items = new Map<string, Omit<ExternalItem, 'turnId'>>();
  type Counters = { input: number; output: number; cachedInput: number; cacheCreated: number };
  let cumulative: Counters | undefined = existing
    ? undefined
    : { input: 0, output: 0, cachedInput: 0, cacheCreated: 0 };
  let baseline: Counters | undefined;
  const publish = (id: string, patch: Partial<Omit<ExternalItem, 'turnId'>>) => {
    if (!id) return;
    const item = { id, kind: 'assistant' as const, text: '', ...items.get(id), ...patch };
    items.set(id, item);
    sink?.item(item);
  };
  const translate = (raw: RecordValue, complete: boolean) => {
    if (raw.type === 'userMessage') return;
    const item = codexObservedItem(raw, complete, items.get(text(raw.id)));
    if (item) publish(item.id, item);
  };
  const context = new ContextUsage();
  const activity = new Set<() => void>();
  const tasks = new Set<string>();
  const children = new Map<string, ExternalNativeActivity>();
  let latestTurn: string | undefined;
  const tokenUsage = (params: RecordValue, owner?: HarnessSink) => {
    if (!text(params.turnId)) return;
    const native = record(params.tokenUsage);
    // `last.totalTokens` is Codex's current window usage, not the session total.
    context.update(record(native.last).totalTokens, native.modelContextWindow);
    const usage = record(native.total);
    const valid = (value: unknown): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    if (!valid(usage.inputTokens) || !valid(usage.outputTokens)) return;
    if (usage.cachedInputTokens != null && !valid(usage.cachedInputTokens) ||
        usage.cacheWriteInputTokens != null && !valid(usage.cacheWriteInputTokens)) return;
    cumulative = {
      input: usage.inputTokens, output: usage.outputTokens,
      cachedInput: (usage.cachedInputTokens as number | undefined) ?? 0,
      cacheCreated: (usage.cacheWriteInputTokens as number | undefined) ?? 0,
    };
    const base = baseline;
    const difference = base && (Object.keys(cumulative) as Array<keyof Counters>)
      .every(key => cumulative![key] >= base[key]);
    owner?.usage({
      ...Object.fromEntries(Object.entries(cumulative).map(([key, value]) =>
        [key, difference ? value - base![key as keyof Counters] : value])),
      inputIncludesCache: true,
      scope: difference ? 'turn' : 'conversation',
    });
  };
  const receive = (message: RecordValue) => {
    const params = record(message.params);
    const sourceThread = text(params.threadId), child = children.get(sourceThread);
    if (message.method === 'thread/status/changed' && child) {
      const status = record(params.status).type;
      if (status === 'active') {
        tasks.add(`child:${sourceThread}`);
        children.set(sourceThread, { ...child, state: 'running' });
      } else if (status === 'idle' || status === 'notLoaded' || status === 'systemError') {
        tasks.delete(`child:${sourceThread}`);
        if (child.state === 'running' || child.state === 'starting')
          children.set(sourceThread, { ...child, state: status === 'systemError' ? 'failed' : 'idle' });
      }
      for (const listener of activity) listener();
    }
    if ((sourceThread === sessionId || child) && (message.method === 'item/started' || message.method === 'item/completed')) {
      const item = record(params.item);
      const sender = text(item.senderThreadId);
      if (sender === sourceThread) for (const entry of codexChildActivity(item)) {
        if (entry.id === sessionId) continue;
        const previous = children.get(entry.id);
        // Operations such as list or wait may report the same child from a
        // different caller. The spawning edge is the parent relationship.
        if (!previous && item.tool !== 'spawnAgent') continue;
        const next = { ...previous, ...entry, parentId: previous?.parentId ?? sender,
          state: entry.state === 'unknown' ? previous?.state ?? entry.state : entry.state };
        children.set(entry.id, next);
        if (next.state === 'running' || next.state === 'starting') tasks.add(`child:${entry.id}`);
        else tasks.delete(`child:${entry.id}`);
        for (const listener of activity) listener();
      }
    }
    if (params.threadId !== sessionId) return;
    if (message.method === 'thread/settings/updated') {
      const settings = record(params.threadSettings);
      const model = text(settings.model);
      if (!model) return;
      capabilities.current = {
        model,
        thinking: text(settings.effort) || undefined,
        mode: text(record(settings.collaborationMode).mode) || undefined,
      };
      lastAcceptedModel = model;
      serviceTier = text(settings.serviceTier) || 'default';
      capabilities.models = models();
      if (permissionOption) permissionOption.currentValue = activeCodexPermission(settings);
      settingsRevision++;
      for (const listener of changed) listener();
      if (sink && turnId && !settled && !reroutedModel) sink.execution?.(describeTurnExecution(capabilities));
      return;
    }
    if (message.method === 'item/started' || message.method === 'item/completed') {
      const item = record(params.item), id = text(item.id);
      if (item.type === 'commandExecution' && id) {
        if (item.status === 'inProgress') tasks.add(`command:${id}`);
        else if (['completed', 'failed', 'declined'].includes(text(item.status))) tasks.delete(`command:${id}`);
      }
      for (const listener of activity) listener();
    }
    if (!sink || !dispatched || settled) {
      if (!sink && message.method === 'thread/tokenUsage/updated' &&
          (!latestTurn || params.turnId === latestTurn)) tokenUsage(params);
      return;
    }
    if (message.method === 'serverRequest/resolved') {
      pendingInteractions
        .get(String(params.requestId))
        ?.abort(new Error('Codex withdrew the native request'));
      return;
    }
    // Prompt receipts identify the turn. Manual compaction instead reports its
    // identity through the native context-compaction item lifecycle.
    const compactTurn = message.method === 'turn/started' ? text(record(params.turn).id) :
      ['item/started', 'item/completed'].includes(text(message.method)) && record(params.item).type === 'contextCompaction' ? text(params.turnId) : '';
    if (compaction && !turnId && compactTurn && compactTurn !== latestTurn) {
      turnId = compactTurn;
      latestTurn = turnId;
      sink.started?.(turnId);
      identify?.(turnId);
      const early = buffered;
      buffered = [];
      for (const pending of early) receive(pending);
      if (stopRequested && !settled)
        void peer.request('turn/interrupt', { threadId: sessionId, turnId }).catch(markFailed);
    }
    // Only the response to our turn/start establishes prompt ownership. Notifications and
    // callbacks can arrive before that response, including delayed previous turns.
    if (!turnId) {
      buffered.push(message);
      return;
    }
    const nestedId = text(record(params.turn).id);
    const eventTurn = text(params.turnId) || nestedId;
    if (eventTurn !== turnId || (nestedId && nestedId !== turnId)) return;
    const method = text(message.method);
    if (method === 'model/rerouted' && text(params.toModel)) {
      reroutedModel = text(params.toModel);
      sink.execution?.(describeTurnExecution(capabilities, { model: reroutedModel }));
    }
    if (method === 'turn/plan/updated') {
      const plan = observedPlan('plan', params.plan, 'step', params.explanation);
      if (plan) publish(plan.id, plan);
    }
    if (method === 'item/started' || method === 'item/completed')
      translate(record(params.item), method === 'item/completed');
    if (
      method === 'item/agentMessage/delta' || method === 'item/plan/delta' ||
      method === 'item/reasoning/summaryTextDelta' ||
      method === 'item/reasoning/textDelta'
    ) {
      const id = text(params.itemId);
      publish(id, {
        kind: method === 'item/plan/delta' ? 'plan' : method === 'item/agentMessage/delta' ? 'assistant' : 'reasoning',
        responseId: id,
        text: (items.get(id)?.text ?? '') + text(params.delta),
      });
    }
    if (method === 'item/commandExecution/outputDelta') {
      const id = text(params.itemId);
      const tool = items.get(id)?.tool;
      if (tool) publish(id, { tool: { ...tool, output: text(tool.output) + text(params.delta) } });
    }
    if (method === 'thread/tokenUsage/updated') tokenUsage(params, sink);
    if (method === 'turn/completed') {
      const turn = record(params.turn);
      finish?.({
        status:
          turn.status === 'completed'
            ? 'completed'
            : turn.status === 'interrupted'
              ? 'cancelled'
              : 'failed',
        nativeId: text(turn.id),
        error: text(record(turn.error).message) || undefined,
      });
    }
  };
  stopEarly();
  peer.onMessage(receive);
  for (const event of early) receive(event);
  peer.onExit(markFailed);
  peer.onRequest(async (message) => {
    const params = record(message.params);
    const owner = sink;
    const controller = new AbortController();
    const signal = AbortSignal.any([interactions.signal, controller.signal]);
    if (!owner || !dispatched || settled || params.threadId !== sessionId)
      throw new Error('Codex interaction has no active conversation');
    const requestId = String(message.id);
    if (pendingInteractions.has(requestId))
      throw new Error('Codex repeated an active request identity');
    pendingInteractions.set(requestId, controller);
    try {
      const method = text(message.method);
      const nativeTurn = await identity;
      if (
        !nativeTurn ||
        params.turnId !== nativeTurn ||
        sink !== owner ||
        settled ||
        signal.aborted
      ) {
        if (method === 'mcpServer/elicitation/request')
          return { action: 'cancel', content: null, _meta: null };
        throw new Error('Codex interaction belongs to an inactive turn');
      }
      if (method === 'mcpServer/elicitation/request') {
        const form = ['form', 'openai/form', 'openaiForm'].includes(text(params.mode))
          ? formInteraction(JSON.stringify([sessionId, nativeTurn, requestId]), {
              ...params,
              mode: 'form',
            })
          : undefined;
        if (!form) return { action: 'decline', content: null, _meta: null };
        const answer = await owner
          .interaction(
            { ...form.request, title: text(params.serverName) || form.request.title },
            signal,
          )
          .catch((error) => {
            if (signal.aborted) return { cancelled: true } as ExternalInteractionResponse;
            throw error;
          });
        const response = form.reply(
          signal.aborted || sink !== owner || settled ? { cancelled: true } : answer,
        );
        return {
          ...response,
          content: 'content' in response ? response.content : null,
          _meta: null,
        };
      }
      if (method === 'item/tool/requestUserInput') {
        const questions = (Array.isArray(params.questions) ? params.questions : []).map((value) => {
          const q = record(value);
          return {
            id: text(q.id),
            question: text(q.question),
            options: (Array.isArray(q.options) ? q.options : []).map((value) => ({
              label: text(record(value).label),
              description: text(record(value).description),
            })),
          };
        });
        const answer = await owner
          .interaction(
            {
              id: JSON.stringify([sessionId, nativeTurn, String(message.id)]),
              kind: 'question',
              title: 'Codex',
              questions,
              options: [],
            },
            signal,
          )
          .catch((error) => {
            if (signal.aborted) return { cancelled: true } as ExternalInteractionResponse;
            throw error;
          });
        if (answer.cancelled || signal.aborted || sink !== owner || settled) return { answers: {} };
        return {
          answers: Object.fromEntries(
            Object.entries(answer.answers ?? {}).map(([id, answers]) => [id, { answers }]),
          ),
        };
      }
      if (method === 'item/permissions/requestApproval') {
        // Grant only the exact native overlay displayed to the user, for this
        // turn. Empty permissions is the typed denial (not a command decision).
        const requested = record(params.permissions);
        if (Object.keys(requested).some((key) => key !== 'network' && key !== 'fileSystem'))
          return { permissions: {}, scope: 'turn', strictAutoReview: true };
        const permissions: { network?: RecordValue; fileSystem?: RecordValue } = {};
        for (const key of ['network', 'fileSystem'] as const) {
          if (requested[key] == null) continue;
          const value = record(requested[key]);
          if (!Object.keys(value).length)
            return { permissions: {}, scope: 'turn', strictAutoReview: true };
          permissions[key] = value;
        }
        const answer = await owner
          .interaction(
            {
              id: JSON.stringify([sessionId, nativeTurn, requestId]),
              kind: 'permission',
              title: text(params.reason) || 'Codex requests additional permissions for this turn',
              detail: JSON.stringify({ cwd: params.cwd, permissions }, null, 2),
              options: [
                { id: 'grant', label: 'Grant the displayed permissions for this turn', decision: 'allow_once' },
                { id: 'deny', label: 'Deny', decision: 'deny' },
              ],
            },
            signal,
          )
          .catch((error) => {
            if (signal.aborted) return { cancelled: true } as ExternalInteractionResponse;
            throw error;
          });
        return {
          permissions:
            !answer.cancelled &&
            !signal.aborted &&
            sink === owner &&
            !settled &&
            answer.optionId === 'grant'
              ? permissions
              : {},
          scope: 'turn',
          strictAutoReview: true,
        };
      }
      if (
        method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval'
      ) {
        const allowed: unknown[] = Array.isArray(params.availableDecisions)
          ? params.availableDecisions
          : ['accept', 'acceptForSession', 'decline', 'cancel'];
        const decisions = allowed.map(approvalOption);
        if (!decisions.length) throw new Error('Codex supplied no approval decisions');
        const itemId = text(params.itemId) || String(message.id);
        const preview: Omit<ExternalItem, 'turnId'> = items.get(itemId) ?? {
          id: itemId, kind: 'tool', text: '',
          tool: { name: method === 'item/commandExecution/requestApproval' ? 'commandExecution' : 'fileChange', input: params, status: 'running' },
        };
        const answer = await owner
          .interaction(
            {
              id: JSON.stringify([sessionId, nativeTurn, String(message.id)]),
              kind: 'permission',
              title: text(params.reason) || text(params.command) || 'Codex requests permission',
              ...(preview.tool ? { preview: { tool: preview.tool, ...(preview.blocks ? { blocks: preview.blocks } : {}) } } : {}),
              detail: JSON.stringify(
                {
                  cwd: params.cwd,
                  command: params.command,
                  commandActions: params.commandActions,
                  additionalPermissions: params.additionalPermissions,
                  networkApprovalContext: params.networkApprovalContext,
                  proposedExecpolicyAmendment: params.proposedExecpolicyAmendment,
                  proposedNetworkPolicyAmendments: params.proposedNetworkPolicyAmendments,
                },
                null,
                2,
              ),
              options: decisions,
            },
            signal,
          )
          .catch((error) => {
            if (signal.aborted) return { cancelled: true } as ExternalInteractionResponse;
            throw error;
          });
        if (answer.cancelled || signal.aborted || sink !== owner || settled)
          return { decision: 'cancel' };
        const selected = decisions.findIndex(value => value.id === answer.optionId);
        if (selected < 0) throw new Error('Unsupported Codex approval response');
        return { decision: allowed[selected] };
      }
      throw new Error(`Codex callback is not supported: ${method}`);
    } finally {
      if (pendingInteractions.get(requestId) === controller) pendingInteractions.delete(requestId);
    }
  });
  return {
    sessionId,
    capabilities,
    async editHistory(cut, committing) {
      const { thread } = await peer.request('thread/read', { threadId: sessionId, includeTurns: false });
      if (record(record(thread).status).type === 'active' || sink || tasks.size)
        throw new ExternalAgentError('native_session_busy', 'Wait for Codex to finish before editing a message', 409);
      const readTurns = async (cursor?: string, limit?: number) => {
        const { data, nextCursor } = await peer.request('thread/turns/list', { threadId: sessionId, cursor, limit,
          sortDirection: 'desc', itemsView: 'notLoaded' });
        if (!Array.isArray(data)) throw new Error('Codex did not return its current history');
        return { ids: data.map(turn => text(record(turn).id)), nextCursor: text(nextCursor) || undefined };
      };
      const newest = async () => (await readTurns(undefined, 1)).ids[0] ?? null;
      const latest = await newest();
      if (latest === cut.keptTurnId) { committing(); return; }
      if (latest !== cut.latestTurnId)
        throw new ExternalAgentError('native_history_changed', 'The original Codex conversation changed. Refresh it before editing.', 409);
      let found = false, retained: string | null = null;
      history: for await (const page of nativePages(undefined, readTurns)) {
        for (const id of page.ids) {
          if (found) { retained = id; break history; }
          found = id === cut.beforeTurnId;
        }
      }
      if (!found || retained !== cut.keptTurnId)
        throw new ExternalAgentError('native_history_changed', 'The original Codex history no longer matches this message. Refresh it before editing.', 409);
      committing();
      try {
        const result = await peer.request('thread/revert', { threadId: sessionId, beforeTurnId: cut.beforeTurnId });
        if (record(result.thread).id !== sessionId) throw new Error('Codex returned a different thread');
      } catch (error) {
        if (error instanceof HarnessProtocolError && (error.code === -32601 || error.message === 'thread/revert only supports paginated threads'))
          throw new ExternalAgentError('native_revert_unsupported', 'This Codex conversation does not support in-place editing', 409);
        // After a lost response, read evidence before allowing another input.
        const observed = await newest().catch(() => undefined);
        if (observed !== cut.keptTurnId) {
          if (observed === latest && error instanceof HarnessProtocolError && error.code !== 'request_timeout')
            throw new ExternalAgentError('native_edit_rejected', error.message, 409);
          throw error;
        }
      }
      if (await newest() !== cut.keptTurnId) throw new Error('Codex did not confirm the requested history boundary');
      context.update();
    },
    async suggestNextInput(nativeTurnId, signal) {
      if (!predictionsSupported) return { kind: 'unsupported' };
      const result = await requestCodexPrediction(peer, sessionId, nativeTurnId, signal);
      if (result.kind === 'unsupported') predictionsSupported = false;
      return result;
    },
    get contextUsage() { return context.value; },
    onContextUsage: context.subscribe,
    get backgroundTasks() { return tasks.size; },
    get nativeActivity() { return [...children.values()]; },
    onActivity(listener) { activity.add(listener); return () => { activity.delete(listener); }; },
    get failure() {
      return failure;
    },
    onFailure(listener) {
      failures.add(listener);
      if (failure) queueMicrotask(() => listener(failure!));
      return () => {
        failures.delete(listener);
      };
    },
    onCapabilities(listener) {
      changed.add(listener);
      return () => {
        changed.delete(listener);
      };
    },
    async refreshCapabilities() {
      if (failure) throw failure;
      await loadModels();
      capabilities.models = models();
      capabilities.modelsError = modelsError;
      for (const listener of changed) listener();
    },
    async prompt(input: HarnessInput, next: HarnessSink) {
      if (failure) throw failure;
      if (sink) throw new Error('Codex turn already active');
      if (input.control === 'compact' && tasks.size)
        throw new Error('Wait for Codex background tasks to finish before compacting');
      const { [CODEX_SERVICE_TIER_OPTION]: requestedTier, ...config } = input.config ?? {};
      const selected = dedicatedOptions({ ...input, config }, 'Codex', capabilities.modes);
      compaction = input.control === 'compact';
      const permission = input.permissionProfile;
      if (permission !== undefined && !profiles.some(profile => profile.value === permission))
        throw new Error('This Codex execution Host does not offer the selected permission profile');
      const preset = selected.mode ? modes.find(mode => mode.mode === selected.mode) : undefined;
      const modeModel = selected.model ?? (text(preset?.model) || capabilities.current?.model || lastAcceptedModel);
      let turnTier: string | undefined;
      if (requestedTier !== undefined) {
        const tier = capabilities.models.find(model => model.id === modeModel)?.configOptions?.find(option => option.id === CODEX_SERVICE_TIER_OPTION);
        turnTier = tier?.type === 'boolean' ? ({ true: 'fast', false: 'default' } as Record<string, string>)[requestedTier] : requestedTier;
        if (!tier?.options.some(option => option.value === turnTier)) throw new Error('This Codex model does not offer the selected service tier');
      }
      if (preset && !modeModel) throw new Error('Codex did not report a model for this collaboration mode');
      const collaborationMode = preset ? {
        mode: preset.mode,
        // Codex reads model and effort from this object in preference to the outer fields.
        settings: {
          model: modeModel,
          reasoning_effort: selected.thinking ?? (text(preset.reasoning_effort) ||
            (modeModel === capabilities.current?.model ? capabilities.current?.thinking : undefined) || null),
          developer_instructions: null,
        },
      } : undefined;
      sink = next;
      items.clear();
      baseline = cumulative;
      stopRequested = false;
      dispatched = false;
      settled = false;
      reroutedModel = undefined;
      buffered = [];
      interactions = new AbortController();
      identity = new Promise((resolve) => {
        identify = resolve;
      });
      try {
        const completion = new Promise<Awaited<ReturnType<HarnessConnection['prompt']>>>(
          (resolve, fail) => {
            finish = (value) => {
              settled = true;
              interactions.abort(new Error('The Codex turn settled'));
              resolve(value);
            };
            reject = fail;
          },
        );
        void completion.catch(() => {});
        await next.beforeDispatch?.();
        if (failure) throw failure;
        if (stopRequested) return { status: 'cancelled' };
        const beforeStart = settingsRevision;
        dispatched = true;
        if (compaction) {
          const response = await peer.request('thread/compact/start', { threadId: sessionId }).catch(error => {
            if (error instanceof HarnessProtocolError && (error.code === -32601 || error.code === -32602))
              return { rejected: error.message };
            throw error;
          });
          if (typeof response.rejected === 'string') return { status: 'failed', error: response.rejected };
          return await completion;
        }
        const result = await peer.request('turn/start', {
          threadId: sessionId,
          ...(turnTier === undefined ? {} : { serviceTierForTurn: turnTier }),
          ...(permission === undefined ? {} : { permissions: permission }),
          input: [
            { type: 'text', text: fileInputText(input) },
            ...(input.images ?? []).map((image) => ({
              type: 'image',
              url: `data:${image.mimeType};base64,${image.data}`,
            })),
          ],
          ...(collaborationMode ? { collaborationMode } : {
            ...(selected.model ? { model: selected.model } : {}),
            ...(selected.thinking ? { effort: selected.thinking } : {}),
          }),
        });
        turnId = text(record(result.turn).id);
        if (!turnId) {
          const error = new Error(
            'Codex did not identify the accepted turn; review native history before retrying',
          );
          markFailed(error);
          throw error;
        }
        latestTurn = turnId;
        if (settingsRevision === beforeStart) {
          const current = { ...capabilities.current };
          const requestedModel = collaborationMode?.settings.model ?? selected.model;
          if (requestedModel && requestedModel !== current.model) {
            delete current.model;
            delete current.thinking;
          }
          if (collaborationMode || selected.thinking && selected.thinking !== current.thinking) delete current.thinking;
          if (selected.mode && selected.mode !== current.mode) delete current.mode;
          if (text(result.model)) current.model = text(result.model);
          if (text(result.reasoningEffort)) current.thinking = text(result.reasoningEffort);
          if (text(record(result.collaborationMode).mode)) current.mode = text(record(result.collaborationMode).mode);
          if (permissionOption && permission !== undefined)
            permissionOption.currentValue = activeCodexPermission(result) ?? (permissionOption.currentValue === permission ? permission : undefined);
          lastAcceptedModel = current.model || requestedModel || lastAcceptedModel;
          capabilities.current = current;
          for (const listener of changed) listener();
        }
        next.started?.(turnId);
        next.execution?.(describeTurnExecution(capabilities));
        identify?.(turnId);
        for (const message of buffered) receive(message);
        buffered = [];
        if (stopRequested && turnId && !settled)
          await peer.request('turn/interrupt', { threadId: sessionId, turnId });
        return await completion;
      } finally {
        identify?.(undefined);
        identify = undefined;
        interactions.abort(new Error('The Codex turn ended'));
        buffered = [];
        dispatched = false;
        compaction = false;
        sink = undefined;
        finish = undefined;
        reject = undefined;
        turnId = undefined;
      }
    },
    async steer(input, options) {
      if (failure) throw failure;
      assertSteeringContent(input);
      const owner = sink, expected = turnId;
      if (!owner || !expected || !dispatched || settled || stopRequested || compaction ||
          (options.expectedNativeId && options.expectedNativeId !== expected))
        throw new HarnessSteeringRejected('The selected Codex turn is no longer accepting supplements');
      await options.beforeDispatch(expected);
      if (failure) throw failure;
      if (sink !== owner || turnId !== expected || settled || stopRequested)
        throw new HarnessSteeringRejected('The selected Codex turn ended before supplement delivery');
      let accepted: RecordValue;
      try {
        accepted = await peer.request('turn/steer', {
          threadId: sessionId,
          expectedTurnId: expected,
          input: [
            { type: 'text', text: fileInputText(input) },
            ...(input.images ?? []).map(image => ({
              type: 'image', url: `data:${image.mimeType};base64,${image.data}`,
            })),
          ],
        });
      } catch (error) {
        // These JSON-RPC errors reject validation/dispatch, not a lost receipt.
        // Server/internal errors are uncertain and must never trigger a replay.
        if (error instanceof HarnessProtocolError &&
            [-32600, -32601, -32602].includes(Number(error.code))) {
          if (error.code === -32601) {
            capabilities.steering = false;
            for (const listener of changed) listener();
          }
          throw new HarnessSteeringRejected(error.message);
        }
        throw error;
      }
      if (accepted.turnId !== expected) {
        const error = new Error('Codex did not confirm the original steering turn; review native history before retrying');
        markFailed(error);
        throw error;
      }
      // Completion may have raced the response. The fixed native ID still
      // proves association with that original turn, not its successor.
      return { inputId: options.inputId, disposition: 'appended', nativeId: expected };
    },
    async stop() {
      stopRequested = true;
      interactions.abort(new Error('The Codex interaction was cancelled'));
      if (failure) throw failure;
      if (turnId && !settled) await peer.request('turn/interrupt', { threadId: sessionId, turnId });
    },
    close: () => peer.close(),
  };
}
