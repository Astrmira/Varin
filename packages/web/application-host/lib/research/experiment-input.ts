import { isDeepStrictEqual } from 'node:util';
import type { KernelBranchState, LaunchSource } from '../kernel/protocol.generated.js';

export const CAPTURE_EXCLUDED_DIRECTORIES = [".git", ".varin"] as const;

export type ExperimentInputCapture = Omit<ExperimentInputSnapshot, "root">;

export interface ExperimentInputSnapshot {
  schemaVersion: 2;
  branchId: string;
  /** Immutable root returned by branch creation. This is the durable spec input. */
  root: string;
  sourceRoot: string | null;
  workspaceId: string;
  executionWorkspaceId: string;
  captureScopes: string[];
  capturedPathCount: number | null;
  inventoryFingerprint: string | null;
  /** The source file authority does not apply Git ignore rules. */
  source: ExperimentInputOrigin | { kind: 'managed-source'; selection: LaunchSource; origin: ExperimentInputOrigin;
    sourceBranchId: string; resourceEpoch: string };
  captureSemantics: {
    excludedDirectories: readonly [".git", ".varin"];
    gitignore: "not-applied";
    ignoredFilesIncluded: true;
  } | null;
  cwd?: string;
}
export type ExperimentInputOrigin = { kind: 'physical-capture' } | { kind: 'fixed-branch'; branchId: string; revision: number; root: string };

export interface ManagedExperimentInput {
  snapshot: ExperimentInputSnapshot;
  entries: Array<{
    path: string;
    state: KernelBranchState;
  }>;
}

export const normalizeExperimentPath = (value: string, label: string): string => {
  if (typeof value !== "string" || value.includes("\0")) throw new Error(`${label} is invalid`);
  const normalized = value.replaceAll("\\", "/");
  if (!normalized || normalized === ".") return "";
  const parts = normalized.split("/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized) || parts.includes("..")) {
    throw new Error(`${label} must stay inside the source root: ${value}`);
  }
  return parts.filter((part) => part && part !== ".").join("/");
};

export const parseCapturedExperimentState = (value: unknown, relative: string): KernelBranchState => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Kernel returned an invalid captured state for ${relative}`);
  }
  const state = value as Record<string, unknown>;
  switch (state.kind) {
    case "regular-file":
      if (typeof state.objectHash !== "string" || !/^(?:ranges-)?sha256-[0-9a-f]{64}$/.test(state.objectHash)
        || !Number.isSafeInteger(state.byteLength) || Number(state.byteLength) < 0
        || !Number.isSafeInteger(state.mode)) {
        throw new Error(`Kernel returned an invalid regular-file state for ${relative}`);
      }
      return {
        kind: "regular-file",
        objectHash: state.objectHash,
        byteLength: Number(state.byteLength),
        mode: Number(state.mode),
      };
    case "directory":
      return {
        kind: "directory",
        ...(Number.isSafeInteger(state.mode) ? { mode: Number(state.mode) } : {}),
      };
    case "symlink":
      if (typeof state.symlinkTarget !== "string") throw new Error(`Kernel returned an invalid symlink state for ${relative}`);
      return {
        kind: "symlink",
        symlinkTarget: state.symlinkTarget,
        ...(Number.isSafeInteger(state.mode) ? { mode: Number(state.mode) } : {}),
      };
    case "missing":
      throw new Error(`Captured source path disappeared: ${relative}`);
    case "unsupported":
      throw new Error(`Unsupported source file cannot be used as experiment input: ${relative}`);
    default:
      throw new Error(`Kernel returned an unknown captured state for ${relative}`);
  }
};

/** Decode source-owner facts once at the network boundary. Object bytes are verified by Storage. */
export function parseManagedExperimentInput(value: unknown): ManagedExperimentInput {
  const raw = value as ManagedExperimentInput;
  const snapshot = raw?.snapshot;
  if (!snapshot || snapshot.schemaVersion !== 2 || typeof snapshot.branchId !== 'string' || !snapshot.branchId
    || typeof snapshot.root !== 'string' || !/^sha256-[0-9a-f]{64}$/u.test(snapshot.root) || !snapshot.workspaceId || typeof snapshot.workspaceId !== 'string'
    || !snapshot.executionWorkspaceId || typeof snapshot.executionWorkspaceId !== 'string'
    || snapshot.sourceRoot !== null && typeof snapshot.sourceRoot !== 'string'
    || !Array.isArray(snapshot.captureScopes) || !snapshot.captureScopes.every(scope => typeof scope === 'string')
    || snapshot.capturedPathCount !== null && (!Number.isSafeInteger(snapshot.capturedPathCount) || snapshot.capturedPathCount < 0)
    || snapshot.inventoryFingerprint !== null && typeof snapshot.inventoryFingerprint !== 'string'
    || snapshot.cwd !== undefined && typeof snapshot.cwd !== 'string' || !Array.isArray(raw.entries)) throw new Error('Managed experiment input is unconfirmed');
  if (snapshot.source?.kind !== 'physical-capture' && (snapshot.source?.kind !== 'fixed-branch'
    || !snapshot.source.branchId || typeof snapshot.source.branchId !== 'string' || !Number.isSafeInteger(snapshot.source.revision) || snapshot.source.revision < 0
    || typeof snapshot.source.root !== 'string' || !/^sha256-[0-9a-f]{64}$/u.test(snapshot.source.root))) throw new Error('Managed experiment input origin is unconfirmed');
  if (snapshot.captureSemantics !== null && (!snapshot.captureSemantics
    || !isDeepStrictEqual(snapshot.captureSemantics.excludedDirectories, CAPTURE_EXCLUDED_DIRECTORIES)
    || snapshot.captureSemantics.gitignore !== 'not-applied' || snapshot.captureSemantics.ignoredFilesIncluded !== true))
    throw new Error('Managed experiment input capture semantics are unconfirmed');
  snapshot.captureScopes.forEach(scope => normalizeExperimentPath(scope, 'Experiment capture scope'));
  if (snapshot.cwd !== undefined) normalizeExperimentPath(snapshot.cwd, 'Experiment cwd');
  const names = new Set<string>();
  const entries = raw.entries.map(entry => {
    const name = normalizeExperimentPath(entry?.path, 'Experiment input path');
    if (names.has(name)) throw new Error('Managed experiment input has duplicate paths');
    names.add(name);
    return { path: name, state: parseCapturedExperimentState(entry.state, name) };
  });
  return { snapshot, entries };
}
