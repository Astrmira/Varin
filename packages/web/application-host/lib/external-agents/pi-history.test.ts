import { appendFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createPiSessionReader } from './pi-history.js';

it('pages the active Pi branch across byte boundaries and invalidates offsets when the branch changes', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'varin-pi-history-'));
  try {
    const root = await realpath(directory), nativeId = path.join(root, 'session.jsonl');
    const image = { type: 'image', data: 'aW1hZ2U=', mimeType: 'image/png' };
    const message = (id: string, parentId: string | null, value: string, attachment?: typeof image) =>
      ({ type: 'message', id, parentId, message: { role: 'user', content: [{ type: 'text', text: value }, ...(attachment ? [attachment] : [])] } });
    const firstText = '你好'.repeat(30000);
    const first = message('u0', null, firstText, image);
    const turns = Array.from({ length: 23 }, (_, index) => message(`u${index + 1}`, `u${index}`, '相同输入'));
    const encode = (entries: unknown[]) => entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
    await writeFile(nativeId, encode([
      { type: 'session', id: 'session', cwd: root }, first,
      message('abandoned', 'u0', '其他分支'), ...turns,
    ]));
    const reader = createPiSessionReader();
    const read = async (cursor?: string) => {
      const page = await reader(root, 'pi', { action: 'read', nativeId, namespace: 'pi', ...(cursor ? { cursor } : {}) },
        async cwd => cwd === root);
      if (page.action !== 'read') throw new Error('Expected Pi history');
      return page;
    };
    const latest = await read();
    expect(latest.turns.map(turn => turn.nativeId)).toEqual(turns.slice(3).map(turn => turn.id));
    const earlier = await read(latest.nextCursor);
    expect(earlier.turns.map(turn => turn.nativeId)).toEqual(['u0', 'u1', 'u2', 'u3']);
    expect(earlier.turns[0]?.items[0]?.text).toBe(firstText);
    expect(earlier.turns[0]?.items[0]?.images).toEqual([{ data: image.data, mimeType: image.mimeType }]);
    const complete = await reader(root, 'pi', { action: 'read', nativeId, namespace: 'pi', complete: true }, async cwd => cwd === root);
    expect(complete).toMatchObject({ action: 'read', turns: ['u0', ...turns.map(turn => turn.id)].map(nativeId => ({ nativeId })) });
    expect(complete).not.toHaveProperty('nextCursor');
    await appendFile(nativeId, encode([message('branch-tip', 'u1', '切回原分支')]));
    const branched = await read();
    expect(branched.turns.map(turn => turn.nativeId)).toEqual(['u0', 'u1', 'branch-tip']);
    await expect(read(latest.nextCursor)).rejects.toMatchObject({ code: 'native_history_changed' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
