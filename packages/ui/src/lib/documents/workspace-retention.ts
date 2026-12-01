import { getHostSessionResource, registerRuntimeEndpointSwitchBlocker, type DocumentsAPI } from '@varin/application-client';
let owner: string | undefined;
const apiKeys = new WeakMap<DocumentsAPI, number>();
let nextApiKey = 0;
function retentionKey(documents: DocumentsAPI, workspaceId: string): string {
    let id = apiKeys.get(documents);
    if (id === undefined) { id = ++nextApiKey; apiKeys.set(documents, id); }
    return `${id}\0${workspaceId}`;
}
const retentionQueue = Symbol('editor workspace retention');
const currentRetention = () => getHostSessionResource(retentionQueue, signal => ({
    signal,
    tails: new Map<string, Promise<unknown>>(),
    visibleViews: new Map<string, number>(),
    savedTabs: new Set<string>(),
}));
type RetentionState = ReturnType<typeof currentRetention>;
registerRuntimeEndpointSwitchBlocker(async () => {
    await Promise.allSettled(currentRetention().tails.values());
});
function ownerId(): string {
    if (owner)
        return owner;
    const key = 'varin.editor-workbench.owner';
    try {
        owner = localStorage.getItem(key) || crypto.randomUUID();
        localStorage.setItem(key, owner);
    }
    catch {
        owner = crypto.randomUUID();
    }
    return owner;
}
/** Saved tabs retain their actual Host source across reloads and app shutdown.
 * Closing the last tab releases that reference; dirty journals retain themselves. */
export function retainEditorWorkspace(documents: DocumentsAPI, workspaceId: string, retained: boolean): Promise<unknown> {
    const state = currentRetention();
    const key = retentionKey(documents, workspaceId);
    if (retained) state.savedTabs.add(key);
    else state.savedTabs.delete(key);
    return publishRetention(state, documents, workspaceId, key);
}
/** Independent file views share source lifetime with saved editor tabs, not their navigation. */
export function holdEditorWorkspace(documents: DocumentsAPI, workspaceId: string): () => Promise<unknown> {
    const state = currentRetention();
    const key = retentionKey(documents, workspaceId);
    state.visibleViews.set(key, (state.visibleViews.get(key) ?? 0) + 1);
    void publishRetention(state, documents, workspaceId, key).catch(error => console.error('[Documents] File view retention failed:', error));
    return () => {
        const count = (state.visibleViews.get(key) ?? 1) - 1;
        if (count) state.visibleViews.set(key, count);
        else state.visibleViews.delete(key);
        return publishRetention(state, documents, workspaceId, key);
    };
}
function publishRetention(state: RetentionState, documents: DocumentsAPI, workspaceId: string, key: string): Promise<unknown> {
    if (state.signal.aborted || !documents.setWorkspaceRetention) return Promise.resolve();
    const { tails, savedTabs, visibleViews } = state;
    const work = (tails.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => {
        if (state.signal.aborted) return;
        return documents.setWorkspaceRetention!({ workspaceId, ownerId: ownerId(), retained: savedTabs.has(key) || visibleViews.has(key) });
    });
    tails.set(key, work);
    void work.finally(() => { if (tails.get(key) === work)
        tails.delete(key); }).catch(() => undefined);
    return work;
}
