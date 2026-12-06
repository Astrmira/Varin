import { randomUUID } from "node:crypto";
import type { FastDecisionQuestion } from "@varin/protocol";
import type { MemoryOrganization } from "../knowledge/store.js";
import type { DecisionInferenceCapture, DecisionInferenceLease } from "../knowledge/semantic/decision-inference.js";
import { currentRecallResults, memoryCandidates, recallResults, type MemoryCandidate } from "./memory-candidates.js";

const PREPARATION_TIMEOUT_MS = 30_000;
const DECISION_BATCH_SIZE = 16;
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
const version = (entry: MemoryCandidate) => JSON.stringify([entry.key, entry.row.createdAt, entry.row.memory?.revisedAt, entry.row.memory?.restoredAt]);
const fallbackScore = (row: MemoryCandidate) => row.score + (row.paths.has("associated") ? 1 / 124 : 0);

export function createBotRecall(options: { capture: () => Promise<DecisionInferenceCapture> }) {
  const branches = new Map<string, Map<string, Answer>>();
  const statuses = new Map<string, DecisionState>();
  const measurements = new Map<string, RecallMeasurements>();
  const lifetime = new AbortController();
  const owner = { kind: "external" as const, identity: "memory.recall", epoch: randomUUID() };
  const metrics = (scopeId: string) => {
    const value = measurements.get(scopeId) ?? { rounds: 0, elapsedMs: 0, timeouts: 0, corrections: 0 };
    measurements.set(scopeId, value);
    return value;
  };
  async function judge(lease: DecisionInferenceLease, batch: MemoryCandidate[], input: string, signal: AbortSignal) {
    const questions: FastDecisionQuestion[] = batch.map((entry) => ({
      id: version(entry), kind: "judge",
      instructions: "Would knowing understanding " + version(entry) + " change what the Bot should do or say in response to the current input?",
      criteria: { yes: "Changes what the Bot should do or say now", no: "Unrelated or only broadly relevant" },
    }));
    const result = await lease.run({ operationId: "memory-recall:" + randomUUID(), executorOwner: owner },
      signal, session => session.decide({ purpose: "memory-recall", goal: input, questions,
        materials: batch.map(entry => ({ id: version(entry), text: entry.row.content })),
      }));
    const answers = new Map(result.answers.filter(answer => answer.kind === "judge").map(answer => [answer.id, answer.value >= 0.5]));
    return batch.map(row => {
      const accepted = answers.get(version(row));
      if (accepted === undefined) throw new Error("Memory decision result is incomplete");
      return { row, accepted };
    });
  }
  return {
    status: (scopeId: string) => statuses.get(scopeId),
    measurements: (scopeId: string) => measurements.get(scopeId),
    corrected(scopeId: string, count: number) { metrics(scopeId).corrections += count; },
    close() { lifetime.abort(); branches.clear(); },
    async select(input: RecallInput) {
      const start = performance.now();
      const measured = input.explicit ? undefined : metrics(input.scopeId);
      const deadline = new AbortController();
      const signal = AbortSignal.any([deadline.signal, lifetime.signal, ...(input.signal ? [input.signal] : [])]);
      signal.throwIfAborted();
      const checked = (input.explicit ? undefined : branches.get(input.branchId)) ?? new Map<string, Answer>();
      const answers = new Map<string, Answer>();
      let candidates: MemoryCandidate[] = [];
      const usable = (rows: MemoryCandidate[]) => rows.filter(candidate => !input.known.has(candidate.key));
      const fallback = () => [...candidates].sort((left, right) => fallbackScore(right) - fallbackScore(left)).slice(0, input.limit);
      const prepare = async () => {
        const ranked = await memoryCandidates({ ...input, signal, onRanked: rows => { if (!signal.aborted) candidates = usable(rows); } });
        signal.throwIfAborted();
        candidates = usable(ranked);
        const pending = candidates.filter(candidate => {
          const prior = checked.get(version(candidate));
          return !prior || (!prior.accepted && [...candidate.paths].some(path => !prior.paths.has(path)));
        });
        const status = pending.length ? await options.capture().catch(() => null) : undefined;
        if (status?.status === "ready") {
          const { lease } = status;
          try {
            signal.throwIfAborted();
            const batches = Array.from({ length: Math.ceil(pending.length / DECISION_BATCH_SIZE) }, (_, i) =>
              pending.slice(i * DECISION_BATCH_SIZE, (i + 1) * DECISION_BATCH_SIZE));
            const results = await Promise.allSettled(batches.map(batch => judge(lease, batch, input.input, signal)));
            signal.throwIfAborted();
            if (results.some(result => result.status === "rejected")) {
              statuses.set(input.scopeId, "failed");
              return currentRecallResults(fallback(), input.sources, signal);
            }
            for (const result of results) if (result.status === "fulfilled")
              for (const { row, accepted } of result.value) {
                const id = version(row);
                answers.set(id, { accepted, paths: new Set([...(checked.get(id)?.paths ?? []), ...row.paths]) });
              }
          } finally { lease.release(); }
        } else if (pending.length) {
          signal.throwIfAborted();
          statuses.set(input.scopeId, status?.status === "disabled" || status?.status === "unconfigured" ? status.status : "failed");
          return currentRecallResults(fallback(), input.sources, signal);
        }
        const yes = candidates.filter(candidate => (answers.get(version(candidate)) ?? checked.get(version(candidate)))?.accepted === true);
        const picked = input.explicit ? [...yes, ...candidates.filter(candidate => !yes.includes(candidate))] : yes;
        return currentRecallResults(picked.slice(0, input.limit), input.sources, signal);
      };
      let stop!: () => void;
      const aborted = new Promise<"aborted">(resolve => {
        stop = () => resolve("aborted");
        signal.addEventListener("abort", stop, { once: true });
      });
      const timer = setTimeout(() => deadline.abort(), PREPARATION_TIMEOUT_MS);
      try {
        const result = await Promise.race([prepare().catch<"aborted" | Awaited<ReturnType<typeof prepare>>>(() => {
          if (signal.aborted) return "aborted" as const;
          statuses.set(input.scopeId, "failed");
          return currentRecallResults(fallback(), input.sources, signal);
        }), aborted]);
        if (result !== "aborted" && !signal.aborted) {
          if (answers.size) {
            statuses.set(input.scopeId, "ready");
            if (!input.explicit) {
              const retained = branches.get(input.branchId) ?? new Map<string, Answer>();
              for (const [id, answer] of answers) retained.set(id, answer);
              branches.set(input.branchId, retained);
            }
          }
          return result;
        }
        input.signal?.throwIfAborted();
        lifetime.signal.throwIfAborted();
        if (measured) measured.timeouts++;
        return recallResults(fallback());
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        if (measured) { measured.rounds++; measured.elapsedMs += performance.now() - start; }
      }
    },
  };
}
