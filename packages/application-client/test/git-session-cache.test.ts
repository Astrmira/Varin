import assert from 'node:assert/strict';
import { it } from 'node:test';
import { createGitHttpClient } from '../src/git-http.js';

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
