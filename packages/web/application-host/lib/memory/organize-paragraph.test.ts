import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { FastDecisionQuestion, HarnessFastDecisionResult } from "@varin/protocol";
import { openKnowledgeStoreEngine } from "../knowledge/store-engine.js";
import { organizeParagraph, paragraphCapacity } from "./organize-paragraph.js";
import type { createMemoryInference } from "./memory-inference.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it.each(["unconfigured", "ready", "verification-failed"] as const)("organizes a new paragraph with %s decisions", async mode => {
  const dataDir = mkdtempSync(join(tmpdir(), "varin-organize-"));
  roots.push(dataDir);
  const store = await openKnowledgeStoreEngine({ dataDir, workspaceId: "bot", hostId: "host", scope: "bot", embedding: null });
  const userStore = await openKnowledgeStoreEngine({ dataDir, workspaceId: "user", hostId: "host", scope: "user", embedding: null });
  try {
    const user = (await userStore.createKnowledgeIfAbsent({ scope: "user", status: "accepted", content: "Use window seats", trigger: "train booking",
      memory: { origin: "user", formedAt: 10, reviewedAt: 10 } })).knowledge;
    const model = (await store.createKnowledgeIfAbsent({ scope: "bot", status: "accepted", content: "Use invoices by mail", trigger: "reimbursement",
      memory: { origin: "model", formedAt: 20, reviewedAt: 20 } })).knowledge;
    const ready = mode !== "unconfigured";
    const statements = [{ owner: "bot", text: "During client visits offer a printout", trigger: "client visit" },
      { owner: "user", text: "The user files invoices online", trigger: "reimbursement" }];
    type Work = { workId: string; recipe: unknown; decision: number[] | null };
    const work = new Map<string, Work>();
    const prompts: string[] = [];
    const judgments: Array<{ stage: string; messages: string[] }> = [];
    const binding = { configuration: { contextWindowTokens: 8192, maxOutputTokens: 2048 } } as never;
    const decision = ready ? { status: "ready" as const, binding: { configurationId: "fixture", contextWindowTokens: 4096 } as never }
      : { status: "unconfigured" as const };
    const inference = {
      find: async (id: string) => work.get(id) ?? null,
      noDecision: async (row: Work) => { row.decision = []; return row; },
      admit: async ({ key, recipe }: { key: string; recipe: unknown }) => {
        const row = { workId: "memory-work:" + key, recipe, decision: null };
        work.set(key, row);
        return row;
      },
      decide: async (row: Work, input: { questions: FastDecisionQuestion[]; materials: { text: string }[] }, _binding: unknown,
        project: ((result: Pick<HarnessFastDecisionResult, "answers">) => number[]) | undefined) => {
        judgments.push({ stage: row.workId, messages: input.materials.map(material => material.text) });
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
          ...(!ready ? { labels: { 1: "overturned", 2: "overturned" } } : {}),
          revised: [], merged: [], new: statements,
        }) };
      },
      reject: async () => { throw new Error("Unexpected rejection"); },
    } as unknown as ReturnType<typeof createMemoryInference>;
    const result = await organizeParagraph(inference, { scopeId: "bot:fixture", key: "fixture", binding, decision, findDuplicates: async () => [],
      plan: {
        paragraph: { threadId: "thread", branchId: "branch", firstId: "m1", lastId: "m2" },
        messages: [{ id: "m1", role: "assistant", text: "Maybe use aisle seats. Client visits require printouts." },
          { id: "m2", role: "user", text: "We file invoices online now." }],
        rows: [user, model], destinations: ["bot", "user"], pairs: [],
      },
    });
    const commit = async (scope: "bot" | "user") => {
      const mutation = result.changes.get(scope)!;
      return (scope === "bot" ? store : userStore).organizeMemory(mutation, { id: result.workId, intent: JSON.stringify(mutation) });
    };
    const record = await commit("bot");
    expect(await store.getOrganizerProgress("history-cursor:branch")).toBeNull();
    expect(await commit("bot")).toEqual(record);
    const shared = await commit("user");
    await store.advanceMemoryCursor({ branchId: "branch", expected: null, head: "m2", workId: result.workId, recallKeys: [] });
    expect(record.archived).toEqual([model.id]);
    expect(shared.conflicts).toEqual([user.id]);
    expect((await userStore.getKnowledge(user.id))?.invalidAt).toBeUndefined();
    expect(await userStore.listMemoryConflicts()).toMatchObject([{ id: user.id, paragraph: { firstId: "m1", lastId: "m2" } }]);
    expect(record.added).toHaveLength(1);
    expect(record.decision).toBe(mode === "verification-failed" ? "failed" : mode);
    expect(prompts.some(prompt => /\b(delete|archive|retire)\b/i.test(prompt))).toBe(false);
    expect(prompts).toHaveLength(1);
    expect(judgments).toHaveLength(ready ? 2 : 0);
    if (ready) expect(judgments[1]?.messages[0]).toBe(judgments[0]?.messages[0]);
  } finally { await userStore.close(); await store.close(); }
});

it("sizes paragraphs to the smaller classifier window after reserving model output", () => {
  const binding = { configuration: { contextWindowTokens: 8192, maxOutputTokens: 1000 } } as never;
  const decision = { status: "ready", binding: { contextWindowTokens: 4096, perQuestionContextWindowTokens: 2048 } } as never;
  expect(paragraphCapacity(binding, decision)).toEqual({ output: 409, evidence: 974 });
  expect(paragraphCapacity(binding, null).evidence).toBeGreaterThan(4000);
});
