import { createResourceFilesHttpAPI, getRuntimeEndpointGeneration, subscribeRuntimeEndpointWillChange,
  type ResourceDirectoryEntry, type ResourceFileLocation, type ThreadIdentity, type ThreadObjectReference,
  type ThreadPreparedSource, type ThreadSource, type ThreadsAPI } from '@varin/application-client';
import { useThreadDraftStore } from '@/stores/useThreadDraftStore';

export interface DirectoryImportDraft {
  id: string;
  name: string;
  entry: FileSystemDirectoryEntry;
  host: number;
  status: 'scanning' | 'selected' | 'uploading' | 'failed' | 'ready' | 'cancelling' | 'removalFailed';
  count: number;
  bytes: number;
  sentCount: number;
  sentBytes: number;
  folders: string[];
  excluded: string[];
  completed: Set<string>;
  error?: string;
  target?: ThreadPreparedSource;
  finalizing?: boolean;
}

const active = new Map<string, { controller: AbortController; done: Promise<unknown> }>();
const list = (key: string) => useThreadDraftStore.getState().drafts[key]?.directoryImports ?? [];
function change(key: string, id: string, patch: Partial<DirectoryImportDraft>) {
  const store = useThreadDraftStore.getState();
  if (store.drafts[key]) store.patch(key, draft => ({ directoryImports: draft.directoryImports?.map(job => job.id === id ? { ...job, ...patch } : job) }));
}
const stagePath = (id: string) => `.varin-import-${id}`;
const resultPath = (job: DirectoryImportDraft) => `.varin/imports/${job.id}/${job.name}`;

function segment(name: string): string {
  if (!name || name === '.' || name === '..' || /[\\/\0]/u.test(name)) throw new Error(`Unsupported folder entry name: ${name}`);
  return name;
}

async function* directoryPages(root: FileSystemDirectoryEntry, excluded: ReadonlySet<string>, signal: AbortSignal,
  prefix = '', onFolder?: (name: string) => void): AsyncGenerator<ResourceDirectoryEntry[]> {
  const reader = root.createReader();
  for (;;) {
    signal.throwIfAborted();
    const entries = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!entries.length) return;
    const children: Array<{ entry: FileSystemDirectoryEntry; path: string }> = [];
    const page: ResourceDirectoryEntry[] = [];
    for (const entry of entries) {
      signal.throwIfAborted();
      const name = segment(entry.name);
      if (!prefix && entry.isDirectory) onFolder?.(name);
      if (!prefix && excluded.has(name)) continue;
      const path = prefix ? `${prefix}/${name}` : name;
      if (entry.isDirectory) {
        children.push({ entry: entry as FileSystemDirectoryEntry, path });
        page.push({ path });
      } else if (entry.isFile) {
        try { page.push({ path, data: await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)) }); }
        catch (error) { throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
      } else throw new Error(`Unsupported directory entry: ${path}`);
    }
    if (page.length) yield page;
    for (const child of children) yield* directoryPages(child.entry, excluded, signal, child.path);
  }
}

function start<T>(id: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const unsubscribe = subscribeRuntimeEndpointWillChange(() => controller.abort());
  const done = Promise.resolve().then(() => work(controller.signal)).finally(() => { unsubscribe(); active.delete(id); });
  active.set(id, { controller, done });
  return done;
}

function scan(key: string, job: DirectoryImportDraft): void {
  change(key, job.id, { status: 'scanning', error: undefined });
  const folders = new Set<string>();
  const work = start(job.id, async signal => {
    let bytes = 0, count = 0;
    for await (const page of directoryPages(job.entry, new Set(job.excluded), signal, '', name => folders.add(name))) {
      for (const item of page) if (item.data) { bytes += item.data.size; count++; }
    }
    signal.throwIfAborted();
    change(key, job.id, { status: 'selected', folders: [...folders], bytes, count });
  });
  void work.catch(error => { if (list(key).find(item => item.id === job.id)?.status === 'scanning')
    change(key, job.id, { status: 'failed', folders: [...folders], error: error instanceof Error ? error.message : String(error) }); });
}

export function addDirectoryImport(key: string, entry: FileSystemDirectoryEntry): void {
  if (entry.name !== entry.name.trimEnd()) throw new Error(`Unsupported folder name: ${entry.name}`);
  const job: DirectoryImportDraft = { id: crypto.randomUUID(), name: segment(entry.name), entry, host: getRuntimeEndpointGeneration(),
    status: 'scanning', count: 0, bytes: 0, sentCount: 0, sentBytes: 0, excluded: [], folders: [], completed: new Set() };
  useThreadDraftStore.getState().patch(key, draft => ({ directoryImports: [...draft.directoryImports ?? [], job] }));
  scan(key, job);
}

export function setDirectoryExclusion(key: string, job: DirectoryImportDraft, name: string, excluded: boolean): void {
  const current = list(key).find(item => item.id === job.id);
  if (!current || current.target || active.has(job.id)) return;
  const next = excluded ? [...current.excluded, name] : current.excluded.filter(value => value !== name);
  change(key, job.id, { excluded: next });
  scan(key, { ...current, excluded: next });
}

function location(target: ThreadPreparedSource): ResourceFileLocation {
  return { resourceOwner: target.source.resourceOwner, workspaceId: target.source.workspaceId, root: target.path };
}

export async function removeDirectoryImport(key: string, id: string): Promise<void> {
  const job = list(key).find(item => item.id === id);
  if (!job || job.status === 'cancelling') return;
  change(key, id, { status: 'cancelling', error: undefined });
  const inFlight = active.get(id);
  inFlight?.controller.abort();
  await inFlight?.done.catch(() => {});
  const target = list(key).find(item => item.id === id)?.target ?? job.target;
  try {
    if (target) {
      if (job.host !== getRuntimeEndpointGeneration()) throw new Error('Return to the original Varin service to remove this import');
      const api = createResourceFilesHttpAPI();
      const paths = [stagePath(id)];
      if (job.finalizing || job.status === 'ready') paths.push(`.varin/imports/${id}`);
      for (const path of paths) {
        await api.request({ ...location(target), command: { kind: 'remove', path, key: `directory-cancel:${id}:${path}`, force: true } });
      }
    }
    acknowledgeDirectoryImports(key, [id]);
  } catch (error) { change(key, id, { status: 'removalFailed', error: error instanceof Error ? error.message : String(error) }); }
}

export function acknowledgeDirectoryImports(key: string, ids: readonly string[] | undefined): void {
  if (!ids?.length) return;
  const remove = new Set(ids);
  const store = useThreadDraftStore.getState();
  if (store.drafts[key]) store.patch(key, draft => ({ directoryImports: draft.directoryImports?.filter(item => !remove.has(item.id)) }));
}

/** An ordinary browser Blob can stream over direct HTTP and through Varin's relay.
 * A directory page is split using the relay's byte window as a batching target.
 * An individual large file remains a streamed Blob and can exceed that window. */
const batchTarget = 1024 * 1024;
async function uploadDirectory(key: string, job: DirectoryImportDraft, target: ThreadPreparedSource, signal: AbortSignal) {
  const api = createResourceFilesHttpAPI();
  const destination = location(target);
  const stage = stagePath(job.id);
  let sentCount = job.sentCount, sentBytes = job.sentBytes;
  if (job.status !== 'ready') {
    if (!job.finalizing) {
      await api.request({ ...destination, command: { kind: 'mkdir', path: stage } }, signal);
      for await (const page of directoryPages(job.entry, new Set(job.excluded), signal)) {
        let batch: ResourceDirectoryEntry[] = [], size = 0;
        const flush = async () => {
          if (!batch.length) return;
          await api.uploadDirectoryBatch(destination, stage, job.id, batch, signal);
          for (const item of batch) {
            job.completed.add(item.path);
            if (item.data) { sentBytes += item.data.size; sentCount++; }
          }
          batch = []; size = 0;
          change(key, job.id, { sentCount, sentBytes });
        };
        for (const entry of page) {
          if (job.completed.has(entry.path)) continue;
          const cost = entry.path.length * 3 + 64 + (entry.data?.size ?? 0);
          if (size + cost > batchTarget) await flush();
          batch.push(entry); size += cost;
        }
        await flush();
      }
      change(key, job.id, { finalizing: true });
    }
    signal.throwIfAborted();
    await api.request({ ...destination, command: { kind: 'rename', path: stage, destination: resultPath(job), key: `directory-publish:${job.id}` } }, signal);
  }
}

export async function prepareDirectoryImports(api: ThreadsAPI, key: string, identity: ThreadIdentity,
  ids: readonly string[] | undefined, source: ThreadSource | null | undefined, text: string, references?: ThreadObjectReference[]): Promise<{
  text: string; references?: ThreadObjectReference[]; source?: ThreadPreparedSource;
}> {
  if (!ids?.length) return { text, references };
  const resolveTarget = api.sources.directoryImportTarget;
  if (!resolveTarget) throw new Error('Directory imports are unavailable on this Varin service');
  let prepared: ThreadPreparedSource | undefined;
  const nextReferences = [...references ?? []];
  for (const id of ids) {
    const job = list(key).find(item => item.id === id);
    if (!job || job.status === 'cancelling' || job.host !== getRuntimeEndpointGeneration()) throw new Error('Select the directory again before sending');
    if (job.status === 'removalFailed') throw new Error(job.error ?? 'This directory is being removed');
    if (active.has(id)) throw new Error('Wait for the directory scan to finish');
    change(key, id, { status: 'uploading', error: undefined });
    try {
      const currentSource = prepared?.source ?? source;
      prepared = await start(id, async signal => {
        const target = await resolveTarget(identity, { key: `directory-source:${id}`, ...(currentSource === undefined ? {} : { source: currentSource }) }, signal);
        signal.throwIfAborted();
        if (job.target && JSON.stringify(location(job.target)) !== JSON.stringify(location(target))) throw new Error('The original import workspace changed. Remove the import and select the folder again.');
        change(key, id, { target });
        await uploadDirectory(key, job, target, signal);
        signal.throwIfAborted();
        return target;
      });
      change(key, id, { status: 'ready' });
    } catch (error) {
      if (list(key).find(item => item.id === id)?.status !== 'cancelling') change(key, id, { status: 'failed', error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    const label = `@${job.name}`;
    if (text) text += '\n';
    nextReferences.push({ kind: 'directory', path: resultPath(job), start: text.length, end: text.length + label.length });
    text += label;
  }
  return { text, references: nextReferences, source: prepared };
}
