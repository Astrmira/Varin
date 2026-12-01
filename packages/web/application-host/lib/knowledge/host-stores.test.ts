import { expect, it, vi } from 'vitest';
import { createHostKnowledgeStores } from './host-stores.js';
import { openWorkspaceKnowledge, type KnowledgeStore } from './store.js';

vi.mock('./store.js', () => ({ openWorkspaceKnowledge: vi.fn() }));

it('shares an admitted open and drains it if Host shutdown wins', async () => {
  let finish!: (store: KnowledgeStore) => void;
  const open = new Promise<KnowledgeStore>(resolve => { finish = resolve; });
  const close = vi.fn(async () => {});
  const onOpened = vi.fn();
  vi.mocked(openWorkspaceKnowledge).mockReturnValueOnce(open);
  const stores = createHostKnowledgeStores({
    dataDir: 'data', hostId: 'host', assertOwner: async () => {}, onOpened,
    onChanged: () => {}, onPlanChanged: () => {},
  });

  const first = stores.get('bot:original');
  const other = stores.get('bot:original');
  await Promise.resolve();
  expect(openWorkspaceKnowledge).toHaveBeenCalledTimes(1);
  const closing = stores.close();
  await expect(stores.get('bot:other')).rejects.toThrow('closing');
  const reads = Promise.allSettled([first, other]);
  finish({ close } as unknown as KnowledgeStore);
  await closing;

  expect((await reads).map(result => result.status)).toEqual(['rejected', 'rejected']);
  expect(close).toHaveBeenCalledTimes(1);
  expect(onOpened).not.toHaveBeenCalled();
});
