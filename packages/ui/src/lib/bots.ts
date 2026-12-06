import type { BotMemoryOwner, BotCreateInput, BotUpdateInput, BotModelSelection, BotReadyEntry, BotMemoryItem, BotConversationMemorySettings } from '@varin/application-client';
import { createScheduledTasksHttpAPI, getRuntimeEndpointGeneration, subscribeRuntimeEndpointWillChange } from '@varin/application-client';
import { create } from 'zustand';
import { getRegisteredRuntimeAPIs } from '@/lib/runtime-api/registry';
import { selectActiveWorkbenchProfile } from '@/lib/extensions/workbench-shell-transition';
import { VARIN_WORKBENCH_BOT_PROFILE_ID } from '@varin/extension-contract';
import { useUIStore } from '@/stores/useUIStore';
import { useThreadDraftStore } from '@/stores/useThreadDraftStore';
import { useThreadStore } from '@/stores/useThreadStore';

export type { BotModelSelection, BotSummary, BotWorkItem, BotReadyEntry, BotSession, BotMemoryItem } from '@varin/application-client';
const api = () => { const bots = getRegisteredRuntimeAPIs()?.bots; if (!bots) throw new Error('Bot service is unavailable'); return bots; };
const schedules = createScheduledTasksHttpAPI();
export const listBots = (signal?: AbortSignal) => api().list(signal);
export const ensurePrimaryBot = (signal?: AbortSignal) => api().primary(signal);
export const getBot = (id: string, signal?: AbortSignal) => api().get(id, signal);
export const createBot = (input: BotCreateInput = {}) => api().create(input);
export const updateBot = (id: string, patch: BotUpdateInput) => api().update(id, patch);
export const archiveBot = (id: string) => api().archive(id);
export const deleteBot = (id: string) => api().remove(id);
export const changeBotState = (id: string, action: 'sleep' | 'wake' | 'restore' | 'retry') => api().changeState(id, action);
export const listBotMemory = (id: string, signal?: AbortSignal, includeInactive?: boolean, owner?: BotMemoryOwner) => api().memory.list(id, signal, includeInactive, owner);
export const readBotMemoryHistory = (id: string, memoryId: number, signal?: AbortSignal, owner?: BotMemoryOwner) => api().memory.history(id, memoryId, signal, owner);
export const readBotMemorySource = (id: string, memoryId: number, signal?: AbortSignal, owner?: BotMemoryOwner) => api().memory.source(id, memoryId, signal, owner);
export const updateBotMemory = (id: string, item: BotMemoryItem, action: 'correct' | 'forget' | 'archive', content?: string, owner?: BotMemoryOwner) => api().memory.update(id, item, action, content, owner);
export const readBotMemoryReport = async (id: string, owner: BotMemoryOwner, signal?: AbortSignal) => api().memory.report?.(id, owner, signal);
export const readBotConversationMemory = async (id: string, threadId: string, signal?: AbortSignal) => {
  const read = api().sessions.memory;
  if (!read) throw new Error('Conversation memory settings are unavailable');
  return read(id, threadId, signal);
};
export const updateBotConversationMemory = async (id: string, threadId: string, settings: BotConversationMemorySettings) => {
  const update = api().sessions.setMemory;
  if (!update) throw new Error('Conversation memory settings are unavailable');
  return update(id, threadId, settings);
};
export const restoreBotMemory = (id: string, current: BotMemoryItem, previous?: BotMemoryItem, owner?: BotMemoryOwner) => { const action = api().memory.restore; if (!action) throw new Error('Memory restore unavailable'); return action(id, current, previous, owner); };
export const resolveBotMemoryConflict = (id: string, item: BotMemoryItem, resolution: 'accept' | 'keep', owner?: BotMemoryOwner) => {
  const action = api().memory.resolveConflict;
  if (!action) throw new Error('Memory conflict resolution unavailable');
  return action(id, item, resolution, owner);
};
export const clearBotMemoryHistory = (id: string, ids: number[], owner?: BotMemoryOwner) => { const action = api().memory.clearHistory; if (!action) throw new Error('Memory history cleanup unavailable'); return action(id, ids, owner); };
export const listBotWork = (id: string, signal?: AbortSignal) => api().work(id, signal);
export const listBotSessions = (id: string, signal?: AbortSignal) => api().sessions.list(id, signal);
export const recentBotSession = (id: string, signal?: AbortSignal) => api().sessions.recent(id, signal);
export function selectBotDraft(botId: string): string {
  const { drafts } = useThreadDraftStore.getState();
  const store = useThreadStore.getState();
  const keys = Object.keys(drafts).reverse();
  if (store.selectedDraftKey) keys.unshift(store.selectedDraftKey);
  return keys.find(key => drafts[key]?.botId === botId && store.selectDraft(key)) ?? store.openDraft({ botId });
}
export const createBotSession = (id: string, options?: Parameters<ReturnType<typeof api>['sessions']['create']>[1]) => api().sessions.create(id, options);
export const listBotMatters = (id: string, signal?: AbortSignal) => api().matters.list(id, signal);
// Panel reads report a missing service as a failed read rather than throwing inside an effect.
export const readBotActivity = async (id: string, page?: { before?: number; limit?: number }, signal?: AbortSignal) => api().activity(id, page, signal);
export const readBotPresence = async (id: string, signal?: AbortSignal) => api().presence(id, signal);
/** The Bot's Calendar tasks live under its `bot:<id>` asset namespace (docs/bot.md). */
export const listBotSchedules = (id: string, signal?: AbortSignal) => schedules.list(`bot:${id}`, signal);

/**
 * Where the user left the Bot when they opened its delegated work in the ordinary workbench.
 * Only presentation state: the back control returns to this conversation and reading position.
 */
export interface BotReturnPoint {
  botId: string;
  botName: string;
  session: BotReadyEntry | null;
  sessionTitle: string;
  workThreadId: string;
  workBranchId?: string;
  draftKey?: string;
  /** The panel row the user left from, lit again on return. */
  focus?: { tab: 'overview' | 'activity' | 'memory' | 'schedule'; id: string; occurrenceId?: string };
}
/** `returned` is the point the user just came back through, until the Bot shell has shown it. */
export const useBotReturn = create<{ point: BotReturnPoint | null; returned: BotReturnPoint | null }>(() => ({ point: null, returned: null }));
subscribeRuntimeEndpointWillChange(() => useBotReturn.setState({ point: null, returned: null }));

/** View selection only. Identities are always returned by the Host. */
export const useBotNavigation = create<{ botId: string | null; entry: BotReadyEntry | null; model: BotModelSelection | null; archived?: boolean }>(() => ({ botId: null, entry: null, model: null }));
subscribeRuntimeEndpointWillChange(() => useBotNavigation.setState({ botId: null, entry: null, model: null }));
export const sameBotEntry = (a: BotReadyEntry | null | undefined, b: BotReadyEntry | null | undefined) => Boolean(a && b && a.threadId === b.threadId && a.branchId === b.branchId);
const botNavigationFence = () => {
  const generation = getRuntimeEndpointGeneration();
  const surface = useUIStore.getState().mainSurfaceSelectionRevision;
  const isCurrent = () => generation === getRuntimeEndpointGeneration() && surface === useUIStore.getState().mainSurfaceSelectionRevision;
  return { isCurrent, beforeCommit: async () => {
    if (!isCurrent()) throw new Error('Conversation navigation was superseded');
  } };
};
export const openBotConversation = async (botId: string, entry: BotReadyEntry, model: BotModelSelection | null = null, archived?: boolean): Promise<void> => {
  // Bot work has a separate presentation selection; ordinary Thread navigation remains intact.
  useBotNavigation.setState({ botId, entry, model, archived });
  // Navigation reveals its target even when the user selects the current conversation again.
  useUIStore.getState().closeMainSurfaces();
};
export const openBotEntryFor = async (botId: string): Promise<void> => {
  const navigation = botNavigationFence();
  const [bot, recent] = await Promise.all([getBot(botId), recentBotSession(botId)]);
  if (!navigation.isCurrent()) return;
  if (!bot) throw new Error('Bot is unavailable');
  await selectActiveWorkbenchProfile(VARIN_WORKBENCH_BOT_PROFILE_ID, undefined, { enableShell: true, beforeCommit: navigation.beforeCommit });
  if (!navigation.isCurrent()) return;
  useUIStore.getState().setSettingsDialogOpen(false);
  if (recent) {
    await openBotConversation(bot.id, recent.entry, recent.model, bot.archived);
    return;
  }
  useBotNavigation.setState({ botId, entry: null, model: null, archived: bot.archived });
  if (!bot.archived && (bot.activity?.state ?? 'awake') === 'awake') selectBotDraft(botId);
  useUIStore.getState().closeMainSurfaces();
};
/** Open delegated work in the ordinary workbench and remember the Bot conversation to return to. */
export const openBotWorkInWorkbench = async (point: BotReturnPoint, work: BotReadyEntry): Promise<void> => {
  useBotReturn.setState({ point });
  const { openThreadFromNavigation } = await import('@/lib/agent-runtime/threadNavigation');
  await openThreadFromNavigation(work);
};
/** Return from delegated work to the Bot conversation that dispatched it. */
export const returnToBot = async (point: BotReturnPoint): Promise<void> => {
  const navigation = botNavigationFence();
  await selectActiveWorkbenchProfile(VARIN_WORKBENCH_BOT_PROFILE_ID, undefined, { enableShell: true, beforeCommit: navigation.beforeCommit });
  if (!navigation.isCurrent()) return;
  useUIStore.getState().setSettingsDialogOpen(false);
  if (point.session) {
    await openBotConversation(point.botId, point.session);
  } else {
    useBotNavigation.setState({ botId: point.botId, entry: null, model: null, archived: undefined });
    useUIStore.getState().closeMainSurfaces();
  }
  useBotReturn.setState({ point: null, returned: point });
};
