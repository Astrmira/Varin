import { afterEach, describe, expect, it } from "vitest";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openKnowledgeDatabase } from "../knowledge/database.js";
import { openKnowledgeStoreEngine } from "../knowledge/store-engine.js";
import { createKnowledgeContextRuntime } from "../knowledge/context-runtime.js";
import { memoryCandidates } from "./memory-candidates.js";
import { parseOrganization } from "./organization-result.js";
import { createBotHistory } from "./bot-history.js";
import { decisionBatchSize } from "./bot-recall.js";
import { createMemoryService } from "./memory-service.js";
import { createBotMemoryMetadata, type ConversationMemoryPolicy } from "./bot-memory-metadata.js";

const directories: string[] = [];
function temp() {
  const path = mkdtempSync(join(tmpdir(), "varin-bot-memory-"));
  directories.push(path);
  return path;
}
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
const paragraph = { threadId: "thread-1", branchId: "branch-1", firstId: "m2", lastId: "m4" };

describe("Bot memory paragraphs", () => {
  it("reports a damaged store and preserves its bytes", async () => {
    const dataDir = temp();
    const dir = join(dataDir, "knowledge", "host");
    mkdirSync(dir, { recursive: true });
    const filename = join(dir, "bot.tdb");
    const corrupt = Buffer.from("Deliberately corrupt fixture. The original must be preserved.");
    writeFileSync(filename, corrupt);
    await expect(openKnowledgeStoreEngine({ hostId: "host", workspaceId: "bot", scope: "bot", dataDir, embedding: null })).rejects.toThrow();
    expect(readFileSync(filename)).toEqual(corrupt);
  });

  it("upgrades a cold copy and keeps the original data and coverage intact", async () => {
    const original = temp(), copy = temp();
    const path = join(original, "knowledge", "host");
    mkdirSync(path, { recursive: true });
    const db = openKnowledgeDatabase(join(path, "bot.tdb"), { dim: 8, syncMode: "full" });
    const vector = Array(8).fill(0);
    const span = (id: string) => ({ kind: "history-item", id, revision: "hash", start: 1, end: 2,
      threadId: paragraph.threadId, branchId: paragraph.branchId, headId: paragraph.lastId });
    const id = db.insert(vector, { type: "knowledge", status: "accepted", scope: "bot", content: "Prefer side seats", trigger: "a booking",
      createdAt: 10, nature: "preference", source: { kind: "user-extracted", spans: [span("m2"), span("m4")] } });
    const inactive = db.insert(vector, { type: "knowledge", status: "dismissed", scope: "bot", content: "Old claim", trigger: "",
      createdAt: 12, forgottenAt: 20, source: { kind: "memory-organizer", spans: [span("m2")] } });
    db.insert(vector, { type: "organizer", key: "history-cursor:branch-1", status: "formed", updatedAt: 10, sourceKey: "m4" });
    db.close();
    const old = readFileSync(join(path, "bot.tdb"));
    cpSync(join(original, "knowledge"), join(copy, "knowledge"), { recursive: true });
    const upgraded = await openKnowledgeStoreEngine({ hostId: "host", workspaceId: "bot", scope: "bot", dataDir: copy, embedding: null });
    try {
      expect(await upgraded.getKnowledge(id)).toMatchObject({
        content: "Prefer side seats", memory: { origin: "user", formedAt: 10 }, source: { paragraphs: [paragraph] },
      });
      expect(await upgraded.getKnowledge(id)).not.toHaveProperty("nature");
      expect(await upgraded.getKnowledge(inactive)).toMatchObject({ status: "accepted", invalidAt: 12, forgottenAt: 20 });
      expect((await upgraded.getOrganizerProgress("history-cursor:branch-1"))?.sourceKey).toBe("m4");
      expect((await upgraded.oldestMemoryReviews(100, 4)).map(row => row.id)).toEqual([id]);
      expect(readFileSync(join(path, "bot.tdb"))).toEqual(old);
    } finally { await upgraded.close(); }
  });

  it("keeps scoped changes replayable until the shared Bot cursor is committed", async () => {
    const db = await openKnowledgeStoreEngine({ hostId: "host", workspaceId: "bot", scope: "bot", dataDir: temp(), embedding: null });
    try {
      const make = (content: string) => db.createKnowledgeIfAbsent({ scope: "bot", status: "accepted", content, trigger: "booking" });
      const original = (await make("Reserve a window seat")).knowledge;
      const conflicting = (await make("Book only with travel credits")).knowledge;
      const expected = (content: string) => ({ content, trigger: "booking", status: "accepted" as const, invalidAt: null });
      const change = { scope: "bot" as const, paragraph,
        inputs: [original, conflicting].map(row => ({ id: row.id, expected: expected(row.content) })),
        archived: [conflicting.id], reviewed: [], conflicts: [],
        outputs: [{ text: "Reserve an aisle seat", trigger: "booking", previous: [original.id] }],
        rejected: 0, decision: "unconfigured" as const };
      expect(await db.getOrganizerProgress("history-cursor:branch-1")).toBeNull();
      const origin = { id: "memory-work:organization", intent: JSON.stringify(change) };
      const result = await db.organizeMemory(change, origin);
      expect(await db.organizeMemory(change, origin)).toEqual(result);
      expect(await db.getOrganizerProgress("history-cursor:branch-1")).toBeNull();
      await db.advanceMemoryCursor({ branchId: paragraph.branchId, expected: null, head: paragraph.lastId, workId: origin.id, recallKeys: [] });
      expect((await db.listKnowledge({ activeOnly: true })).map(row => row.content)).toEqual(["Reserve an aisle seat"]);
      expect((await db.getKnowledge(result.revised[0]!))?.source?.paragraphs).toEqual([paragraph]);
      expect((await db.getOrganizerProgress("history-cursor:branch-1"))?.workId).toBe(origin.id);
      expect(await db.listMemoryOrganizations()).toEqual([result]);
    } finally { await db.close(); }
  });

  it("settles usable model output and counts unusable labels and bodies", () => {
    const json = (labels: unknown, revised: unknown[] = [], merged: unknown[] = []) => JSON.stringify({ labels, revised, merged, new: [] });
    const malformed = parseOrganization(json({ 1: "same:2", 2: "same:1", 3: "revise", 4: "overturned", 5: "same:4", 6: "same:99" },
      [{ id: 7, text: "unnecessary", trigger: "" }]), [1, 2, 3, 4, 5, 6]);
    expect([...malformed.labels.values()]).toEqual(["holds", "holds", "holds", "overturned", "overturned", "holds"]);
    expect(malformed.rejected).toBe(6);
    expect(() => parseOrganization("{", [1])).toThrow(SyntaxError);
    const value = parseOrganization(json({ 1: "holds", 2: "same:1", 3: "overturned" }, [],
      [{ ids: [1, 2], text: "Use offline signing", trigger: "Android release" }]), [1, 2, 3]);
    expect(value.merged[0]?.ids).toEqual([1, 2]);
  });

  it("keeps or accepts a pending user conflict independently of organization reports", async () => {
    const store = await openKnowledgeStoreEngine({ hostId: "host", workspaceId: "bot", scope: "bot", dataDir: temp(), embedding: null });
    try {
      const owner = { scope: "bot" as const, ownerId: "bot" };
      const memory = createMemoryService({ storeForScopeId: async () => store, userStore: async () => null, ownerForThread: async () => owner });
      const { item } = await memory.remember(owner, { content: "Public transport only", source: { kind: "user-correction" } });
      const add = (key: string) => store.organizeMemory({
        scope: "bot", paragraph, inputs: [{ id: item.id, expected: { content: item.content, trigger: item.trigger } }],
        reviewed: [], archived: [], conflicts: [item.id], pendingConflicts: [{ id: item.id, proposal: { text: "Taxi is allowed for early trains", trigger: "travel" } }],
        outputs: [], rejected: 0, decision: "unconfigured",
      }, { id: key, intent: key });
      await add("kept");
      await memory.resolveConflict(owner, item, (await memory.conflicts(owner))[0]!.at, "keep");
      expect(await memory.conflicts(owner)).toEqual([]);
      expect(await memory.organizations(owner)).toMatchObject([{ conflicts: [item.id] }]);
      await add("accepted");
      await memory.resolveConflict(owner, item, (await memory.conflicts(owner))[0]!.at, "accept");
      expect(await memory.conflicts(owner)).toEqual([]);
      const active = await memory.list(owner, { activeOnly: true });
      expect(active).toMatchObject([{ content: "Taxi is allowed for early trains", memory: { origin: "user" }, source: { paragraphs: [paragraph] } }]);
    } finally { await store.close(); }
  });

  it("carries the historical write policy through a split, including on a later fork", async () => {
    const branches = { original: ["public", "private", "reopen", "new"], fork: ["public", "private", "fork-new"] };
    const runtime = {
      async historyPage({ branchId, headId, afterId }: { branchId: keyof typeof branches; headId: string; afterId?: string }) {
        const history = branches[branchId];
        const end = history.indexOf(headId);
        const start = afterId ? history.indexOf(afterId) + 1 : 0;
        return { head: headId, previous: null, boundary_reset: Boolean(afterId) && (!start || start > end + 1),
          items: history.slice(start, end + 1).map(id => ({ id, thread_id: "thread", source: "user" })) };
      },
      async botHistory({ itemId }: { itemId: string }) { return { source: "user", content: itemId }; },
    };
    const history = createBotHistory(runtime as never);
    const shared = { recallShared: true, writeShared: true };
    const policy = { initial: shared, changes: [
      { heads: { original: "public" }, settings: { recallShared: false, writeShared: false } },
      { heads: { original: "reopen" }, settings: shared },
    ] };
    const read = (branchId: string, head: string, after = "public") => history.organizationReferences(branchId, head, after, policy)
      .then(rows => rows.map(row => [row.item.id, row.settings.writeShared]));
    expect(await read("original", "private")).toEqual([["private", false]]);
    expect(await read("original", "new")).toEqual([["private", false], ["reopen", false], ["new", true]]);
    expect(await read("fork", "fork-new")).toEqual([["private", false], ["fork-new", true]]);
  });

  it("imports legacy isolation without opening a new knowledge store", async () => {
    const old = { recallShared: false, writeShared: true,
      sharedBoundary: { heads: [{ branchId: "branch", head: "reopened" }] } };
    const reads: string[] = [];
    const metadata = createBotMemoryMetadata({
      async botMemoryPolicy(input) {
        if (input.imported) return input.imported as ConversationMemoryPolicy;
        return null;
      },
    }, async id => {
      reads.push(id);
      return { getOrganizerProgress: async () => ({ sourceKey: JSON.stringify(old) }) } as never;
    });
    expect(await metadata.readPolicy("thread")).toEqual({
      initial: { recallShared: false, writeShared: false },
      changes: [{ heads: { branch: "reopened" }, settings: { recallShared: false, writeShared: true } }],
    });
    expect(reads).toEqual(["thread:thread"]);
  });

  it("learns fixed classifier overhead instead of getting stuck with one item", () => {
    expect(decisionBatchSize([{ size: 1, elapsed: 150 }], 20, 250)).toBe(2);
    expect(decisionBatchSize([{ size: 1, elapsed: 150 }, { size: 2, elapsed: 160 }], 20, 250)).toBe(3);
    expect(decisionBatchSize([{ size: 1, elapsed: 110 }, { size: 5, elapsed: 310 }], 20, 250)).toBe(3);
  });

  it("uses both explicit query and work association without dropping older matches", async () => {
    const db = await openKnowledgeStoreEngine({ hostId: "host", workspaceId: "bot", scope: "bot", dataDir: temp(), embedding: null });
    try {
      const remember = (content: string) => db.createKnowledgeIfAbsent({ scope: "bot", status: "accepted", content, trigger: "",
        source: { kind: "user-extracted", paragraphs: [paragraph] } });
      const required = (await remember("安卓安装包采用离线签名")).knowledge;
      for (const text of ["蓝色横幅", "英文截图", "演示视频", "商店文案", "线下活动"]) await remember(text);
      const hits = await memoryCandidates({ sources: [{ scope: "bot", scopeId: "bot:scope", authority: db }],
        workspaceId: "bot:scope", views: ["安卓包怎么离线签名"], associated: { threadIds: [paragraph.threadId] }, perPath: 2 });
      expect(hits.find(hit => hit.row.id === required.id)?.paths).toContain("text:0");
    } finally { await db.close(); }
  });

  it.each([[true, true, ["bot", "user"]], [true, false, ["bot", "user", "session"]],
    [false, true, ["session"]], [false, false, ["session"]]] as const)(
    "recalls once per input with share settings (%s, %s)", async (recallShared, writeShared, expected) => {
      const db = {} as Awaited<ReturnType<typeof openKnowledgeStoreEngine>>;
      const calls: string[][] = [];
      const runtime = createKnowledgeContextRuntime({ getStore: async () => db, getUserStore: async () => db, getThreadStore: async () => db,
        settings: async () => ({ recallShared, writeShared }), recallForThread: async ({ sources }) => { calls.push(sources.map(source => source.scope)); return []; } });
      const request = { scopeId: "bot:scope", threadId: "thread", branchId: "branch", turn: "run:m1", query: "continue" };
      await runtime.knowledgeForThread(request);
      await runtime.knowledgeForThread({ ...request, query: "tool results changed" });
      await runtime.knowledgeForThread({ ...request, turn: "run:m2" });
      expect(calls).toEqual([expected, expected]);
    });
});
