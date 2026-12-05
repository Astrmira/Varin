import type { Knowledge, RecallResult } from "../knowledge/store.js";
import type { KnowledgeVectorRuntime, MemoryRecallAssociation, MemoryRecallSource } from "../knowledge/vectors/index.js";

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const terms = (query: string) => [...new Set([...segmenter.segment(query.toLowerCase())]
  .filter(term => term.isWordLike).map(term => term.segment))];

export type MemoryCandidate = {
  key: string;
  row: Knowledge;
  paths: Set<string>;
  score: number;
};

export const memoryKey = (row: Pick<Knowledge, "scope" | "id">) => `${row.scope}:${row.id}`;

export async function memoryCandidates(input: {
  sources: MemoryRecallSource[];
  views: string[];
  associated?: MemoryRecallAssociation;
  workspaceId: string;
  vectors?: KnowledgeVectorRuntime | undefined;
  signal?: AbortSignal | undefined;
  perPath?: number;
  vectorBudgetMs?: number;
}): Promise<MemoryCandidate[]> {
  const { signal } = input;
  const perPath = input.perPath ?? 16;
  signal?.throwIfAborted();
  const rows = (await Promise.all(input.sources.map(async source =>
    (await source.authority.listKnowledge({ scope: source.scope, status: "accepted", activeOnly: true }))
      .filter(row => row.scope === source.scope && row.status === "accepted" && row.invalidAt === undefined)))).flat();
  const byKey = new Map(rows.map(row => [memoryKey(row), row]));
  const candidates = new Map<string, MemoryCandidate>();
  const contribute = (path: string, ranked: Knowledge[]) => {
    for (const [index, row] of ranked.slice(0, perPath).entries()) {
      const key = memoryKey(row);
      const candidate = candidates.get(key) ?? { key, row, paths: new Set<string>(), score: 0 };
      if (!candidate.paths.has(path)) candidate.score += 1 / (60 + index + 1);
      candidate.paths.add(path);
      candidates.set(key, candidate);
    }
  };
  const newest = (row: Knowledge) => row.memory?.revisedAt ?? row.createdAt;
  const recent = [...rows].sort((left, right) => newest(right) - newest(left) || right.id - left.id);
  contribute("recent", recent);
  const related = new Set(input.associated?.threadIds);
  if (related.size) contribute("associated", recent.filter(row =>
    row.source?.paragraphs?.some(pointer => related.has(pointer.threadId))
    ?? (row.source?.threadId !== undefined && related.has(row.source.threadId))));
  const views = [...new Set(input.views.map(view => view.trim()).filter(Boolean))];
  for (const [index, view] of views.entries()) {
    const words = terms(view);
    const hits = rows.flatMap(row => {
      const text = `${row.content} ${row.trigger}`.toLowerCase();
      const score = words.reduce((total, word) => text.includes(word) ? total + word.length : total, 0);
      return score ? [{ row, score }] : [];
    }).sort((left, right) => right.score - left.score || newest(right.row) - newest(left.row));
    contribute(`text:${index}`, hits.map(hit => hit.row));
  }
  if (input.vectors) {
    const vector = input.vectors;
    const scopes = input.sources.map(source => ({ ...source }));
    const controller = new AbortController();
    const vectorSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const pending = Promise.all(views.flatMap((query, index) => (["content", "trigger"] as const).map(async field => ({
      path: `${field}:${index}`,
      hits: await vector.searchScopes({ scopes, workspaceId: input.workspaceId, query, limit: perPath, field, signal: vectorSignal }),
    }))));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = input.vectorBudgetMs === undefined ? undefined : new Promise<Awaited<typeof pending>>(resolve => {
      timer = setTimeout(() => { resolve([]); controller.abort(); }, input.vectorBudgetMs);
    });
    const searches = await (expired ? Promise.race([pending, expired]) : pending).finally(() => clearTimeout(timer));
    for (const search of searches) {
      const ordered = search.hits.flatMap(scope => scope.result.hits.map(hit => ({
        row: byKey.get(`${scope.scope}:${hit.knowledgeId}`), similarity: hit.similarity,
      }))).filter((hit): hit is { row: Knowledge; similarity: number } => !!hit.row)
        .sort((left, right) => right.similarity - left.similarity);
      contribute(search.path, ordered.map(hit => hit.row));
    }
  }
  signal?.throwIfAborted();
  return [...candidates.values()].sort((left, right) => right.score - left.score || left.key.localeCompare(right.key));
}

export async function currentRecallResults(
  candidates: MemoryCandidate[], sources: MemoryRecallSource[], signal?: AbortSignal,
): Promise<RecallResult[]> {
  const byScope = new Map(sources.map(source => [source.scope, source.authority]));
  signal?.throwIfAborted();
  const current = await Promise.all(candidates.map(candidate => byScope.get(candidate.row.scope)?.getKnowledge(candidate.row.id)));
  signal?.throwIfAborted();
  return recallResults(candidates.filter((candidate, index) => {
    const row = current[index];
    return !!row && row.invalidAt === undefined && row.status === "accepted"
      && row.content === candidate.row.content && row.trigger === candidate.row.trigger;
  }));
}

export function recallResults(candidates: MemoryCandidate[]): RecallResult[] {
  return candidates.map(candidate => {
    const { id, ...payload } = candidate.row;
    return { node: { id, type: "knowledge", payload: { ...payload, type: "knowledge" } }, score: candidate.score,
      via: candidate.paths.has("associated") ? "associated" : [...candidate.paths].some(path =>
        path.startsWith("content:") || path.startsWith("trigger:")) ? "vector" : "text" };
  });
}
