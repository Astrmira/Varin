import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { FastDecisionQuestion, HarnessFastDecisionResult } from "@varin/protocol";
import { openKnowledgeStoreEngine } from "../knowledge/store-engine.js";
import { organizeParagraph } from "./organize-paragraph.js";
import type { createMemoryInference } from "./memory-inference.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it.each(["unconfigured", "ready", "verification-failed"] as const)("organizes a new paragraph with %s decisions", async mode => {
  const dataDir = mkdtempSync(join(tmpdir(), "varin-organize-"));
  roots.push(dataDir);
  const store = await openKnowledgeStoreEngine({ dataDir, workspaceId: "bot", hostId: "host", scope: "bot", embedding: null });
  try {
    const user = (await store.createKnowledgeIfAbsent({ scope: "bot", status: "accepted", content: "Use window seats", trigger: "train booking",
      memory: { origin: "user", formedAt: 10, reviewedAt: 10 } })).knowledge;
    const model = (await store.createKnowledgeIfAbsent({ scope: "bot", status: "accepted", content: "Use invoices by mail", trigger: "reimbursement",
      memory: { origin: "model", formedAt: 20, reviewedAt: 20 } })).knowledge;
    const ready = mode !== "unconfigured";
    const statements = [{ owner: "bot", text: "During client visits offer a printout", trigger: "client visit" }];
    type Work = { workId: string; recipe: unknown; decision: number[] | null };
    const work = new Map<string, Work>();
    const prompts: string[] = [];
    const finished: string[] = [];
    const inference = {
      bind: async () => ({}),
      describeDecision: async () => ready ? { status: "ready", binding: { configurationId: "fixture" } } : { status: "unconfigured" },
      find: async (id: string) => work.get(id) ?? null,
      admit: async ({ key, recipe }: { key: string; recipe: unknown }) => {
        const row = { workId: "memory-work:" + key, recipe, decision: null };
        work.set(key, row);
        return row;
      },
      decide: async (row: Work, input: { questions: FastDecisionQuestion[] }, _binding: unknown,
        project: ((result: Pick<HarnessFastDecisionResult, "answers">) => number[]) | undefined) => {
        const answers = input.questions.flatMap((q): HarnessFastDecisionResult["answers"] =>
          row.workId.endsWith(":verify") && mode === "verification-failed" ? [] : q.kind === "choose"
            ? [{ id: q.id, kind: "choose", choice: "overturned" }]
            : [{ id: q.id, kind: "judge", value: q.id.startsWith("user-") ? 0 : 1 }]);
        row.decision = project?.({ answers }) ?? [];
        return row;
      },
      generate: async (row: Work, instructions: string) => {
        prompts.push(instructions);
        return { work: row, text: JSON.stringify({
          ...(!ready || row.workId.endsWith(":combined") ? { labels: { [user.id]: "overturned", [model.id]: "overturned" } } : {}),
          revised: [], merged: [], new: statements,
        }) };
      },
      finish: async (row: Work) => { finished.push(row.workId); },
      release: async () => {},
      reject: async () => { throw new Error("Unexpected rejection"); },
    } as unknown as ReturnType<typeof createMemoryInference>;
    const record = await organizeParagraph(inference, { store, scope: "bot", scopeId: "bot:fixture",
      paragraph: { threadId: "thread", branchId: "branch", firstId: "m1", lastId: "m2" },
      messages: [{ id: "m1", role: "assistant", text: "Maybe use aisle seats. Client visits require printouts." },
        { id: "m2", role: "user", text: "We file invoices online now." }],
      rows: [user, model], selection: { providerId: "fixture", modelId: "fixture" }, cursor: { expected: null },
    });
    expect(record.archived).toEqual([model.id]);
    expect(record.conflicts).toEqual([user.id]);
    expect((await store.getKnowledge(user.id))?.invalidAt).toBeUndefined();
    expect(record.added).toHaveLength(1);
    expect(record.decision).toBe(mode === "verification-failed" ? "failed" : mode);
    expect(prompts.some(prompt => /\b(delete|archive|retire)\b/i.test(prompt))).toBe(false);
    expect(finished).toHaveLength(mode === "verification-failed" ? 3 : ready ? 2 : 1);
  } finally { await store.close(); }
});
