import { randomUUID } from "node:crypto";
import type { FastDecisionQuestion, ModelSelection } from "@varin/protocol";
import type { MemoryOrganization } from "../knowledge/store.js";
import type { createMemoryInference } from "./memory-inference.js";
import { currentRecallResults, memoryCandidates, type MemoryCandidate } from "./memory-candidates.js";

const PREPARATION_BUDGET_MS = 250;
export const BOT_MEMORY_BATCH = 5;
type DecisionState = MemoryOrganization["decision"];
type RecallMeasurements = { rounds: number; elapsedMs: number; timeouts: number; corrections: number };
type RecallInput = Parameters<typeof memoryCandidates>[0] & {
  scopeId: string;
  branchId: string;
  input: string;
  known: ReadonlySet<string>;
  limit: number;
  explicit?: boolean;
};
type Answer = { paths: Set<string>; accepted: boolean };
type BranchState = { checked: Map<string, Answer>; waiting: Map<string, Promise<void>>; late: Map<string, MemoryCandidate> };
const newBranch = (): BranchState => ({ checked: new Map(), waiting: new Map(), late: new Map() });

export function createBotRecall(options: {
  inference: () => ReturnType<typeof createMemoryInference>;
  model: (scopeId: string) => Promise<ModelSelection | null>;
}) {
  const branches = new Map<string, BranchState>();
  const timing = new Map<string, number>();
  const statuses = new Map<string, DecisionState>();
  const bindings = new Map<string, string>();
  const measurements = new Map<string, RecallMeasurements>();
  const metrics = (scopeId: string) => {
    const value = measurements.get(scopeId) ?? { rounds: 0, elapsedMs: 0, timeouts: 0, corrections: 0 };
    measurements.set(scopeId, value);
    return value;
  };
  const lifetime = new AbortController();
  const version = (entry: MemoryCandidate) => JSON.stringify([entry.key, entry.row.createdAt, entry.row.memory?.revisedAt]);
  const fallbackScore = (row: MemoryCandidate) => row.score + (row.paths.has("associated") ? 1 / 124 : 0);
  const fallback = (rows: MemoryCandidate[], limit: number) => rows.slice().sort((left, right) =>
    fallbackScore(right) - fallbackScore(left)).slice(0, limit);
  return {
    status: (scopeId: string) => statuses.get(scopeId),
    measurements: (scopeId: string) => measurements.get(scopeId),
    corrected(scopeId: string, count: number) { metrics(scopeId).corrections += count; },
    reset(branchId: string) { branches.delete(branchId); },
    close() { lifetime.abort(); branches.clear(); },
    async select(input: RecallInput) {
      const start = performance.now();
      const measured = input.explicit ? undefined : metrics(input.scopeId);
      const finish = async (rows: MemoryCandidate[]) => {
        const results = await currentRecallResults(rows, input.sources, input.signal);
        if (measured) { measured.rounds++; measured.elapsedMs += performance.now() - start; }
        return results;
      };
      const ranked = await memoryCandidates(input.explicit ? { ...input, perPath: Math.max(input.limit, 16) }
        : { ...input, vectorBudgetMs: PREPARATION_BUDGET_MS });
      const state = input.explicit ? newBranch() : branches.get(input.branchId) ?? newBranch();
      const visible = new Set(input.sources.map(source => source.scope));
      const collated = new Map([...state.late.values(), ...ranked].map(candidate => [candidate.key, candidate]));
      const candidates = [...collated.values()].filter(candidate => visible.has(candidate.row.scope) && !input.known.has(candidate.key));
      state.late.clear();
      if (!input.explicit) branches.set(input.branchId, state);
      const status = await options.inference().describeDecision("memory-recall").catch(() => null);
      if (status?.status !== "ready") {
        statuses.set(input.scopeId, status?.status === "disabled" ? "disabled" : status?.status === "unconfigured" ? "unconfigured" : "failed");
        return finish(fallback(candidates, input.limit));
      }
      const key = JSON.stringify(status.binding);
      if (bindings.get(input.scopeId) !== key || statuses.get(input.scopeId) !== "failed") statuses.set(input.scopeId, "ready");
      bindings.set(input.scopeId, key);
      const remaining = candidates.filter(candidate => {
        const observed = state.checked.get(version(candidate));
        return !state.waiting.has(version(candidate)) && (!observed || (!observed.accepted && [...candidate.paths].some(path => !observed.paths.has(path))));
      });
      const budget = Math.max(1, Math.floor(PREPARATION_BUDGET_MS / (timing.get(key) ?? PREPARATION_BUDGET_MS)));
      const batch = remaining.slice(0, budget);
      if (batch.length) {
        const started = performance.now();
        let timedOut = false;
        const promise = (async () => {
          const model = await options.model(input.scopeId);
          if (!model || lifetime.signal.aborted) throw new Error("Memory decision work is unavailable");
          const inference = options.inference();
          const questions: FastDecisionQuestion[] = batch.map((entry, index) => ({
            id: String(index), kind: "judge",
            instructions: `Would knowing understanding ${index} change what the Bot should do or say in response to the current input?`,
            criteria: { yes: "Changes what the Bot should do or say now", no: "Unrelated or only broadly relevant" },
          }));
          let work = await inference.admit({ key: randomUUID(), scopeId: input.scopeId, mode: "selection", spans: [],
            recipe: { kind: "memory-recall", binding: await inference.bind(model), decisionStatus: status, decisionPurpose: "memory-recall", input: input.input, entries: batch.map(entry => entry.key) } });
          work = await inference.decide(work, { purpose: "memory-recall", goal: input.input, questions,
            materials: batch.map((entry, index) => ({ id: String(index), text: entry.row.content })),
          }, status, result => {
            const answers = new Map(result.answers.filter(answer => answer.kind === "judge").map(answer => [answer.id, answer.value >= 0.5]));
            return questions.every(question => answers.has(question.id)) ? questions.map(question => answers.get(question.id) ? 2 : 1) : [];
          });
          if (work.decision?.length !== batch.length) {
            await inference.finish(work);
            throw new Error("Memory decision result is incomplete");
          }
          for (const [index, candidate] of batch.entries()) {
            const id = version(candidate);
            const paths = new Set([...(state.checked.get(id)?.paths ?? []), ...candidate.paths]);
            state.checked.set(id, { paths, accepted: work.decision[index] === 2 });
            if (timedOut && work.decision[index] === 2 && !input.explicit) state.late.set(id, candidate);
          }
          const elapsed = (performance.now() - started) / batch.length;
          timing.set(key, (timing.get(key) ?? elapsed) * 0.75 + elapsed * 0.25);
          statuses.set(input.scopeId, "ready");
          await inference.finish(work);
          await inference.release(work.workId, false);
        })().catch(() => { statuses.set(input.scopeId, "failed"); }).finally(() => {
          for (const candidate of batch) state.waiting.delete(version(candidate));
        });
        for (const candidate of batch) state.waiting.set(version(candidate), promise);
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([promise, new Promise<void>(resolve => {
          timer = setTimeout(() => {
            timedOut = true;
            if (measured) measured.timeouts++;
            resolve();
          }, PREPARATION_BUDGET_MS);
        })]);
        clearTimeout(timer);
      }
      input.signal?.throwIfAborted();
      const yes = candidates.filter(candidate => state.checked.get(version(candidate))?.accepted === true);
      if (input.explicit) {
        const yesKeys = new Set(yes.map(candidate => candidate.key));
        return finish([...yes, ...candidates.filter(candidate => !yesKeys.has(candidate.key))].slice(0, input.limit));
      }
      const picked = statuses.get(input.scopeId) === "failed" || candidates.some(candidate => state.waiting.has(version(candidate)))
        ? fallback(candidates.filter(candidate => state.checked.get(version(candidate))?.accepted !== false), input.limit)
        : yes.slice(0, input.limit);
      return finish(picked);
    },
  };
}
