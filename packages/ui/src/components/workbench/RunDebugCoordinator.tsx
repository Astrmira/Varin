import React from 'react';
import { getActiveHostSession, subscribeRuntimeEndpointChanged } from '@varin/application-client';
import { toast } from '@/components/ui';
import { useI18n, type I18nKey } from '@/lib/i18n';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useWorkbenchWorkspaceId } from '@/lib/extensions/workbench-workspace';
import { attachEditorContext } from '@/lib/agent-editor/attach';
import { getRunDebugSession } from '@/lib/run-debug/session';
import { registerWorkbenchCommand } from '@/lib/workbench/editors/commands';
import { activeEditorTab } from '@/lib/workbench/editors/groups';
import { peekEditorWorkbench, subscribeEditorWorkbench } from '@/lib/workbench/editors/session';
import { textEditorSummaryFromViewState } from '@/lib/workbench/editors/view-state-core';
import { useThreadStore, selectedComposerKey } from '@/stores/useThreadStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { revealResourceInEditor } from '@/lib/agent-editor/navigation';
import { languageIdFromResourceId } from '@/lib/language-services/language-id';

const OWNER = 'varin.builtin.workbench';

const ATTACH_ERROR_KEYS = {
  'missing-test': 'workbench.attachment.missing-test',
  'missing-stack': 'workbench.attachment.missing-stack',
  'no-session': 'workbench.attachment.no-session',
  'missing-document': 'workbench.attachment.missing-document',
  'wrong-runtime': 'workbench.attachment.wrong-runtime',
} as const satisfies Record<string, I18nKey>;

export const RunDebugCoordinator: React.FC = () => {
  const { t } = useI18n();
  const apis = useRuntimeAPIs();
  const host = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getActiveHostSession, getActiveHostSession);
  const runtime = getRunDebugSession();
  const workspaceId = useWorkbenchWorkspaceId();
  const directory = useDirectoryStore((state) => state.currentDirectory);
  const sessionId = useThreadStore(state => selectedComposerKey(state));
  const workbench = React.useSyncExternalStore(
    subscribeEditorWorkbench,
    () => (workspaceId ? peekEditorWorkbench(workspaceId) : undefined),
    () => undefined,
  );
  const tab = workbench ? activeEditorTab(workbench) : undefined;
  const tabRef = React.useRef(tab);
  tabRef.current = tab;
  const activeViewId = tab?.viewId;
  const [, refreshDebugProjection] = React.useReducer((value: number) => value + 1, 0);
  React.useEffect(() => (
    workspaceId && activeViewId
      ? runtime.subscribeRunDebugEditorProjection(workspaceId, refreshDebugProjection)
      : () => undefined
  ), [activeViewId, runtime, workspaceId]);
  const debugProjection = workspaceId && activeViewId ? runtime.peekRunDebugEditorProjection(workspaceId) : undefined;
  const revealedFrameRef = React.useRef('');

  React.useEffect(() => {
    const frame = debugProjection?.currentDebugFrame;
    const owner = debugProjection?.debugOwner;
    if (!workspaceId || !directory || !frame?.resourceId || !owner) return;
    const key = `${workspaceId}\0${owner.sessionId}\0${owner.generation}\0${frame.id}`;
    if (revealedFrameRef.current === key) return;
    revealedFrameRef.current = key;
    revealResourceInEditor({
      workspaceId,
      workspaceRoot: directory,
      resourceId: frame.resourceId,
      line: frame.line,
      column: frame.column,
    });
  }, [debugProjection?.currentDebugFrame, debugProjection?.debugOwner, directory, workspaceId]);

  React.useEffect(() => {
    revealedFrameRef.current = '';
  }, [host, workspaceId]);

  React.useEffect(() => {
    const notify = (status: keyof typeof ATTACH_ERROR_KEYS) => {
      toast.error(t(ATTACH_ERROR_KEYS[status]));
    };
    const register = (id: string, invoke: () => void) => registerWorkbenchCommand(id, OWNER, () => {
      if (!host.controller.signal.aborted) invoke();
    });
    const dispose = [
      register('workbench.action.debug.start', () => {
        if (!workspaceId) return;
        const currentTab = tabRef.current;
        void apis.debug.start({
          workspaceId,
          ...(currentTab?.resourceId
            ? {
              program: currentTab.resourceId,
              languageId: languageIdFromResourceId(currentTab.resourceId),
            }
            : {}),
        });
      }),
      register('workbench.action.debug.stop', () => {
        if (!workspaceId) return;
        void apis.debug.stop({ workspaceId });
      }),
      register('workbench.action.debug.continue', () => {
        if (!workspaceId) return;
        void apis.debug.continue({ workspaceId });
      }),
      register('workbench.action.debug.pause', () => {
        if (!workspaceId) return;
        void apis.debug.pause({ workspaceId });
      }),
      register('workbench.action.debug.stepOver', () => {
        if (!workspaceId) return;
        void apis.debug.stepOver({ workspaceId });
      }),
      register('workbench.action.debug.stepInto', () => {
        if (!workspaceId) return;
        void apis.debug.stepIn({ workspaceId });
      }),
      register('workbench.action.debug.stepOut', () => {
        if (!workspaceId) return;
        void apis.debug.stepOut({ workspaceId });
      }),
      register('workbench.action.test.run', () => {
        if (!workspaceId) return;
        void apis.tests.run({ workspaceId });
      }),
      register('workbench.action.test.discover', () => {
        if (!workspaceId) return;
        void apis.tests.discover({ workspaceId });
      }),
      register('editor.debug.toggleBreakpoint', () => {
        const fallbackTab = tabRef.current;
        if (!workspaceId || !fallbackTab) return;
        const currentWorkbench = peekEditorWorkbench(workspaceId);
        const currentTab = (currentWorkbench ? activeEditorTab(currentWorkbench) : undefined) ?? fallbackTab;
        const line = textEditorSummaryFromViewState(currentTab.viewState)?.cursor.line ?? 1;
        void runtime.toggleRunDebugBreakpoint({ workspaceId, resourceId: currentTab.resourceId }, line).catch((error) => {
          if (!host.controller.signal.aborted) toast.error(error instanceof Error ? error.message : String(error));
        });
      }),
      register('varin.editor.attachTestFailure', () => {
        if (!sessionId || !workspaceId) {
          notify('no-session');
          return;
        }
        const failure = runtime.peekLastTestFailure(workspaceId);
        if (!failure) {
          notify('missing-test');
          return;
        }
        const result = attachEditorContext({
          threadKey: sessionId,
          workspaceId,
          resourceId: failure.resourceId ?? failure.id,
          kind: 'test-failure',
          diagnosticMessage: failure.message ?? failure.label,
          ...(typeof failure.line === 'number'
            ? {
              range: {
                startLine: failure.line,
                startColumn: 1,
                endLine: failure.line,
                endColumn: 1,
              },
            }
            : {}),
          ...(failure.stack ? { text: failure.stack } : {}),
          label: failure.label,
        });
        if ('status' in result && (result.status === 'wrong-runtime' || result.status === 'missing-document')) {
          notify(result.status);
        }
      }),
      register('varin.editor.attachStackFrame', () => {
        if (!sessionId || !workspaceId) {
          notify('no-session');
          return;
        }
        const frame = runtime.peekLastStackFrame(workspaceId);
        if (!frame) {
          notify('missing-stack');
          return;
        }
        const result = attachEditorContext({
          threadKey: sessionId,
          workspaceId,
          resourceId: frame.resourceId ?? tabRef.current?.resourceId ?? 'stack',
          kind: 'stack',
          diagnosticMessage: `${frame.name}:${frame.line}`,
          range: {
            startLine: frame.line,
            startColumn: frame.column,
            endLine: frame.line,
            endColumn: frame.column,
          },
          label: frame.name,
        });
        if ('status' in result && (result.status === 'wrong-runtime' || result.status === 'missing-document')) {
          notify(result.status);
        }
      }),
    ];
    return () => {
      for (const close of dispose) close();
    };
  }, [apis.debug, apis.tests, host, runtime, sessionId, t, workspaceId]);

  return null;
};
