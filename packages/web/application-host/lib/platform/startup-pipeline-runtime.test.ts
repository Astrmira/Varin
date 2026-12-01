import { describe, expect, it, vi } from 'vitest';

import { createStartupPipelineRuntime } from './startup-pipeline-runtime.js';

describe('startup pipeline runtime', () => {
  it.each(['bound', 'failed'] as const)('settles startup when the listener is %s', async listener => {
    const order: string[] = [];
    const runtime = createStartupPipelineRuntime({
      createTerminalRuntime: () => ({
        attachTerminalSession: () => null,
        createTerminalSession: async () => { throw new Error('not used'); },
        inspectSession: () => null,
        subscribeCommands: () => ({ dispose: () => undefined }),
        activity: () => ({ sessions: 0, preparing: 0, stopping: 0 }),
        beginDraining: () => { order.push('terminal.draining'); },
        shutdown: async () => { order.push('terminal.stop'); },
      }),
      createDictationRuntime: () => ({
        stop: async () => { order.push('dictation.stop'); },
        activity: () => ({ state: 'cold', pendingRequests: 0, sessions: 0, warm: false }),
      }),
      createServerStartupRuntime: () => ({
        resolveBindHost: () => '127.0.0.1',
        startListeningAndMaybeTunnel: async ({ onBound }) => {
          order.push('listen');
          if (listener === 'failed') throw new Error('bind failed');
          onBound?.(3901);
          order.push('tunnel');
          return { activePort: 3901 };
        },
        announceReady: port => { order.push(`ready:${port}`); },
        attachProcessHandlers: () => {
          order.push('handlers');
          return () => {};
        },
      }),
    });

    const options = {
      app: {},
      staticRoutesRuntime: { registerStaticRoutes: vi.fn() },
      apiOnly: false,
      tunnelRuntimeContext: {
        setActivePort: (port: number) => order.push(`port:${port}`),
      },
      process: {},
      crypto: {},
      server: {},
      attachSignals: false,
    } as unknown as Parameters<typeof runtime.run>[0];
    if (listener === 'failed') {
      await expect(runtime.run(options)).rejects.toThrow('bind failed');
      expect(order).toEqual(['listen', 'terminal.draining', 'terminal.stop', 'dictation.stop']);
    } else {
      const started = await runtime.run(options);
      expect(order).toEqual(['listen', 'port:3901', 'tunnel', 'handlers']);
      started.announceReady();
      expect(order.at(-1)).toBe('ready:3901');
    }
  });
});
