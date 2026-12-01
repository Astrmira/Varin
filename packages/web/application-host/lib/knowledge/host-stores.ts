import { join } from 'node:path';
import { knowledgeDatabaseExists } from './database-files.js';
import { knowledgeStoreKeyForScope, scopeOfScopeId } from './owner-scope.js';
import { openWorkspaceKnowledge, type KnowledgeScope, type KnowledgeStore, type OpenWorkspaceKnowledgeDeps } from './store.js';
import { openUserKnowledgeStore } from './user-store.js';

type StoreIdentity = { scopeId: string; scope: KnowledgeScope };
type StoreEntry = {
  identity: StoreIdentity;
  opening?: Promise<KnowledgeStore>;
  store?: KnowledgeStore;
  ready: boolean;
};

/** Owns one logical knowledge store for each scope on this Host. */
export function createHostKnowledgeStores(options: {
  dataDir: string;
  hostId: string;
  assertOwner(identity: StoreIdentity): Promise<void>;
  onChanged(identity: StoreIdentity, store: KnowledgeStore, ids: readonly number[]): void;
  onOpened(identity: StoreIdentity, store: KnowledgeStore): void;
  onPlanChanged: NonNullable<OpenWorkspaceKnowledgeDeps['onPlanChanged']>;
}) {
  const entries = new Map<string, StoreEntry>();
  const retiring = new Map<string, Promise<void>>();
  let shutdown: Promise<void> | undefined;

  const assertAvailable = (key: string): void => {
    if (shutdown || retiring.has(key)) throw new Error('Knowledge store is closing');
  };

  const exists = (scopeId: string): Promise<boolean> => knowledgeDatabaseExists(
    join(options.dataDir, 'knowledge', options.hostId, `${knowledgeStoreKeyForScope(scopeId)}.tdb`),
  );

  const getCached = (scopeId: string): KnowledgeStore | undefined => {
    const key = knowledgeStoreKeyForScope(scopeId);
    const entry = entries.get(key);
    return !shutdown && !retiring.has(key) && entry?.ready ? entry.store : undefined;
  };

  const get = async (scopeId: string): Promise<KnowledgeStore> => {
    const key = knowledgeStoreKeyForScope(scopeId);
    const identity = { scopeId, scope: scopeOfScopeId(scopeId) };
    assertAvailable(key);
    if (identity.scope !== 'user') await options.assertOwner(identity);
    assertAvailable(key);
    const existing = entries.get(key);
    if (existing?.opening) return existing.opening;
    if (existing?.store) {
      if (!existing.ready) throw new Error('Previous knowledge store open did not finish');
      return existing.store;
    }

    const entry: StoreEntry = { identity, ready: false };
    entries.set(key, entry);
    const deps = {
      dataDir: options.dataDir,
      hostId: options.hostId,
      embedding: null, // Native knowledge data and derived vectors have separate owners.
      onKnowledgeChanged: (ids: readonly number[]) => {
        const store = getCached(scopeId);
        if (store) options.onChanged(identity, store, ids);
      },
    };
    entry.opening = (async () => {
      try {
        entry.store = identity.scope === 'user'
          ? await openUserKnowledgeStore({ ...deps, onPlanChanged: options.onPlanChanged })
          : await openWorkspaceKnowledge({ ...deps, workspaceId: key, scope: identity.scope });
        if (identity.scope !== 'user') await options.assertOwner(identity);
        assertAvailable(key);
        options.onOpened(identity, entry.store);
        entry.ready = true;
        return entry.store;
      } catch (error) {
        // Shutdown and scope retirement drain the admitted open before closing it.
        if (!shutdown && !retiring.has(key)) {
          await entry.store?.close();
          entries.delete(key);
        }
        throw error;
      } finally {
        delete entry.opening;
      }
    })();
    return entry.opening;
  };

  const getIfPresent = async (scopeId: string): Promise<KnowledgeStore | null> =>
    entries.has(knowledgeStoreKeyForScope(scopeId)) || await exists(scopeId) ? get(scopeId) : null;

  async function releaseStore(key: string, entry: StoreEntry): Promise<void> {
    if (entry.opening) await Promise.allSettled([entry.opening]);
    await entry.store?.close();
    if (entries.get(key) === entry) entries.delete(key);
  }

  const releaseScope = (scopeId: string, stopReaders: () => Promise<void>): Promise<void> => {
    const key = knowledgeStoreKeyForScope(scopeId);
    const previous = retiring.get(key);
    if (previous) return previous;
    const work = Promise.resolve().then(async () => {
      await stopReaders();
      const entry = entries.get(key);
      if (entry) await releaseStore(key, entry);
    }).finally(() => retiring.delete(key));
    retiring.set(key, work);
    return work;
  };

  const close = (): Promise<void> => {
    shutdown ??= Promise.resolve().then(async () => {
      await Promise.allSettled(retiring.values());
      const releases = await Promise.allSettled([...entries].map(([key, entry]) => releaseStore(key, entry)));
      const failures = releases.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, 'Knowledge stores failed to close');
    });
    return shutdown;
  };

  return {
    get, getIfPresent, exists, getCached, releaseScope, close,
    loadedScopes(scope: KnowledgeScope): string[] {
      return [...entries.values()]
        .filter(entry => entry.identity.scope === scope && getCached(entry.identity.scopeId))
        .map(entry => entry.identity.scopeId);
    },
  };
}
