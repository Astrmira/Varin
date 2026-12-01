/** Sole durable owner of semantic inference admission and receipt facts.
 * Loaded only inside the existing private semantic storage process. */
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { remoteEmbeddingSpaceParts, type HarnessEmbedResult } from "@varin/protocol";
import { semanticInferenceOperationKey, type SemanticInferenceAdmission, type SemanticInferenceAdmissionResult,
  type SemanticInferenceFact, type SemanticInferenceFactFilter, type SemanticInferenceLedgerIdentity,
  type SemanticInferenceLedgerOpenOptions, type SemanticInferenceOperation, type SemanticInferenceSettlement } from "./inference-ledger-contract.js";
import type { SemanticInferenceReceipt } from "./runtime-inference.js";

import { openInferenceLedgerStore, type LedgerEntry as Entry } from './inference-ledger-store.js';
const invalid = (): never => { throw new Error("Invalid semantic inference ledger record"); };
const text = (value: unknown): string => typeof value === "string" && value.length > 0 ? value : invalid();
const integer = (value: unknown, minimum = 0): number => Number.isSafeInteger(value) && (value as number) >= minimum ? value as number : invalid();
const hash = (value: unknown): string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : invalid();

function identityOf(input: SemanticInferenceLedgerIdentity): SemanticInferenceLedgerIdentity {
  if (!input || input.protocol !== "openai-compatible" || !input.operation) return invalid();
  const source = input.operation;
  let operation: SemanticInferenceOperation;
  if (source.kind === "index-build" && source.stage === "document-embedding") {
    operation = { kind: source.kind, hostId: text(source.hostId), workspaceId: text(source.workspaceId),
      recipeId: text(source.recipeId), stage: source.stage };
  } else return invalid();
  if (!Array.isArray(input.inputHashes) || input.inputHashes.length === 0) return invalid();
  return { providerId: text(input.providerId), modelId: text(input.modelId), protocol: input.protocol,
    configurationId: text(input.configurationId), endpointHash: hash(input.endpointHash),
    credentialScopeHash: hash(input.credentialScopeHash), maxTokens: integer(input.maxTokens, 1),
    ...(input.dimensions === undefined ? {} : { dimensions: integer(input.dimensions, 1) }),
    operation, inputHashes: input.inputHashes.map(hash) };
}

function receiptOf(input: SemanticInferenceReceipt, identity: SemanticInferenceLedgerIdentity): SemanticInferenceReceipt {
  if (!input || input.providerId !== identity.providerId || input.modelId !== identity.modelId
    || input.configurationId !== identity.configurationId
    || input.purpose !== "index-document-embedding"
    || input.inputItems !== identity.inputHashes.length
    || !["not-started", "succeeded", "failed", "indeterminate", "delivery-blocked"].includes(input.state)
    || typeof input.attemptsKnown !== "boolean" || !input.usage
    || (input.usage.status === "known" && input.usage.inputTokens === undefined && input.usage.totalTokens === undefined)
    || (input.httpStatus !== undefined && input.httpStatus > 599)) return invalid();
  const usage = input.usage.status === "unknown" ? { status: "unknown" as const }
    : input.usage.status === "known" ? { status: "known" as const,
      ...(input.usage.inputTokens === undefined ? {} : { inputTokens: integer(input.usage.inputTokens) }),
      ...(input.usage.totalTokens === undefined ? {} : { totalTokens: integer(input.usage.totalTokens) }) } : invalid();
  const attemptDetails = input.attemptDetails?.map(attempt => ({
    ...(attempt.status === undefined ? {} : { status: integer(attempt.status, 100) }),
    ...(attempt.code === undefined ? {} : { code: text(attempt.code) }),
    ...(attempt.requestId === undefined ? {} : { requestId: text(attempt.requestId) }),
    ...(attempt.usage === undefined ? {} : { usage: {
      ...(attempt.usage.inputTokens === undefined ? {} : { inputTokens: integer(attempt.usage.inputTokens) }),
      ...(attempt.usage.totalTokens === undefined ? {} : { totalTokens: integer(attempt.usage.totalTokens) }),
    } }),
  }));
  return { ...(attemptDetails ? { attemptDetails } : {}), batchId: text(input.batchId), providerId: identity.providerId, modelId: identity.modelId,
    configurationId: identity.configurationId, purpose: input.purpose, inputItems: input.inputItems,
    inputBytes: integer(input.inputBytes), attempts: integer(input.attempts), attemptsKnown: input.attemptsKnown,
    state: input.state, usage, ...(input.httpStatus === undefined ? {} : { httpStatus: integer(input.httpStatus, 100) }) };
}

function resultOf(input: HarnessEmbedResult, entry: Entry): HarnessEmbedResult {
  const identity = entry.identity;
  const space = input?.space;
  if (!space || input.batchId !== entry.receipt.batchId || space.providerId !== identity.providerId
    || space.modelId !== identity.modelId || space.configurationId !== identity.configurationId
    || space.protocol !== identity.protocol || space.maxTokens !== identity.maxTokens
    || !Number.isSafeInteger(space.dim) || space.dim < 1
    || (identity.dimensions !== undefined && space.dim !== identity.dimensions)
    || !Array.isArray(input.items) || input.items.length !== identity.inputHashes.length) return invalid();
  const expectedSpace = createHash("sha256").update(JSON.stringify(remoteEmbeddingSpaceParts({
    protocol: space.protocol, providerId: space.providerId, modelId: space.modelId,
    configurationId: space.configurationId, maxTokens: space.maxTokens, dimensions: space.dim,
  }))).digest("hex").slice(0, 16);
  if (space.spaceId !== expectedSpace) return invalid();
  const ids = new Set<string>();
  const items = input.items.map((item, index) => {
    if (!item || item.index !== index || !Array.isArray(item.vector) || item.vector.length !== space.dim
      || item.vector.some(value => typeof value !== "number" || !Number.isFinite(value)) || ids.has(item.id)) return invalid();
    const id = text(item.id); ids.add(id);
    return { id, index, vector: [...item.vector] };
  });
  return { batchId: input.batchId, space: { providerId: identity.providerId, modelId: identity.modelId,
    protocol: identity.protocol, configurationId: identity.configurationId, maxTokens: space.maxTokens,
    dim: space.dim, spaceId: expectedSpace }, items };
}

const vectorBindingKey = (identity: SemanticInferenceLedgerIdentity): string => JSON.stringify([
  identity.providerId, identity.modelId, identity.protocol, identity.configurationId,
  identity.endpointHash, identity.dimensions ?? null, identity.maxTokens,
]);
const intentKey = (identity: SemanticInferenceLedgerIdentity): string => JSON.stringify([vectorBindingKey(identity), identity.inputHashes]);
const fact = (entry: Entry): SemanticInferenceFact => ({ key: entry.key, identity: entry.identity,
  receipt: entry.receipt, state: entry.state, hasResult: Boolean(entry.result),
  admissionNumber: entry.admissionNumber, noDispatchFinalized: entry.noDispatchFinalized,
  createdAt: entry.createdAt, updatedAt: entry.updatedAt });
const outcome = (entry: Entry): Exclude<SemanticInferenceAdmissionResult, { status: "admitted" }> => entry.result
  ? { status: "completed", result: entry.result, receipt: entry.receipt }
  : entry.state === "unknown" ? { status: "indeterminate", receipt: { ...entry.receipt, state: "indeterminate" } }
    : { status: "terminal", receipt: entry.receipt };
const retryableNoSend = (entry: Entry): boolean => entry.noDispatchFinalized && entry.state === "terminal"
  && entry.receipt.state === "not-started" && entry.receipt.attemptsKnown && entry.receipt.attempts === 0;

export function createSemanticInferenceLedgerEngine(options: SemanticInferenceLedgerOpenOptions) {
  if (!options || typeof options.dataDir !== "string" || !options.dataDir
    || typeof options.hostId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(options.hostId)) return invalid();
  // Deliberately a sibling of semantic/, not inside the removable derived cache.
  const directory = join(options.dataDir, "knowledge", options.hostId, "semantic-inference");
  let tail: Promise<unknown> = Promise.resolve();
  let closing: Promise<void> | null = null;
  let closed = false;
  // Only requests owned by this live process can hold up another index pass.
  // Recovered receipts do not block recomputation; publication/removal retires inactive facts.
  const active = new Map<string, Entry>();
  const enqueue = <T>(operation: () => T): Promise<T> => {
    if (closed || closing) return Promise.reject(new Error("Semantic inference ledger is closed"));
    const result = tail.then(operation); tail = result.then(() => undefined, () => undefined); return result;
  };
  const decode = (payload: unknown): Entry => {
    const value = payload as Entry | null;
    if (!value || !["semantic-inference", "semantic-inference-attempt"].includes(value.type)
      || (value.state !== "unknown" && value.state !== "terminal") || typeof value.noDispatchFinalized !== "boolean") return invalid();
    const identity = identityOf(value.identity);
    const receipt = receiptOf(value.receipt, identity);
    if (identity.operation.hostId !== options.hostId || hash(value.key) !== semanticInferenceOperationKey(identity, receipt.purpose)
      || (value.state === "unknown") !== (receipt.state === "indeterminate")
      || !Number.isFinite(Date.parse(text(value.createdAt))) || !Number.isFinite(Date.parse(text(value.updatedAt)))) return invalid();
    const entry: Entry = { type: value.type, key: value.key, token: text(value.token), identity, receipt,
      state: value.state, hasResult: Boolean(value.result), admissionNumber: integer(value.admissionNumber, 1),
      noDispatchFinalized: value.noDispatchFinalized, createdAt: value.createdAt, updatedAt: value.updatedAt };
    if (entry.noDispatchFinalized && !retryableNoSend(entry)) return invalid();
    if (value.result) {
      if (receipt.state !== "succeeded" || !receipt.attemptsKnown) return invalid();
      entry.result = resultOf(value.result, entry);
    } else if (receipt.state === "succeeded") return invalid();
    return entry;
  };
  // Retirement belongs to the original admission, so re-enrolling a workspace
  // cannot cancel cleanup of an older request which has not stopped yet.
  const db = openInferenceLedgerStore(directory, decode, payload => text((payload as { token?: unknown } | null)?.token));
  const collectRetired = () => db.remove(db.retirements().filter(token => !active.has(token)));
  try { collectRetired(); }
  catch (error) {
    try { db.close(); }
    catch (closeError) { throw new AggregateError([error, closeError], "Inference retirement and close failed"); }
    throw error;
  }
  return {
    hostId: options.hostId,
    /** Called synchronously by the same private storage owner after an index checkpoint.
     * The index now owns these vectors, so neither their replay body nor its auxiliary receipt
     * needs another lifetime. Live work and unpublished results stay recoverable. */
    collectPublished(workspaceId: string, spaceId: string, contains: (inputHash: string) => boolean): number {
      if (closed || closing) return 0;
      const removed: string[] = [];
      for (const row of db.entries({ scopeId: workspaceId })) {
        const entry = db.decodeRow(row);
        if (active.has(entry.token)) continue;
        if (!entry.identity.inputHashes.every(contains)) continue;
        if (entry.result && entry.result.space.spaceId !== spaceId) continue;
        removed.push(entry.token);
      }
      return db.remove(removed);
    },
    retireScope(workspaceId: string): Promise<void> {
      return enqueue(() => {
        db.markRetired(text(workspaceId));
        collectRetired();
      });
    },
    admit(input: SemanticInferenceAdmission): Promise<SemanticInferenceAdmissionResult> {
      return enqueue(() => {
        const identity = identityOf(input?.identity);
        if (identity.operation.hostId !== options.hostId) return invalid();
        const receipt = receiptOf(input.receipt, identity);
        const key = hash(input.key);
        if (key !== semanticInferenceOperationKey(identity, receipt.purpose)
          || receipt.state !== "indeterminate" || receipt.attempts !== 0 || receipt.attemptsKnown) return invalid();
        const previous = db.byKey(key);
        if (previous) {
          // Completed vectors remain tied to their original credential scope.
          // Failed or interrupted computations can start a new recorded attempt.
          if (intentKey(previous.identity) !== intentKey(identity)
            || previous.receipt.inputBytes !== receipt.inputBytes) {
            throw new Error("Semantic inference operation intent changed");
          }
          if (previous.result && previous.identity.credentialScopeHash !== identity.credentialScopeHash) {
            throw new Error("Semantic inference completed credential scope changed");
          }
          if (previous.result || active.has(previous.token)) return outcome(previous);
        }
        if (identity.operation.kind === "index-build") {
          const hashes = new Set(identity.inputHashes);
          const binding = vectorBindingKey(identity);
          // Concurrent scans may regroup the same inputs. Join the existing
          // admission boundary while its request is still locally active.
          for (const prior of active.values()) {
            const origin = prior.identity.operation;
            if (origin.kind !== "index-build" || origin.hostId !== identity.operation.hostId
              || origin.workspaceId !== identity.operation.workspaceId || origin.recipeId !== identity.operation.recipeId
              || vectorBindingKey(prior.identity) !== binding) continue;
            if (prior.identity.inputHashes.some(item => hashes.has(item))) return outcome(prior);
          }
        }
        const token = randomUUID();
        const now = new Date().toISOString();
        const entry: Entry = { type: "semantic-inference", key, token, identity, receipt,
          state: "unknown", hasResult: false, admissionNumber: (previous?.admissionNumber ?? 0) + 1,
          noDispatchFinalized: false, createdAt: now, updatedAt: now };
        db.admit(entry, previous);
        active.set(token, entry);
        return { status: "admitted", token };
      });
    },
    settle(token: string, settlement: SemanticInferenceSettlement): Promise<void> {
      return enqueue(() => {
        const current = db.byToken(text(token));
        if (!current) throw new Error("Semantic inference admission token is unavailable");
        const receipt = receiptOf(settlement?.receipt, current.identity);
        if (receipt.batchId !== current.receipt.batchId || receipt.inputBytes !== current.receipt.inputBytes
          || (receipt.state === "succeeded" && (!receipt.attemptsKnown || !settlement.result))
          || (receipt.attemptsKnown && receipt.attempts === 0
            && (receipt.httpStatus !== undefined || receipt.usage.status !== "unknown"))
          || (settlement.noDispatchFinalized !== undefined && settlement.noDispatchFinalized !== true)
          || (settlement.transportStopped !== undefined && settlement.transportStopped !== true)
          || (settlement.noDispatchFinalized && (receipt.state !== "not-started" || !receipt.attemptsKnown || receipt.attempts !== 0))
          || (settlement.result && receipt.state !== "succeeded")) return invalid();
        const result = settlement.result ? resultOf(settlement.result, current) : undefined;
        if (current.state === "terminal") {
          if (JSON.stringify(current.receipt) !== JSON.stringify(receipt)
            || JSON.stringify(current.result) !== JSON.stringify(result)
            || current.noDispatchFinalized !== Boolean(settlement.noDispatchFinalized)) {
            throw new Error("Semantic inference settlement is already terminal");
          }
          active.delete(token);
          collectRetired();
          return;
        }
        const entry: Entry = { ...current, receipt, state: receipt.state === "indeterminate" ? "unknown" : "terminal", hasResult: Boolean(result),
          noDispatchFinalized: Boolean(settlement.noDispatchFinalized),
          updatedAt: new Date().toISOString(), ...(result ? { result } : {}) };
        db.settle(entry);
        if (entry.state === "terminal" || settlement.transportStopped) active.delete(token);
        else if (active.has(token)) active.set(token, entry);
        collectRetired();
      });
    },
    read(key: string) { return enqueue(() => { const current = db.byKey(hash(key)); return current ? outcome(current) : null; }); },
    list(filter: SemanticInferenceFactFilter = {}): Promise<SemanticInferenceFact[]> {
      return enqueue(() => {
        if ((filter.scopeId !== undefined && !text(filter.scopeId))
          || (filter.state !== undefined && filter.state !== "unknown" && filter.state !== "terminal")) return invalid();
        return Array.from(db.entries(filter), row => fact(db.decodeRow(row)));
      });
    },
    close(): Promise<void> {
      if (closed) return Promise.resolve();
      if (closing) return closing;
      closing = tail.then(() => { db.close(); closed = true; })
        .catch(error => { closing = null; throw error; });
      return closing;
    },
  };
}
export type SemanticInferenceLedgerEngine = ReturnType<typeof createSemanticInferenceLedgerEngine>;
