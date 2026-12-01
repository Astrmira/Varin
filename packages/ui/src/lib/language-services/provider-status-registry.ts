import type { VarinLanguageProviderStatus } from '@varin/application-client';

const keyFor = (workspaceId: string, languageId: string): string => `${workspaceId}\0${languageId}`;

const generationOf = (snapshot: VarinLanguageProviderStatus | undefined): number => (
  snapshot && 'generation' in snapshot && typeof snapshot.generation === 'number'
    ? snapshot.generation
    : -1
);

export function createLanguageProviderStatuses() {
  const listeners = new Set<() => void>();
  const snapshots = new Map<string, VarinLanguageProviderStatus>();
  const emit = () => { for (const listener of listeners) listener(); };

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get(workspaceId: string, languageId: string): VarinLanguageProviderStatus | undefined {
      return snapshots.get(keyFor(workspaceId, languageId));
    },
    replace(next: VarinLanguageProviderStatus): boolean {
      const key = keyFor(next.workspaceId, next.languageId);
      const current = snapshots.get(key);
      if (generationOf(next) >= 0 && generationOf(current) > generationOf(next)) return false;
      if (
        current?.status === next.status
        && generationOf(current) === generationOf(next)
        && ('message' in current ? current.message : '') === ('message' in next ? next.message : '')
        && JSON.stringify('features' in current ? current.features : undefined) === JSON.stringify('features' in next ? next.features : undefined)
      ) return true;
      snapshots.set(key, next);
      emit();
      return true;
    },
    reset(): void {
      if (snapshots.size === 0) return;
      snapshots.clear();
      emit();
    },
  };
}
