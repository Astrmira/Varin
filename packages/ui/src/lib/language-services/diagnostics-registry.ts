import type { VarinLanguageDiagnostic } from '@varin/application-client';
import type { getWorkbenchPanelSession } from '@/lib/workbench/editors/panels';
import type { WorkbenchProblemsSnapshot } from '@/lib/workbench/editors/types';

export const EMPTY_DIAGNOSTICS: readonly VarinLanguageDiagnostic[] = [];

export function createLanguageDiagnostics(panels: ReturnType<typeof getWorkbenchPanelSession>) {
  type ResourceDiagnostics = {
    byProvider: Map<string, { generation: number; items: VarinLanguageDiagnostic[] }>;
    snapshot: readonly VarinLanguageDiagnostic[];
  };
  const workspaces = new Map<string, Map<string, ResourceDiagnostics>>();
  const listeners = new Set<() => void>();
  const emit = (): void => { for (const listener of listeners) listener(); };

  const publish = (workspaceId: string, resources: Map<string, ResourceDiagnostics>): void => {
    const items: Extract<WorkbenchProblemsSnapshot, { status: 'ready' }>['items'] = [];
    for (const { snapshot } of resources.values()) {
      for (const diagnostic of snapshot) {
        const { resource, message, severity, range } = diagnostic;
        if (severity === 'hint') continue;
        items.push({
          resourceId: resource.resourceId,
          message,
          severity: severity === 'error' || severity === 'warning' ? severity : 'info',
          ...(Number.isFinite(range.start.line) && { line: range.start.line + 1 }),
          ...(Number.isFinite(range.start.character) && { column: range.start.character + 1 }),
        });
      }
    }
    panels.setProblems(workspaceId, items.length ? { status: 'ready', items } : { status: 'empty' });
    emit();
  };

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get(workspaceId: string, resourceId: string): readonly VarinLanguageDiagnostic[] {
      return workspaces.get(workspaceId)?.get(resourceId)?.snapshot ?? EMPTY_DIAGNOSTICS;
    },
    replace(
      workspaceId: string,
      languageId: string,
      resourceId: string,
      items: VarinLanguageDiagnostic[],
      acceptedVersion: (resourceId: string, documentVersion: number) => boolean,
      owner?: { providerId: string; generation: number },
    ): void {
      const accepted = items.filter(item => acceptedVersion(item.resource.resourceId, item.documentVersion));
      if (items.length > 0 && accepted.length === 0) return;
      const providerId = owner?.providerId ?? items[0]?.providerId ?? 'legacy';
      const generation = owner?.generation ?? items[0]?.generation ?? 0;
      const key = `${languageId}\0${providerId}`;
      let resources = workspaces.get(workspaceId);
      let resource = resources?.get(resourceId);
      const previous = resource?.byProvider.get(key);
      if (previous && generation < previous.generation) return;
      if (!resource && !accepted.length) return;
      if (!resources) workspaces.set(workspaceId, resources = new Map());
      if (!resource) resources.set(resourceId, resource = { byProvider: new Map(), snapshot: EMPTY_DIAGNOSTICS });
      resource.byProvider.set(key, { generation, items: accepted });
      resource.snapshot = [...resource.byProvider.values()].flatMap(value => value.items);
      if (!resource.snapshot.length) resource.snapshot = EMPTY_DIAGNOSTICS;
      publish(workspaceId, resources);
    },
    reset(): void {
      const workspacesToClear = [...workspaces.keys()];
      workspaces.clear();
      for (const workspaceId of workspacesToClear) panels.setProblems(workspaceId, { status: 'empty' });
      if (workspacesToClear.length > 0) emit();
    },
  };
}
