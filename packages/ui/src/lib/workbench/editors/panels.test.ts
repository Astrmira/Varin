import { expect, test, vi } from 'vitest';
import { getWorkbenchPanelSession } from './panels';

test('publishes panel problems and output independently of layout and sibling workspaces', () => {
  const panels = getWorkbenchPanelSession();
  const workspaceId = 'panel-updates';
  const other = vi.fn();
  const listener = vi.fn();
  const unsubscribeOther = panels.subscribe('another-workspace', other);
  const unsubscribe = panels.subscribe(workspaceId, listener);
  expect(panels.getSnapshot(workspaceId)).toMatchObject({ problems: { status: 'empty' }, output: { status: 'empty' } });
  panels.setLayout(workspaceId, { visible: true, activePanelId: 'problems' });
  const { layout } = panels.getSnapshot(workspaceId);
  panels.setProblems(workspaceId, { status: 'failure', errorMessage: 'diagnostics unavailable' });
  panels.setOutput(workspaceId, { status: 'failure', errorMessage: 'channel unavailable' });
  expect(listener).toHaveBeenCalledTimes(3);
  expect(other).not.toHaveBeenCalled();
  const snapshot = panels.getSnapshot(workspaceId);
  expect(snapshot.layout).toBe(layout);
  expect(snapshot.problems).toEqual({ status: 'failure', errorMessage: 'diagnostics unavailable' });
  expect(snapshot.output).toEqual({ status: 'failure', errorMessage: 'channel unavailable' });
  unsubscribe();
  unsubscribeOther();
});
