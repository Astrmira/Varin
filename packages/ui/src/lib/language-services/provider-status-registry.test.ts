import { describe, expect, test, vi } from 'vitest';

import { createLanguageProviderStatuses } from './provider-status-registry';

const workspaceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('language provider status registry', () => {
  test('keeps the newest provider generation and exposes trigger capabilities', () => {
    const statuses = createLanguageProviderStatuses();
    const listener = vi.fn();
    const unsubscribe = statuses.subscribe(listener);
    statuses.replace({
      status: 'ready',
      workspaceId,
      languageId: 'typescript',
      providerId: 'fixture',
      generation: 3,
      features: { completionTriggerCharacters: ['.'] },
    });
    statuses.replace({
      status: 'ready',
      workspaceId,
      languageId: 'typescript',
      providerId: 'fixture',
      generation: 3,
      features: { completionTriggerCharacters: ['.', ':'] },
    });
    statuses.replace({
      status: 'absent',
      workspaceId,
      languageId: 'typescript',
      providerId: 'fixture',
      generation: 2,
    });
    expect(statuses.get(workspaceId, 'typescript')).toMatchObject({
      status: 'ready',
      generation: 3,
      features: { completionTriggerCharacters: ['.', ':'] },
    });
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
