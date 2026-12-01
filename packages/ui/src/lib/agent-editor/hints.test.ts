import { expect, test, vi } from 'vitest';

import { threadHostKey as getRuntimeKey } from '@/stores/useThreadStore';
import { recordHintsFromToolCall } from './hints';
import { getAgentEditorSession } from './session';

test('keeps external-store snapshots stable until the hint state changes', () => {
  const session = getAgentEditorSession();
  const initial = session.getHints('workspace-a');
  expect(session.getHints('workspace-a')).toBe(initial);

  recordHintsFromToolCall({
    args: { path: 'src/example.ts' },
    runtimeKey: getRuntimeKey(),
    threadKey: 'session-a',
    toolCallId: 'tool-a',
    toolName: 'write',
    workspaceId: 'workspace-a',
    workspaceRoot: '/workspace',
  });

  const changed = session.getHints('workspace-a');
  expect(changed).not.toBe(initial);
  expect(changed).toHaveLength(1);
  const notified = vi.fn();
  const unsubscribe = session.subscribeHints('workspace-a', notified);
  recordHintsFromToolCall({
    args: { path: 'src/example.ts' },
    runtimeKey: getRuntimeKey(),
    threadKey: 'session-b',
    toolCallId: 'tool-b',
    toolName: 'write',
    workspaceId: 'workspace-b',
    workspaceRoot: '/workspace',
  });
  expect(session.getHints('workspace-a')).toBe(changed);
  expect(notified).not.toHaveBeenCalled();
  unsubscribe();
});
