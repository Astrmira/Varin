import { openWorkspaceKnowledge, type KnowledgeStore, type OpenWorkspaceKnowledgeDeps } from './store.js';

/**
 * Open the user-level knowledge store at
 * {dataDir}/knowledge/{hostId}/user.tdb.
 * Knowledge nodes and explicitly scoped native plans share this physical owner.
 * Run observation events remain prohibited; native plans are excluded from recall.
 */
export async function openUserKnowledgeStore(
  deps: Omit<OpenWorkspaceKnowledgeDeps, 'workspaceId' | 'scope'>,
): Promise<KnowledgeStore> {
  const store = await openWorkspaceKnowledge({ ...deps, workspaceId: 'user', scope: 'user' });

  // Wrap to reject non-knowledge writes
  const origPutKnowledge = store.putKnowledge.bind(store);

  return {
    ...store,
    async putEvent() {
      throw new Error("user.tdb only allows knowledge nodes");
    },
    async putKnowledge(input) {
      if (input.scope !== "user") throw new Error("user.tdb only allows user-scoped knowledge");
      return origPutKnowledge(input);
    },
    async touchFile() {
      throw new Error("user.tdb does not allow file graph nodes");
    },
    async replaceFileSymbols() {
      throw new Error("user.tdb does not allow symbol graph nodes");
    },
    async removeFileSymbols() {
      throw new Error("user.tdb does not allow file graph nodes");
    },
  };
}
