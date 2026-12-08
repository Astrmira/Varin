import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ExternalAgentConfiguration, ExternalAgentSettings, ExternalConversationSnapshot } from '@varin/application-client';
import type { KernelClient } from '../kernel/kernel-client.js';
import type { HarnessConnection } from './adapter.js';
import { connectCodex } from './codex.js';
import { ExternalAgentsService } from './service.js';
import { createPlatformEnvironmentRuntime } from '../platform/environment-runtime.js';

vi.mock('./codex.js', () => ({ connectCodex: vi.fn() }));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); vi.clearAllMocks(); });

async function fixture(options: { connect?: boolean; probeUnconfirmed?: boolean; directory?: string; environment?: ReturnType<typeof createPlatformEnvironmentRuntime>; deployment?: ConstructorParameters<typeof ExternalAgentsService>[0]['deployment'] } = {}) {
  const config: ExternalAgentConfiguration = { id: 'fixture', name: 'Fixture', harness: 'codex', command: process.execPath, args: [], enabled: true };
  let snapshot = {
    conversation: { id: 'external:test', configurationId: config.id, harness: 'codex', cwd: '/tmp', title: 'Test', revision: 1, createdAt: 1, updatedAt: 1, archived: false, pinned: false, deleted: false, needsReview: true },
    turns: [], items: [],
  } as unknown as ExternalConversationSnapshot;
  const settings: ExternalAgentSettings = { revision: 0, defaultAgent: null, agents: [config], capabilityCache: {} };
  let cacheGeneration = 0;
  const commands: Array<Record<string, unknown>> = [];
  let runtimeEvent: ((event: { stream: string }) => void) | undefined;
  const kernel = { handshake: { hostId: 'test' }, onAgentRuntimeEvent: vi.fn((listener: typeof runtimeEvent) => { runtimeEvent = listener; return () => {}; }), agentRuntimeRequest: vi.fn(async (_method: string, params: { command: Record<string, unknown> }): Promise<unknown> => {
    commands.push(params.command);
    if (params.command.action === 'settings') return settings;
    if (params.command.action === 'claim_capabilities') return ++cacheGeneration;
    if (params.command.action === 'inspect_capabilities') return cacheGeneration ? {
      generation: cacheGeneration, agentVersion: settings.capabilityCache!.fixture?.agentVersion,
    } : null;
    if (params.command.action === 'cache_capabilities') {
      if (params.command.generation !== cacheGeneration) return null;
      if (params.command.invalidate) cacheGeneration++;
      if (params.command.capabilities) settings.capabilityCache![String(params.command.configurationId)] = {
        capabilities: params.command.capabilities as never, agentVersion: String(params.command.agentVersion), cachedAt: Date.now(),
      };
      else delete settings.capabilityCache![String(params.command.configurationId)];
    }
    if (params.command.action === 'harness_thread_draft_bind') {
      const session = params.command.session as { sessionId: string; namespace: string };
      snapshot.conversation.sessionId = session.sessionId;
      snapshot.conversation.nativeNamespace = session.namespace;
    }
    if (params.command.action === 'harness_thread_draft_read') return { title: snapshot.conversation.title, binding: {
      configurationId: config.id, profileId: config.id, harness: config.harness, cwd: snapshot.conversation.cwd,
      source: null, session: snapshot.conversation.sessionId ? { sessionId: snapshot.conversation.sessionId, namespace: snapshot.conversation.nativeNamespace! } : null,
      capabilities: settings.capabilityCache?.fixture?.capabilities ?? null,
    } };
    return {};
  }) };
  const children: Array<{ end(): void; terminating: boolean }> = [];
  let probe = async () => 'fixture 1';
  const spawnConnection = vi.fn();
  const spawn = vi.fn(async (_command: string, args: string[], _options: { env?: NodeJS.ProcessEnv }) => {
    const npmView = args[0] === 'view';
    if (npmView || args.includes('--version')) {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stderr.end();
      const query = probe;
      const completion = new Promise<void>((resolve, reject) => { setTimeout(() => {
        if (options.probeUnconfirmed) reject(new Error('Version process still owned'));
        else void (npmView ? Promise.resolve('"1.2.3"') : query()).then(version => { stdout.end(`${version}\n`); resolve(); }, reject);
      }, 0); });
      return { stdout, stderr, completion, exitCode: 0, exitConfirmed: !options.probeUnconfirmed, release: vi.fn() };
    }
    spawnConnection();
    let end!: () => void;
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitConfirmed: false, terminating: false,
      completion: new Promise<void>((resolve) => { end = resolve; }),
      release: vi.fn(async () => {}), discardOutput: vi.fn(),
      requestTermination: vi.fn(async () => { child.terminating = true; }),
      end() { child.exitConfirmed = true; end(); },
    });
    children.push(child);
    return child;
  });
  let fail!: (error: Error) => void;
  let change!: () => void;
  let failure: Error | undefined;
  const stop = vi.fn(async () => {});
  vi.mocked(connectCodex).mockImplementation(async (peer) => {
    failure = undefined;
    return {
      sessionId: 'native-test', capabilities: { models: [], resume: true, images: true, steering: false, protocol: { name: 'test', agentVersion: 'fixture 1' } },
      get failure() { return failure; },
      onFailure(listener) { fail = (error) => { failure = error; listener(error); }; return () => {}; },
      onCapabilities(listener) { change = listener; return () => {}; },
      prompt: vi.fn(), stop, close: () => peer.close(),
    } as HarnessConnection;
  });
  const service = new ExternalAgentsService({ kernel: kernel as unknown as KernelClient, spawn: spawn as never,
    directory: options.directory ?? '/tmp/varin-service-portable', ...(options.environment ? { environment: options.environment } : {}),
    ...(options.deployment && { deployment: options.deployment }),
    resolveWorkspace: async () => ({ workspaceId: 'workspace', root: '/tmp' }) });
  cleanups.push(async () => {
    const close = service.close();
    for (const child of children) child.end();
    await close;
  });
  if (options.connect !== false) await service.connectThreadDraft('external:test', null);
  return { service, settings, config, sweep: () => (service as unknown as { sweepIdle(): Promise<void> }).sweepIdle(), commands, spawn: spawnConnection, spawnProgram: spawn, children, stop, kernel, fail: (error: Error) => fail(error), change: () => change(),
    setProbe(value: () => Promise<string>) { probe = value; },
    setSnapshot(value: Partial<ExternalConversationSnapshot>) { snapshot = { ...snapshot, ...value }; },
    get snapshot() { return snapshot; },
    durableEvent() { runtimeEvent?.({ stream: 'durable' }); },
  };
}

it('keeps existing external configurations visible while denying disallowed execution and installations', async () => {
  const { service, settings, config, spawnProgram } = await fixture({ connect: false, deployment: { profiles: ['pi'], managedInstalls: false } });
  const visible = await service.settings(undefined, undefined, true);
  expect(visible.agents).toContainEqual(config);
  expect(visible.detections).toContainEqual(expect.objectContaining({ id: config.id, code: 'deployment-policy-denied' }));
  expect(visible.discoveredAgentIds).not.toContain(config.id);
  for (const operation of [
    () => service.connectThreadDraft('external:test', null),
    () => service.detect(config.id),
    () => service.installations({ action: 'install', id: config.id }),
  ]) await expect(operation()).rejects.toMatchObject({ code: 'deployment-policy-denied', status: 403 });
  expect(spawnProgram).not.toHaveBeenCalled();
  expect(settings.agents).toEqual([config]);
});

it('uses the service PATH to find npm when a login shell resets PATH', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'varin-agent-path-'));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const bin = path.join(directory, 'bin');
  await mkdir(bin);
  const npm = path.join(bin, process.platform === 'win32' ? 'npm.CMD' : 'npm');
  await writeFile(npm, '# fixture', { mode: 0o755 });
  const shellPath = path.join(directory, 'shell-bin');
  const prefix = path.join(directory, 'npm-global');
  const environment = createPlatformEnvironmentRuntime({
    processLike: { platform: process.platform, env: { PATH: bin, HOME: directory, NPM_CONFIG_PREFIX: prefix } },
    spawnSyncFn: () => ({ status: 0, stdout: 'PATH=' + shellPath + '\0HOME=/shell-home\0NPM_CONFIG_PREFIX=/shell-prefix\0SHELL_ONLY=present\0' }) as never,
  });
  const f = await fixture({ connect: false, directory, environment });
  await f.service.installations({ action: 'check', id: 'pi' });
  await vi.waitFor(async () => {
    const { operations } = await f.service.installations({ action: 'state' });
    expect(operations[0]).toMatchObject({ status: 'succeeded', version: '1.2.3' });
  });
  expect(f.spawnProgram).toHaveBeenCalledWith(npm, ['view', '@earendil-works/pi-coding-agent@latest', 'version', '--json'], expect.objectContaining({
    env: expect.objectContaining({ HOME: directory, NPM_CONFIG_PREFIX: prefix, SHELL_ONLY: 'present' }),
  }));
  expect(f.spawnProgram.mock.calls[0]?.[2].env?.PATH?.split(path.delimiter)).toEqual(expect.arrayContaining([bin, shellPath]));
});

it('invalidates a fatal session and joins its old process tree before creating another connection', async () => {
  const f = await fixture();
  f.fail(new Error('SDK session died'));
  expect((await f.service.readThreadDraft('external:test', null)).connected).toBe(false);
  let connected = false;
  const retry = f.service.connectThreadDraft('external:test', null).then(() => { connected = true; });
  await Promise.resolve(); await Promise.resolve();
  expect(f.spawn).toHaveBeenCalledTimes(1);
  expect(connected).toBe(false);
  f.children[0]!.end();
  await retry;
  expect(f.spawn).toHaveBeenCalledTimes(2);
});

it('publishes capability changes from the live connection instead of retaining its handshake snapshot', async () => {
  const f = await fixture(), events: unknown[] = [];
  const unsubscribe = f.service.subscribe('external:test', (event) => { events.push(event); return true; });
  const before = events.length;
  f.change();
  expect(events.length).toBe(before + 1);
  unsubscribe();
});

it('drains a completed version probe before inspecting executor installation', async () => {
  const f = await fixture({ connect: false });
  const stdout = new PassThrough();
  stdout.end('fixture 1\n');
  const release = vi.fn(async () => { expect(stdout.readableEnded).toBe(true); });
  const spawn = vi.fn(async () => ({ stdout, stderr: new PassThrough(), completion: Promise.resolve(),
    exitCode: 0, exitConfirmed: true, release }));
  const service = new ExternalAgentsService({ kernel: f.kernel as unknown as KernelClient, spawn: spawn as never,
    directory: '/tmp/varin-service-portable', resolveWorkspace: async () => ({ workspaceId: 'workspace', root: '/tmp' }) });
  cleanups.push(() => service.close());
  // A native process can finish and buffer stdout before its handle reaches the
  // version reader. Its completion is not the Readable consumer's end event.
  expect(await service.inspectExecutor('fixture')).toMatchObject({
    installation: { status: 'installed', version: 'fixture 1' }, authentication: 'unknown',
  });
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(release).toHaveBeenCalledTimes(1);
});

it.each(['timeout', 'cancel', 'unconfirmed'] as const)('bounds version stdout draining without inventing process exit (%s)', async outcome => {
  const f = await fixture({ connect: false });
  const controller = new AbortController();
  if (outcome === 'timeout') vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  const stdout = new PassThrough();
  const release = vi.fn(async () => {});
  let spawned!: () => void;
  const reachedSpawn = new Promise<void>(resolve => { spawned = resolve; });
  let complete!: () => void;
  const completion = new Promise<void>(resolve => { complete = resolve; });
  const spawn = vi.fn(async () => {
    spawned();
    return { stdout, stderr: new PassThrough(), completion, exitCode: 0, exitConfirmed: outcome !== 'unconfirmed', release };
  });
  const service = new ExternalAgentsService({ kernel: f.kernel as unknown as KernelClient, spawn: spawn as never,
    directory: '/tmp/varin-service-portable', resolveWorkspace: async () => ({ workspaceId: 'workspace', root: '/tmp' }) });
  cleanups.push(async () => { stdout.destroy(); await service.close(); });
  const detection = service.detect('fixture', outcome === 'timeout' ? undefined : controller.signal);
  let settled = false;
  void detection.finally(() => { settled = true; }).catch(() => {});
  await reachedSpawn;
  complete();
  await new Promise<void>(resolve => setImmediate(resolve));
  if (outcome !== 'unconfirmed') expect(settled).toBe(false);
  controller.abort(new Error('Version query cancelled'));
  if (outcome === 'timeout') {
    expect(AbortSignal.timeout).toHaveBeenCalledWith(15_000);
    expect(await detection).toMatchObject({ status: 'failed', message: 'Program version query did not finish' });
  } else if (outcome === 'cancel') await expect(detection).rejects.toThrow('Version query cancelled');
  else expect(await detection).toMatchObject({ status: 'failed', message: 'Program version query failed and process exit is unconfirmed' });
  expect(stdout.readableEnded).toBe(false);
  expect(release).toHaveBeenCalledTimes(outcome === 'unconfirmed' ? 0 : 1);
});

it('does not launch a session when its version probe failed with unconfirmed process exit', async () => {
  const f = await fixture({ connect: false, probeUnconfirmed: true });
  await expect(f.service.connectThreadDraft('external:test', null)).rejects.toThrow('process exit is unconfirmed');
  expect(f.spawn).not.toHaveBeenCalled();
  expect(await f.service.readThreadDraft('external:test', null)).toMatchObject({ connected: false, connection: { status: 'failed' } });
});


it.each([false, true])('preserves a non-resumable native session beyond idle expiry (started=%s)', async started => {
  let now = 1_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const f = await fixture();
  const owner = f.service as unknown as { connections: Map<string, { connection: HarnessConnection }> };
  owner.connections.get('external:test')!.connection.capabilities.resume = false;
  if (started) f.setSnapshot({ turns: [{ id: 'done', conversationId: 'external:test', key: 'first', status: 'completed', createdAt: 1, updatedAt: 2 }] });
  now += 60 * 60_000;
  await f.sweep();
  const snapshot = await f.service.readThreadDraft('external:test', null);
  expect(f.children[0]!.terminating).toBe(false);
  expect(snapshot).toMatchObject({ connected: true, connection: { status: 'connected' }, conversation: { sessionId: 'native-test' } });
  expect(f.commands.some(command => command.action === 'update' || command.action === 'cleaned')).toBe(false);
});

it.each([false, true])('does not let an older detection invalidate a newer live program catalog (previous cache=%s)', async previousCache => {
  const f = await fixture({ connect: previousCache });
  let release!: (version: string) => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const oldProbe = new Promise<string>(resolve => { release = resolve; });
  f.setProbe(async () => { entered(); return oldProbe; });
  const detection = f.service.detect('fixture');
  await started;
  if (previousCache) {
    const disconnected = f.service.disconnectThreadDraft('external:test', null);
    await vi.waitFor(() => expect(f.children[0]!.terminating).toBe(true));
    f.children[0]!.end();
    await disconnected;
  }
  f.setProbe(async () => 'fixture 2');
  await f.service.connectThreadDraft('external:test', null);
  const claims = f.commands.filter(command => command.action === 'claim_capabilities').length;
  expect(f.settings.capabilityCache!.fixture?.agentVersion).toBe('fixture 2');
  release('fixture 1.1');
  expect(await detection).toMatchObject({ status: 'available', version: 'fixture 1.1' });
  expect(f.commands.filter(command => command.action === 'claim_capabilities')).toHaveLength(claims);
  expect(f.settings.capabilityCache!.fixture?.agentVersion).toBe('fixture 2');
  // Normal same-version detection leaves this live writer able to refresh its real catalog.
  await f.service.detect('fixture');
  const owner = f.service as unknown as { connections: Map<string, { connection: HarnessConnection }> };
  owner.connections.get('external:test')!.connection.capabilities.models = [{ id: 'new-model', name: 'New model' }];
  f.change();
  await Promise.resolve();
  expect(f.settings.capabilityCache!.fixture?.capabilities.models).toEqual([{ id: 'new-model', name: 'New model' }]);
});


it('keeps installation, authentication and explicit disabled intent separate without opening discovery sessions', async () => {
  const f = await fixture({ connect:false });
  const settings=await f.service.settings();
  expect(settings.agents.find(agent=>agent.id==='codex')).toMatchObject({availability:'auto',enabled:true});
  f.config.enabled=false; f.config.availability='disabled';
  expect(await f.service.inspectExecutor('fixture')).toMatchObject({availability:'disabled',installation:{status:'unknown'},authentication:'unknown'});
  expect(f.spawn).not.toHaveBeenCalled();
  const first=await f.service.inspectExecutor('fixture',true);
  expect(first).toMatchObject({availability:'disabled',installation:{status:'installed',version:'fixture 1'},authentication:'unknown',connection:'not_connected',capabilitySource:'unknown'});
  expect(f.spawn).not.toHaveBeenCalled();
  expect(await f.service.inspectExecutor('fixture')).toMatchObject({installation:{checkedAt:first.installation.checkedAt}});
  const refreshed=await f.service.inspectExecutor('fixture',true);
  expect(refreshed.installation.checkedAt).toBeGreaterThanOrEqual(first.installation.checkedAt!);
  expect(f.config.enabled).toBe(false);
});

it('discovers installed automatic choices without running the programs or changing configuration intent', async () => {
  const f = await fixture({ connect: false });
  f.config.availability = 'auto';
  f.settings.agents.push(
    { ...f.config, id: 'missing', command: `${process.execPath}.varin-missing` },
    { ...f.config, id: 'disabled', availability: 'disabled', enabled: false },
    { ...f.config, id: 'explicit', availability: 'enabled' },
  );
  const settings = await f.service.settings(undefined, undefined, true);
  expect(settings.discoveredAgentIds?.filter(id => f.settings.agents.some(agent => agent.id === id))).toEqual([f.config.id]);
  expect(settings.agents).toEqual(expect.arrayContaining(f.settings.agents));
  expect(f.commands.map(command => command.action)).toEqual(['settings']);
  expect(f.spawn).not.toHaveBeenCalled();
  expect(connectCodex).not.toHaveBeenCalled();
});
