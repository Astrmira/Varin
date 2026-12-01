import { threadHostKey as getRuntimeKey } from '@/stores/useThreadStore';
import { resourceIdFromWorkspacePath } from '@/lib/documents/path';
import type { AgentFileChangeHint, AgentFileChangeKind, ToolFileChange } from './types';
import { getAgentEditorSession } from './session';

const resourceIdForHint = (workspaceRoot: string, filePath: string): string | undefined => {
  const fromAbsolute = resourceIdFromWorkspacePath(workspaceRoot, filePath);
  if (fromAbsolute !== null) return fromAbsolute || undefined;
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return undefined;
  const segments = normalized.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return undefined;
  return segments.join('/');
};

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

const stringField = (record: Record<string, unknown>, keys: readonly string[]): string | undefined => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
};

const APPLY_PATCH_FILE = /^\*\*\*\s+(Add File|Update File|Delete File|Move to):\s+(.+)$/;

export const extractToolFileChanges = (toolName: string, args: unknown): ToolFileChange[] => {
  if (toolName === 'bash' || toolName === 'grep' || toolName === 'read') return [];
  if (!isRecord(args) && typeof args !== 'string') return [];
  if (toolName === 'apply_patch') {
    const patch = isRecord(args)
      ? stringField(args, ['patchText', 'patch_text', 'patch']) ?? ''
      : args;
    const found: ToolFileChange[] = [];
    for (const line of patch.split('\n')) {
      const match = line.match(APPLY_PATCH_FILE);
      if (!match) continue;
      const action = match[1];
      const path = match[2]?.trim();
      if (!path) continue;
      if (action === 'Move to') {
        const previous = found.at(-1);
        if (previous) {
          previous.kind = 'move';
          previous.fromPath = previous.path;
          previous.path = path;
        }
        continue;
      }
      found.push({
        path,
        kind: action === 'Delete File' ? 'delete' : action === 'Add File' ? 'write' : 'patch',
      });
    }
    return found;
  }
  if (!isRecord(args)) return [];
  const path = stringField(args, ['path', 'filePath', 'file_path', 'filename']);
  const fromPath = stringField(args, ['oldPath', 'old_path', 'from', 'source']);
  const toPath = stringField(args, ['newPath', 'new_path', 'to', 'dest', 'destination']);
  if (toolName === 'delete' || toolName === 'remove') {
    return path ? [{ path, kind: 'delete' }] : [];
  }
  if (toolName === 'move' || toolName === 'rename') {
    const from = fromPath ?? path;
    const to = toPath ?? path;
    if (!from || !to) return [];
    return [{ path: to, kind: 'move', fromPath: from }];
  }
  if (!path) return [];
  const kind: AgentFileChangeKind = toolName === 'write' ? 'write' : toolName === 'apply_patch' ? 'patch' : 'edit';
  return [{ path, kind }];
};

export const recordHintsFromToolCall = (input: {
  runtimeKey: string;
  threadKey: string;
  toolCallId: string;
  toolName: string;
  args: unknown;
  workspaceId: string;
  workspaceRoot: string;
  entryId?: string;
  at?: number;
}, session = getAgentEditorSession()): AgentFileChangeHint[] => {
  if (session.signal.aborted || input.runtimeKey !== getRuntimeKey()) return [];
  const recorded: AgentFileChangeHint[] = [];
  for (const change of extractToolFileChanges(input.toolName, input.args)) {
    const resourceId = resourceIdForHint(input.workspaceRoot, change.path);
    if (!resourceId) continue;
    const fromResourceId = change.fromPath
      ? resourceIdForHint(input.workspaceRoot, change.fromPath)
      : undefined;
    const hint: AgentFileChangeHint = {
      runtimeKey: input.runtimeKey,
      threadKey: input.threadKey,
      toolCallId: input.toolCallId,
      workspaceId: input.workspaceId,
      resourceId,
      kind: change.kind,
      at: input.at ?? Date.now(),
    };
    if (fromResourceId) hint.fromResourceId = fromResourceId;
    if (input.entryId) hint.entryId = input.entryId;
    const stored = session.recordHint(hint);
    if (stored) recorded.push(stored);
  }
  return recorded;
};
