import { randomUUID } from "node:crypto";
import type { FastDecisionQuestion, HarnessResolvedFastDecisionBinding } from "@varin/protocol";
import type { MemoryOrganization } from "../knowledge/store.js";
import type { DecisionInferenceCapture } from "../knowledge/semantic/decision-inference.js";
import { currentRecallResults, memoryCandidates, recallResults, type MemoryCandidate } from "./memory-candidates.js";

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

type Sample = { size: number; elapsed: number };
export function decisionBatchSize(samples: readonly Sample[], available: number, budget: number): number {
  if (available <= 1 || samples.length === 0) return Math.min(available, 1);
  const sizes = new Set(samples.map(sample => sample.size));
  // Probe a larger batch to distinguish connection overhead from work per item.
  if (sizes.size === 1) return Math.min(available, samples[0]!.size + 1);
  const meanSize = samples.reduce((sum, sample) => sum + sample.size, 0) / samples.length;
  const meanTime = samples.reduce((sum, sample) => sum + sample.elapsed, 0) / samples.length;
  const variance = samples.reduce((sum, sample) => sum + (sample.size - meanSize) ** 2, 0);
  const marginal = Math.max(0, samples.reduce((sum, sample) => sum + (sample.size - meanSize) * (sample.elapsed - meanTime), 0) / variance);
  const fixed = Math.max(0, meanTime - marginal * meanSize);
  const measured = Math.max(...sizes);
  if (fixed >= budget) return 1;
  return Math.max(1, Math.min(available, measured + 1, marginal ? Math.floor((budget - fixed) / marginal) : available));
}

export function createBotRecall(options: {
  capture: () => Promise<DecisionInferenceCapture>;
}) {
  const branches = new Map<string, BranchState>();
  const timing = new Map<string, Map<number, Sample>>();
  const statuses = new Map<string, DecisionState>();
  const bindings = new Map<string, string>();
  const measurements = new Map<string, RecallMeasurements>();
  const metrics = (scopeId: string) => {
    const value = measurements.get(scopeId) ?? { rounds: 0, elapsedMs: 0, timeouts: 0, corrections: 0 };
    measurements.set(scopeId, value);
    return value;
  };
  const lifetime = new AbortController();
  const owner = { kind: "external" as const, identity: "memory.recall", epoch: randomUUID() };
  const bindingKey = (binding: HarnessResolvedFastDecisionBinding) => binding.configurationId;
  const version = (entry: MemoryCandidate) => JSON.stringify([entry.key, entry.row.createdAt, entry.row.memory?.revisedAt]);
  const fallbackScore = (row: MemoryCandidate) => row.score + (row.paths.has("associated") ? 1 / 124 : 0);
  const fallback = (rows: MemoryCandidate[], limit: number) => rows.slice().sort((left, right) =>
    fallbackScore(right) - fallbackScore(left)).slice(0, limit);
  return {
    status: (scopeId: string) => statuses.get(scopeId),
    measurements: (scopeId: string) => measurements.get(scopeId),
    corrected(scopeId: string, count: number) { metrics(scopeId).corrections += count; },
    close() { lifetime.abort(); branches.clear(); },
    async select(input: RecallInput) {
      const start = performance.now();
      const measured = input.explicit ? undefined : metrics(input.scopeId);
      const finish = async (rows: MemoryCandidate[]) => {
        const results = input.explicit ? await currentRecallResults(rows, input.sources, input.signal) : recallResults(rows);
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
      const decisionStarted = performance.now();
      let admissionTimer: ReturnType<typeof setTimeout> | undefined;
      const capture = options.capture().catch(() => null);
      const status = await Promise.race([capture, new Promise<undefined>(resolve => {
        admissionTimer = setTimeout(() => resolve(undefined), PREPARATION_BUDGET_MS);
      })]);
      clearTimeout(admissionTimer);
      if (status === undefined) {
        if (measured) measured.timeouts++;
        void capture.then(value => { if (value?.status === "ready") value.lease.release(); });
        return finish(fallback(candidates, input.limit));
      }
      if (status?.status !== "ready") {
        statuses.set(input.scopeId, status?.status === "disabled" ? "disabled" : status?.status === "unconfigured" ? "unconfigured" : "failed");
        return finish(fallback(candidates, input.limit));
      }
      const { lease } = status;
      const key = bindingKey(lease.binding);
      if (bindings.get(input.scopeId) !== key || statuses.get(input.scopeId) !== "failed") statuses.set(input.scopeId, "ready");
      bindings.set(input.scopeId, key);
      const remaining = candidates.filter(candidate => {
        const observed = state.checked.get(version(candidate));
        return !state.waiting.has(version(candidate)) && (!observed || (!observed.accepted && [...candidate.paths].some(path => !observed.paths.has(path))));
      });
      const timeLeft = Math.max(0, PREPARATION_BUDGET_MS - (performance.now() - decisionStarted));
      const budget = decisionBatchSize([...(timing.get(key)?.values() ?? [])], remaining.length, timeLeft);
      const batch = remaining.slice(0, budget);
      if (batch.length) {
        const started = performance.now();
        let timedOut = false;
        const promise = (async () => {
          const questions: FastDecisionQuestion[] = batch.map((entry, index) => ({
            id: String(index), kind: "judge",
            instructions: `Would knowing understanding ${index} change what the Bot should do or say in response to the current input?`,
            criteria: { yes: "Changes what the Bot should do or say now", no: "Unrelated or only broadly relevant" },
          }));
          const result = await lease.run({ operationId: `memory-recall:${randomUUID()}`, executorOwner: owner },
            lifetime.signal, session => session.decide({ purpose: "memory-recall", goal: input.input, questions,
            materials: batch.map((entry, index) => ({ id: String(index), text: entry.row.content })),
          }));
          const answers = new Map(result.answers.filter(answer => answer.kind === "judge").map(answer => [answer.id, answer.value >= 0.5]));
          if (questions.some(question => !answers.has(question.id))) throw new Error("Memory decision result is incomplete");
          for (const [index, candidate] of batch.entries()) {
            const id = version(candidate);
            const paths = new Set([...(state.checked.get(id)?.paths ?? []), ...candidate.paths]);
            const accepted = answers.get(String(index))!;
            state.checked.set(id, { paths, accepted });
            if (timedOut && accepted && !input.explicit) state.late.set(id, candidate);
          }
          const elapsed = performance.now() - started;
          const samples = timing.get(key) ?? new Map<number, Sample>();
          const last = samples.get(batch.length)?.elapsed ?? elapsed;
          samples.set(batch.length, { size: batch.length, elapsed: 0.75 * last + 0.25 * elapsed });
          timing.set(key, samples);
          if (bindings.get(input.scopeId) === key) statuses.set(input.scopeId, "ready");
        })().catch(() => { if (bindings.get(input.scopeId) === key) statuses.set(input.scopeId, "failed"); }).finally(() => {
          lease.release();
          for (const candidate of batch) state.waiting.delete(version(candidate));
        });
        for (const candidate of batch) state.waiting.set(version(candidate), promise);
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([promise, new Promise<void>(resolve => {
          timer = setTimeout(() => {
            timedOut = true;
            if (measured) measured.timeouts++;
            resolve();
          }, timeLeft);
        })]);
        clearTimeout(timer);
      } else lease.release();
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
