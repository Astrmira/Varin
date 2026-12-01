import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { parseRecoveryStorageWorkspaceListResult } from "@varin/extension-contract";
import { createDocumentAuthority, type DocumentAuthority } from "../documents/authority.js";
import { createKernelClient, type KernelClient } from "../kernel/kernel-client.js";
import { KernelRecoveryContentStore, KernelRecoveryStore, createKernelRecoveryDirectFacade } from "../kernel/kernel-recovery-store.js";
import { KernelStorageAdapter } from "../kernel/storage-adapter.js";
import { createWorkspaceRecoveryEngine, type CreateWorkspaceRecoveryEngineOptions } from "./journal-engine.js";

const extension = process.platform === "win32" ? ".exe" : "";
const kernelPath = process.env.VARIN_TEST_KERNEL_PATH ?? path.resolve(process.cwd(), "kernel", "target", "release", `varin-kernel${extension}`);
const buildVersion = JSON.parse(await fs.readFile(path.resolve(process.cwd(), "package.json"), "utf8")).version as string;
const hasReleaseKernel = await fs.stat(kernelPath).then(() => true).catch(() => false);
const roots: string[] = [];
const clients: KernelClient[] = [];
const authorities: DocumentAuthority[] = [];

afterEach(async () => {
  await Promise.all(authorities.splice(0).map((authority) => authority.dispose()));
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
  await Promise.allSettled(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

const catalogFiles = async (root: string): Promise<string[]> => {
  const result: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch(() => [])) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(target);
      else if (entry.name === "catalog.sqlite") result.push(target);
    }
  };
  await visit(root);
  return result;
};

it.skipIf(!hasReleaseKernel)("runs combined recovery and undo across a Rust-kernel restart without a TS recovery catalog", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "varin-kernel-combined-"));
  roots.push(root);
  const workspace = path.join(root, "workspace");
  const emptyWorkspace = path.join(root, "empty-workspace");
  const dataDir = path.join(root, "host-data");
  const storageRoot = path.join(root, "kernel-storage");
  const threadId = "durable-combined-thread";
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(emptyWorkspace, { recursive: true });
  const note = path.join(workspace, "note.txt");
  await fs.writeFile(note, "before\n");

  let leaf: string | null = "assistant-1";
  let loseNavigationResponse = true;
  const documents = createDocumentAuthority({
    hostId: "durable-combined-host", dataDir,
    isAllowedRoot: async (candidate) => candidate === await fs.realpath(workspace) || candidate === await fs.realpath(emptyWorkspace),
    isTrusted: async () => true,
  });
  authorities.push(documents);
  const { workspaceId } = await documents.resolveWorkspace({ path: workspace });
  await documents.resolveWorkspace({ path: emptyWorkspace });
  const navigation: CreateWorkspaceRecoveryEngineOptions["sessionNavigation"] = {
    prepare: async () => ({
      expectedLeafId: leaf,
      targetLeafId: "leaf-before",
      removedEntryIds: ["user-1", "assistant-1"],
    }),
    prepareLeaf: async ({ targetLeafId }) => ({ expectedLeafId: leaf, targetLeafId }),
    commit: async ({ expectedLeafId, preparedTargetLeafId }) => {
      if (leaf === expectedLeafId) leaf = preparedTargetLeafId;
      else expect(leaf).toBe(preparedTargetLeafId);
      if (loseNavigationResponse) {
        loseNavigationResponse = false;
        throw new Error("simulated lost navigation response");
      }
      return {};
    },
    commitLeaf: async ({ expectedLeafId, preparedTargetLeafId }) => {
      expect(leaf).toBe(expectedLeafId);
      leaf = preparedTargetLeafId;
      return {};
    },
  };

  const open = async (cacheName: string) => {
    const client = createKernelClient({ hostId: "durable-combined-host", storageRoot, buildVersion, kernelPath, allowCargoDevRunner: false });
    clients.push(client);
    await client.start();
    const adapter = new KernelStorageAdapter({ client, hostId: "durable-combined-host", storageRoot, resolveWorkspaceRoot: async () => workspace });
    const content = new KernelRecoveryContentStore(adapter, path.join(root, cacheName));
    adapter.bindFileStore(content);
    const store = new KernelRecoveryStore(adapter, content);
    const base = createWorkspaceRecoveryEngine({ authorityId: "durable-combined-host", dataDir, documents, durableRecoveryStore: store, fileStore: content, sessionNavigation: navigation });
    const engine = createKernelRecoveryDirectFacade(base, store, {
      authorityId: "durable-combined-host",
      listWorkspaceRegistrations: () => documents.listWorkspaceRegistrations(),
    });
    documents.bindDurableMutationStorage((id, operation) => engine.withWorkspaceStorage(
      id, { mode: "exclusive", purpose: "document-mutation", create: true }, operation,
    ));
    return { adapter, client, engine, store };
  };

  let runtime = await open("cache-first");
  expect(await runtime.engine.storageStatus(workspaceId)).toMatchObject({
    status: "ready",
    storage: { scope: "workspace", workspaceId, location: { mode: "application-data" }, locationSource: "global", state: "ready" },
  });
  expect(await runtime.engine.listStorageWorkspaces()).toEqual({ status: "ready", workspaces: [] });
  expect(await runtime.engine.status(workspaceId)).toMatchObject({
    status: "ready",
    capabilities: { storageManagement: false },
    storage: { location: { mode: "application-data" }, locationSource: "global" },
  });
  expect(await runtime.engine.setStorageLocation({ workspaceId, location: { mode: "workspace-local" } })).toMatchObject({
    status: "failed",
    failure: { code: "unavailable" },
  });
  expect(await runtime.engine.setDefaultStorageLocation({ mode: "workspace-adjacent" })).toMatchObject({
    status: "failed",
    failure: { code: "unavailable" },
  });
  expect(await runtime.engine.clearStorageLocationOverride(workspaceId)).toMatchObject({
    status: "failed",
    failure: { code: "unavailable" },
  });
  await runtime.engine.recordTurnStart({
    activeWriterScopes: [], executionId: "execution-1", provenance: "caused-by", runtimeGeneration: 1,
    conversation: { kind: "thread", threadId, branchId: "branch-1" }, userEntryId: "user-1", workerId: "worker-1", workspaceId,
  });
  const mutation = {
    executionId: "execution-1", mutationId: "mutation-1", path: note, toolCallId: "tool-1",
    toolName: "write" as const, workspaceId,
  };
  expect(await runtime.engine.recordMutationBefore(mutation)).toMatchObject({ status: "ready", recorded: true });
  await fs.writeFile(note, "after\n");
  expect(await runtime.engine.recordMutationAfter({ ...mutation, succeeded: true })).toMatchObject({ status: "ready", recorded: true });
  const secondMutation = { ...mutation, mutationId: "mutation-2", toolCallId: "tool-2" };
  expect(await runtime.engine.recordMutationBefore(secondMutation)).toMatchObject({ status: "ready", recorded: true });
  await fs.writeFile(note, "after-twice\n");
  expect(await runtime.engine.recordMutationAfter({ ...secondMutation, succeeded: true })).toMatchObject({ status: "ready", recorded: true });
  expect(await runtime.engine.recordTurnSettled({
    activeWriterScopes: [], assistantEntryId: "assistant-1", executionId: "execution-1",
    mutationObserved: true, observationComplete: true, observedResourceIds: ["note.txt"],
    provenance: "caused-by", workspaceId,
  })).toMatchObject({ status: "ready", binding: { status: "ready", unrecordedResourceIds: [] } });

  const inventory = parseRecoveryStorageWorkspaceListResult(await runtime.engine.listStorageWorkspaces());
  if (inventory.status !== "ready") throw new Error(inventory.failure.message);
  expect(inventory.workspaces.map((item) => item.workspaceId)).toEqual([workspaceId]);
  const history = inventory.workspaces[0]!;
  expect(history.checkpointCount).toBe(1);
  expect(history.byteLength).toBeUndefined();
  expect(history.objectCount).toBeUndefined();
  expect(history.lastActivityAt).not.toBeNull();
  expect(await runtime.engine.cleanupStorage({ workspaceId })).toMatchObject({ status: "ready", result: { status: "complete" } });

  const prepared = await runtime.engine.prepareCombinedRecovery({ entryId: "user-1", conversation: { kind: "thread", threadId, branchId: "branch-1" }, workspaceId });
  expect(prepared).toMatchObject({ status: "ready", plan: { affectedPaths: ["note.txt"], coverage: "ready" } });
  if (prepared.status !== "ready") throw new Error("combined recovery was not prepared");
  const applied = await runtime.engine.applyCombinedRecovery({
    confirmedConflicts: [], conflictPolicy: "abort", expectedRevision: prepared.plan.revision, operationId: prepared.plan.id,
  });
  expect(applied).toMatchObject({ status: "failed", failure: { code: "navigation-conflict" } });
  expect(await fs.readFile(note, "utf8")).toBe("before\n");
  expect(await runtime.engine.getCombinedOperation(prepared.plan.id)).toMatchObject({ status: "ready", operation: { state: "navigating-conversation" } });
  expect(await catalogFiles(dataDir)).toEqual([]);

  await runtime.engine.dispose();
  await runtime.adapter.dispose();
  await runtime.client.close();
  clients.splice(clients.indexOf(runtime.client), 1);
  await fs.rm(path.join(root, "cache-first"), { recursive: true, force: true });

  runtime = await open("cache-second");
  await runtime.engine.resumeCombinedOperations();
  expect(await runtime.engine.getCombinedOperation(prepared.plan.id)).toMatchObject({ status: "ready", operation: { state: "complete" } });
  const undo = await runtime.engine.prepareCombinedUndo(prepared.plan.id);
  expect(undo.status).toBe("ready");
  if (undo.status !== "ready") throw new Error("combined undo was not prepared");
  const undone = await runtime.engine.applyCombinedRecovery({
    confirmedConflicts: [], conflictPolicy: "abort", expectedRevision: undo.plan.revision, operationId: undo.plan.id,
  });
  expect(undone).toMatchObject({ status: "ready", operation: { state: "complete", undoOf: prepared.plan.id } });
  expect(await fs.readFile(note, "utf8")).toBe("after-twice\n");
  expect(await catalogFiles(dataDir)).toEqual([]);

  const gbk = { encoding: 'gbk', bom: false, lineEnding: 'lf', defaultLineEnding: 'lf', source: 'explicit' } as const;
  const utf8 = { ...gbk, encoding: 'utf-8' };
  const assist = <T,>(observe: (context: Awaited<ReturnType<KernelRecoveryStore['workspaceStorageContext']>>) => Promise<T>) =>
    runtime.engine.withWorkspaceStorage(workspaceId, { mode: 'exclusive', purpose: 'format-recovery' }, observe);
  const sameBytes = await assist(async ({ fileStore, identity, root: physicalRoot }) => {
    const before = await fileStore.captureState(identity, physicalRoot, 'note.txt');
    await fileStore.applyState(identity, physicalRoot, 'note.txt', before.state, { expected: before.state, textFormat: gbk });
    return before.state;
  });
  const observeFormat = () => assist(({ fileStore, identity, root: physicalRoot }) =>
    fileStore.captureState(identity, physicalRoot, 'note.txt', { store: false }));
  expect(await observeFormat()).toMatchObject({ state: sameBytes, textFormat: gbk });
  // Supply the format-only change as an existing journal fact. The plan,
  // checkpoint safety image, receipts, and undo still go through the real kernel.
  runtime.store.listChanges = async () => ({ turns: [], changes: [{
    path: 'note.txt', before: sameBytes, after: sameBytes, beforeFormat: utf8, afterFormat: gbk,
    checkpointId: 'format-point', executionId: 'format-turn', mutationId: 'format-write', sequence: 0, toolName: 'file_edit',
  }] });
  const formatPlan = await runtime.engine.prepareCombinedRecovery({
    entryId: "user-1", conversation: { kind: "thread", threadId, branchId: "branch-1" }, workspaceId,
  });
  expect(formatPlan).toMatchObject({ status: 'ready', plan: { affectedPaths: ['note.txt'], conflicts: [] } });
  if (formatPlan.status !== 'ready') throw new Error('Format recovery was not prepared');
  const applyPlan = (plan: typeof formatPlan.plan) => runtime.engine.applyCombinedRecovery({
    confirmedConflicts: [], conflictPolicy: 'abort', expectedRevision: plan.revision, operationId: plan.id,
  });
  expect(await applyPlan(formatPlan.plan)).toMatchObject({ status: 'ready', operation: { state: 'complete' } });
  expect(await observeFormat()).toMatchObject({ state: sameBytes, textFormat: utf8 });
  const formatUndo = await runtime.engine.prepareCombinedUndo(formatPlan.plan.id);
  if (formatUndo.status !== 'ready') throw new Error('Format undo was not prepared');
  expect(await applyPlan(formatUndo.plan)).toMatchObject({ status: 'ready', operation: { state: 'complete' } });
  expect(await observeFormat()).toMatchObject({ state: sameBytes, textFormat: gbk });
  expect(await fs.readFile(note, 'utf8')).toBe('after-twice\n');

  await runtime.engine.dispose();
  await runtime.adapter.dispose();
});
