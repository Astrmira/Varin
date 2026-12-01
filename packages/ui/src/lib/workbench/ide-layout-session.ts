import { getHostSessionResource, registerRuntimeEndpointSwitchBlocker, type ExtensionsAPI } from '@varin/application-client';
import {
  VARIN_CORE_SERVICE_VERSION,
  VARIN_WORKBENCH_IDE_PROFILE_ID,
  VARIN_WORKBENCH_LAYOUT_SERVICE_ID,
  type JsonObject,
  type JsonValue,
} from '@varin/extension-contract';
import {
  DEFAULT_IDE_WORKBENCH_LAYOUT,
  parseIdeWorkbenchLayout,
  type IdeWorkbenchLayoutState,
  type VarinIdeLayoutDocument,
} from './ide-layout';

const WRITE_COALESCE_MS = 250;
const sessionKey = Symbol('IDE layout');

type Provider = { id: string; signature: string; api: Pick<ExtensionsAPI, 'invokeService'> };
type Entry = {
  state: IdeWorkbenchLayoutState;
  savedDocument: VarinIdeLayoutDocument;
  provider: Provider | null;
  write?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
};

const defaultDocument = (): VarinIdeLayoutDocument => structuredClone(DEFAULT_IDE_WORKBENCH_LAYOUT);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function parseSnapshot(value: JsonValue) {
  if (!isObject(value) || value.authoritative !== true || !isObject(value.document)
    || typeof value.exists !== 'boolean'
    || (value.storageState !== 'missing' && value.storageState !== 'ready' && value.storageState !== 'stale')
    || typeof value.document.revision !== 'number' || !Number.isSafeInteger(value.document.revision)
    || typeof value.document.schemaVersion !== 'number' || typeof value.document.updatedAt !== 'string') {
    throw new Error('Workbench layout service returned an invalid snapshot');
  }
  return { exists: value.exists, data: value.document.data, revision: value.document.revision };
}

function createIdeWorkbenchLayoutSession(signal: AbortSignal) {
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  const emit = () => { for (const listener of listeners) listener(); };

  const entryFor = (workspaceId: string): Entry => {
    const previous = entries.get(workspaceId);
    if (previous) return previous;
    const savedDocument = defaultDocument();
    const entry: Entry = {
      provider: null,
      savedDocument,
      state: { document: savedDocument, dirty: false, errorMessage: null, profileId: VARIN_WORKBENCH_IDE_PROFILE_ID,
        providerId: null, revision: 0, status: 'loading', workspaceId },
    };
    entries.set(workspaceId, entry);
    return entry;
  };

  const publish = (entry: Entry, patch: Partial<IdeWorkbenchLayoutState>) => {
    entry.state = { ...entry.state, ...patch };
    emit();
  };

  const invoke = async (provider: Provider, method: 'read' | 'write', input: JsonObject) => {
    signal.throwIfAborted();
    const value = await provider.api.invokeService({ args: [input], method, providerId: provider.id,
      serviceId: VARIN_WORKBENCH_LAYOUT_SERVICE_ID, version: VARIN_CORE_SERVICE_VERSION }, signal);
    signal.throwIfAborted();
    return parseSnapshot(value);
  };

  const read = async (entry: Entry, provider: Provider) => {
    const { profileId, workspaceId } = entry.state;
    publish(entry, { status: 'loading', errorMessage: null });
    const loading = entry.state;
    try {
      const snapshot = await invoke(provider, 'read', { profileId, workspaceId });
      if (entry.state !== loading || entry.provider !== provider) return;
      const empty = !isObject(snapshot.data) || Object.keys(snapshot.data).length === 0;
      try {
        const document = snapshot.exists && !empty ? parseIdeWorkbenchLayout(snapshot.data) : defaultDocument();
        entry.savedDocument = document;
        publish(entry, { document, revision: snapshot.exists ? snapshot.revision : 0,
          status: !snapshot.exists ? 'missing' : empty ? 'empty' : 'ready' });
      } catch (error) {
        publish(entry, { status: 'malformed', revision: snapshot.revision, errorMessage: errorText(error) });
      }
    } catch (error) {
      if (!signal.aborted && entry.state === loading && entry.provider === provider) {
        publish(entry, { status: 'failure', errorMessage: errorText(error) });
      }
    }
  };

  const stopTimer = (entry: Entry) => {
    clearTimeout(entry.timer);
    delete entry.timer;
  };

  const write = (entry: Entry): Promise<void> => {
    if (entry.write) return entry.write;
    if (!entry.state.dirty) return Promise.resolve();
    const selected = entry.state;
    const provider = entry.provider;
    const work = (async () => {
      if (!provider) throw new Error('Workbench layout provider is unavailable');
      const stored = await invoke(provider, 'write', { document: selected.document as unknown as JsonObject,
        expectedRevision: selected.revision, profileId: selected.profileId, workspaceId: selected.workspaceId });
      if (!stored.exists) throw new Error('Workbench layout service did not save the document');
      const document = parseIdeWorkbenchLayout(stored.data);
      entry.savedDocument = document;
      // Edits that arrived while this write was in flight start from its accepted revision.
      const newerEdit = entry.state.document !== selected.document;
      publish(entry, { document: newerEdit ? entry.state.document : document, dirty: newerEdit,
        revision: stored.revision, status: 'ready', errorMessage: entry.provider ? null : 'Workbench layout provider is unavailable' });
    })().catch(error => {
      if (!signal.aborted && entry.state.dirty) publish(entry, { errorMessage: errorText(error) });
      throw error;
    }).finally(() => { delete entry.write; });
    entry.write = work;
    return work;
  };

  const flushEntry = async (entry: Entry) => {
    stopTimer(entry);
    while (entry.state.dirty) {
      await write(entry);
      stopTimer(entry);
    }
  };

  const schedule = (entry: Entry) => {
    stopTimer(entry);
    entry.timer = setTimeout(() => { void flushEntry(entry).catch(() => undefined); }, WRITE_COALESCE_MS);
  };

  signal.addEventListener('abort', () => {
    for (const entry of entries.values()) stopTimer(entry);
    entries.clear();
    listeners.clear();
  }, { once: true });

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    peek(workspaceId: string | undefined): IdeWorkbenchLayoutState | undefined {
      return workspaceId && !signal.aborted ? entryFor(workspaceId).state : undefined;
    },
    setProvider(workspaceId: string, provider: Provider | null, authoritative: boolean) {
      if (signal.aborted) return;
      const entry = entryFor(workspaceId);
      if (entry.provider?.signature === provider?.signature && entry.provider?.api === provider?.api
        && (provider !== null || entry.state.status === (authoritative ? 'failure' : 'loading'))) return;
      entry.provider = provider;
      if (entry.state.dirty) {
        publish(entry, { providerId: provider?.id ?? null, errorMessage: provider ? null : 'Workbench layout provider is unavailable' });
        if (provider) schedule(entry);
      } else if (provider) {
        publish(entry, { providerId: provider.id });
        void read(entry, provider);
      } else {
        publish(entry, { providerId: null, status: authoritative ? 'failure' : 'loading',
          errorMessage: authoritative ? 'Workbench layout provider is unavailable' : null });
      }
    },
    patch(workspaceId: string, update: (document: VarinIdeLayoutDocument) => VarinIdeLayoutDocument) {
      if (signal.aborted) return;
      const entry = entryFor(workspaceId);
      if (!['ready', 'missing', 'empty'].includes(entry.state.status)) return;
      const document = parseIdeWorkbenchLayout(update(structuredClone(entry.state.document)));
      publish(entry, { document, dirty: true, errorMessage: null });
      schedule(entry);
    },
    retry(workspaceId: string) {
      if (signal.aborted) return;
      const entry = entryFor(workspaceId);
      if (entry.state.dirty) void flushEntry(entry).catch(() => undefined);
      else if (entry.provider) void read(entry, entry.provider);
    },
    async discard(workspaceId: string) {
      const entry = entries.get(workspaceId);
      if (!entry?.state.dirty) return;
      stopTimer(entry);
      await entry.write?.catch(() => undefined);
      if (signal.aborted) return;
      stopTimer(entry);
      publish(entry, { document: entry.savedDocument, dirty: false });
      if (entry.provider) await read(entry, entry.provider);
    },
    async flush(workspaceId?: string): Promise<void> {
      signal.throwIfAborted();
      const selected = [...entries.values()].filter(entry => !workspaceId || entry.state.workspaceId === workspaceId);
      const results = await Promise.allSettled(selected.map(flushEntry));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    },
  };
}

export const getIdeWorkbenchLayoutSession = () => getHostSessionResource(sessionKey, createIdeWorkbenchLayoutSession);

registerRuntimeEndpointSwitchBlocker(() => getIdeWorkbenchLayoutSession().flush());

if (typeof window !== 'undefined') {
  const flush = () => { void getIdeWorkbenchLayoutSession().flush().catch(() => undefined); };
  window.addEventListener('pagehide', flush, { capture: true });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  document.addEventListener('freeze', flush);
}
