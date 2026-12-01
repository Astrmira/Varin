import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { startCloudflareQuickTunnel } from './cloudflare-tunnel.js';

const fixtures = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('child_process', () => ({
  spawn: fixtures.spawn,
  spawnSync: () => ({ status: 0, stdout: 'cloudflared fixture' }),
}));
vi.mock('./tunnels/executable-search.js', () => ({
  createExecutableSearchEnv: () => ({}),
  resolveExecutableLaunchTarget: () => ({ command: 'cloudflared-fixture', env: {} }),
}));

it.each(['exit', 'cancel'])('settles a quick tunnel %s before publication after the child closes', async reason => {
  const child = Object.assign(new EventEmitter(), {
    pid: 1,
    exitCode: null as number | null,
    signalCode: null,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  let announce!: () => void;
  const spawned = new Promise<void>(resolve => { announce = resolve; });
  fixtures.spawn.mockImplementationOnce(() => { announce(); return child; });
  const cancellation = new AbortController();
  const launch = startCloudflareQuickTunnel({ originUrl: 'http://127.0.0.1:3000', signal: cancellation.signal });
  const rejected = expect(launch).rejects.toThrow(reason === 'exit' ? 'code 0' : 'stopped');
  await spawned;
  try {
    if (reason === 'exit') {
      child.exitCode = 0;
      child.emit('exit', 0);
    } else {
      cancellation.abort(new Error('stopped'));
    }
    await Promise.resolve();
    if (reason === 'cancel') expect(child.kill).toHaveBeenCalledWith('SIGINT');
  } finally {
    child.emit('close', 0);
  }
  await rejected;
});
