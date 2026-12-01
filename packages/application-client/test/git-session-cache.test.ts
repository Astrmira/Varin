import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createGitHttpClient } from '../src/git-http.js';
import { switchRuntimeEndpoint } from '../src/transport/runtime-switch.js';

it('invalidates an in-flight Git status when its repository mutation finishes', async () => {
  let finishOldStatus!: (value: Response) => void;
  let requests = 0;
  const client = createGitHttpClient({
    url: (path) => `https://host.test${path}`,
    fetch: async (input) => {
      if (String(input).endsWith('/checkout')) return Response.json({ success: true });
      requests++;
      if (requests === 1) return new Promise(resolve => { finishOldStatus = resolve; });
      return Response.json({ current: 'after' });
    },
  });
  const before = client.getGitStatus('/repo');
  await client.checkoutBranch('/repo', 'after');
  assert.equal((await client.getGitStatus('/repo')).current, 'after');
  finishOldStatus(Response.json({ current: 'before' }));
  await before;
  assert.equal((await client.getGitStatus('/repo')).current, 'after');
  assert.equal(requests, 2);
});

it('cancels reads and rejects a follow-up write from a retired Git view', async () => {
  const requests: string[] = [];
  const options: Parameters<typeof createGitHttpClient>[0] = {
    bindToHost: true,
    url: path => path,
    fetch: async (input, init) => {
      requests.push(String(input));
      if (init?.method === 'POST') return Response.json({ success: true });
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    },
  };
  switchRuntimeEndpoint({ apiBaseUrl: 'https://first.example' });
  const old = createGitHttpClient(options);
  const read = assert.rejects(old.getGitLog('/repo'), { name: 'AbortError' });
  switchRuntimeEndpoint({ apiBaseUrl: 'https://second.example' });
  await read;
  await assert.rejects(old.checkoutBranch('/repo', 'new'), { name: 'AbortError' });
  await createGitHttpClient(options).checkoutBranch('/repo', 'new');
  assert.deepEqual(requests, ['/api/git/log', '/api/git/checkout']);
});
