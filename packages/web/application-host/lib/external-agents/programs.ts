import { createHash } from 'node:crypto';
import { mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { EXTERNAL_IDLE_MINUTES, ExternalAgentError, type ExternalAgentConfiguration, type ExternalAgentProfile, type ExternalAgentSettingsInput } from '@varin/application-client';
import type { createPlatformEnvironmentRuntime } from '../platform/environment-runtime.js';
import type { createKernelProcessService } from '../kernel/process-service.js';
import { connectHermesGateway } from './hermes-gateway.js';
import { programOrigin, replacementIdentity } from './program-origin.js';
import { findInstalledExternalExecutable } from './installed-executable.js';
import { assertProfilePlatform, profileVersionArguments } from './profile-launch.js';
import { ACP_DEFAULTS, getExternalAgentProfile } from './profiles.js';
import { HarnessTransport, text } from './transport.js';
import { initializeCodex, queryCodexSessions } from './codex-history.js';
import { queryClaudeSessions } from './claude-history.js';
import { createPiSessionReader } from './pi-history.js';
import { createAcpSessionReader } from './acp-history.js';
import { nativeSessionStore, requireNativeSessionReader, scanNativeDirectory, type NativeHistoryPage, type NativeHistoryRead, type NativeHistoryReceipt,
  type NativeHistoryReporter, type NativeSessionQuery, type NativeSessionResult } from './native-sessions.js';

const defaults: ExternalAgentConfiguration[] = [
  { id: 'codex', name: 'Codex', harness: 'codex', command: 'codex', args: [], enabled: false },
  { id: 'claude', name: 'Claude Code', harness: 'claude', command: 'claude', args: [], enabled: false },
  { id: 'pi', name: 'Pi', harness: 'pi', command: 'pi', args: [], enabled: false },
  ...ACP_DEFAULTS,
];

export function externalProgramConfigurations(agents: ExternalAgentConfiguration[]) {
  return [...agents, ...defaults.filter(profile => !agents.some(agent => agent.id === profile.id))
    .map(profile => ({ ...profile, availability: 'auto' as const, enabled: true }))];
}

export function validateExternalProgramSettings(value: ExternalAgentSettingsInput) {
  if (!value || !Array.isArray(value.agents))
    throw new ExternalAgentError('invalid_settings', 'External Agent settings must include a list of agents');
  if (value.idleMinutes !== undefined && !EXTERNAL_IDLE_MINUTES.includes(value.idleMinutes))
    throw new ExternalAgentError('invalid_settings', 'Choose an available external Agent idle duration');
  for (const a of value.agents) {
    if (
      !a ||
      Object.keys(a).some(
        (key) => !['id', 'profileId', 'name', 'harness', 'enabled', 'availability', 'command', 'args', 'defaults'].includes(key),
      ) ||
      !text(a.id).trim() ||
      !text(a.name).trim() ||
      !text(a.command).trim() ||
      !['codex', 'claude', 'pi', 'acp'].includes(a.harness) ||
      (a.profileId !== undefined && (!getExternalAgentProfile(a.profileId) || getExternalAgentProfile(a.profileId)!.harness !== a.harness)) ||
      typeof a.enabled !== 'boolean' ||
      (a.availability !== undefined && !['auto', 'enabled', 'disabled'].includes(a.availability)) ||
      !Array.isArray(a.args) ||
      !a.args.every((v) => typeof v === 'string') ||
      (a.defaults !== undefined && (!a.defaults || typeof a.defaults !== 'object' || Array.isArray(a.defaults) ||
        Object.entries(a.defaults).some(([key, value]) => !['model', 'thinking', 'mode'].includes(key) || typeof value !== 'string' || !value.trim())))
    )
      throw new ExternalAgentError('invalid_settings', 'Invalid external Agent configuration');
  }
  if (new Set(value.agents.map(agent => agent.id)).size !== value.agents.length)
    throw new ExternalAgentError('invalid_settings', 'External Agent identities must be unique');
  if (value.defaultAgent !== null && !value.agents.some((v) => v.id === value.defaultAgent))
    throw new ExternalAgentError('invalid_default', 'The default Agent configuration is unavailable');
}

/** One program owner shared by the coordinator and a resource-only node. Session
 * history and capability caches belong to the coordinator's Catalog. */
export function createExternalPrograms(options: {
  directory: string;
  environment: ReturnType<typeof createPlatformEnvironmentRuntime>;
  spawn: ReturnType<typeof createKernelProcessService>['spawn'];
}) {
  const gateways = new Set<() => Promise<void>>();
  const probeDirectory = path.join(options.directory, 'probe');
  const readPiSessions = createPiSessionReader();
  type Read = (query: NativeSessionQuery, readProgress?: (fraction: number) => Promise<void>, publishPage?: NativeHistoryPage) => Promise<NativeSessionResult>;
  async function withNativeReader<T>(config: ExternalAgentConfiguration, hostId: string, canRead: (cwd: string) => Promise<boolean>,
    use: (read: Read) => Promise<T>, signal?: AbortSignal, programDirectory?: string): Promise<T> {
    const harness = requireNativeSessionReader(config);
    const launch = harness === 'codex' || harness === 'acp' ? await executable(config) : undefined;
    const env = launch?.env ?? options.environment.getLaunchEnvironment();
    const store = await nativeSessionStore(config, env, hostId);
    if (!store) throw new ExternalAgentError('native_store_unavailable', 'Configure an absolute Agent session directory to browse sessions');
    const { root, namespace } = store;
    const read = (reader: Read) => use(async (query, readProgress, publishPage) => {
      signal?.throwIfAborted();
      if (query.action !== 'list' && query.namespace !== namespace)
        throw new ExternalAgentError('native_reference_expired', 'The original Agent session store changed', 409);
      if (query.action === 'fork' && harness === 'pi')
        throw new ExternalAgentError('native_fork_unsupported', 'This Agent has no supported native fork operation', 409);
      return query.action === 'list' && query.scan && (harness === 'codex' || harness === 'acp')
        ? scanNativeDirectory(query, namespace, reader, signal) : reader(query, readProgress, publishPage);
    });
    if (harness === 'pi') return read(input => readPiSessions(root, namespace, input, canRead, signal));
    await mkdir(probeDirectory, { recursive: true });
    signal?.throwIfAborted();
    const command = launch?.command ?? process.execPath;
    const args = launch ? [...launch.args, ...(harness === 'codex' ? ['app-server'] : [])] : [fileURLToPath(new URL('./claude-worker.js', import.meta.url))];
    const gateway = harness === 'acp' && launch ? await connectProgramGateway(config, launch, signal) : undefined;
    try {
      const child = await options.spawn(command, args, {
        cwd: probeDirectory, env: harness === 'claude' ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : gateway?.env ?? env,
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
        ...(programDirectory ? { programDirectory } : {}), ...(signal ? { signal } : {}),
      });
      const peer = new HarnessTransport(child);
      try {
        if (harness === 'claude') return await read(input => queryClaudeSessions(peer, namespace, input, canRead, signal));
        if (harness === 'acp') return await read(await createAcpSessionReader(peer, namespace, canRead, signal));
        await initializeCodex(peer, signal);
        return await read((input, progress, publishPage) => queryCodexSessions(peer, namespace, input, canRead, signal, progress, root, publishPage));
      } finally { await peer.close(); }
    } finally {
      await gateway?.release();
    }
  }
  function nativeSessions(config: ExternalAgentConfiguration, query: NativeSessionQuery, hostId: string,
    canRead: (cwd: string) => Promise<boolean>, signal?: AbortSignal, programDirectory?: string) {
    return withNativeReader(config, hostId, canRead, read => read(query), signal, programDirectory);
  }
  async function nativeHistoryBatch(config: ExternalAgentConfiguration, queries: NativeHistoryRead[], hostId: string,
    canRead: (cwd: string) => Promise<boolean>, report: NativeHistoryReporter, signal?: AbortSignal, programDirectory?: string) {
    if (!queries.length) return;
    if (config.harness !== 'pi') await report({ index: 0, stage: { step: 'launch' } });
    return withNativeReader(config, hostId, canRead, async read => {
      for (const [index, query] of queries.entries()) {
        await report({ index, stage: { step: 'read' } });
        const progress = async (fraction: number) => { await report({ index, stage: { step: 'read', fraction } }); };
        let receipt: NativeHistoryReceipt;
        try {
          // The scan lists ACP sessions across directories. Retain the verified
          // directory in this reader as it visits each requested native ID.
          const { cwd, ...selected } = query;
          const publishPage: NativeHistoryPage = async page => {
            for (let i = page.turns.length - 1; i >= 0; --i) {
              signal?.throwIfAborted();
              await report({ index, page: { ...page, turns: [page.turns[i]!] } });
            }
          };
          const publish = query.complete && query.stream ? publishPage : undefined;
          const history = await read(config.harness === 'acp' ? selected : query, progress, publish);
          if (history.action !== 'read') throw new Error('Invalid native history result');
          if (publish && history.nextCursor === undefined) {
            if (history.session.state !== 'active') await publish(history);
            receipt = { index, history: { ...history, turns: [] } };
          } else {
            receipt = { index, history };
          }
        } catch (error) {
          signal?.throwIfAborted();
          receipt = error instanceof ExternalAgentError
            ? { index, error: error.message, code: error.code, status: error.status }
            : { index, error: error instanceof Error ? error.message : String(error) };
        }
        if ('history' in receipt) await progress(1);
        if (await report(receipt) === false) return;
      }
    }, signal, programDirectory);
  }
  async function connectProgramGateway(configuration: ExternalAgentConfiguration, launch: { command: string; args: string[]; env: NodeJS.ProcessEnv }, signal?: AbortSignal) {
    if ((configuration.profileId ?? configuration.id) !== 'hermes' || launch.env.HERMES_TUI_GATEWAY_URL)
      return { env: launch.env, release: async () => {} };
    await mkdir(probeDirectory, { recursive: true });
    const bridge = await connectHermesGateway({ ...launch, spawn: options.spawn, cwd: probeDirectory, ...(signal ? { signal } : {}) });
    let closing: Promise<void> | undefined;
    const release = () => closing ??= bridge.close().finally(() => gateways.delete(release));
    gateways.add(release);
    return { env: bridge.env, release };
  }
  async function resolveExecutable(config: ExternalAgentConfiguration, env: NodeJS.ProcessEnv) {
    const profile = getExternalAgentProfile(config.profileId ?? config.id);
    assertProfilePlatform(profile, process.platform, process.arch);
    const configured = path.isAbsolute(config.command)
      ? config.command
      : options.environment.searchPathFor(config.command, env.PATH ?? env.Path);
    const target = configured ? { executable: configured }
      : await findInstalledExternalExecutable(config, profile, env, options.environment);
    if (!target || !(await stat(target.executable).catch(() => null))?.isFile())
      throw new ExternalAgentError('program_missing', `Cannot find ${config.command} on this Host`);
    return target;
  }
  async function discoverPrograms(agents: ExternalAgentConfiguration[], signal?: AbortSignal) {
    const candidates = agents.filter(agent => agent.enabled && agent.availability === 'auto');
    if (candidates.length === 0) return [];
    signal?.throwIfAborted();
    const env = options.environment.getLaunchEnvironment();
    const found = await Promise.all(candidates.map(async agent => {
      try {
        await resolveExecutable(agent, env);
        return agent.id;
      } catch (error) {
        if (error instanceof ExternalAgentError && ['program_missing', 'platform_unsupported'].includes(error.code)) return null;
        throw error;
      }
    }));
    signal?.throwIfAborted();
    return found.filter(id => id !== null);
  }
  async function executable(
    config: ExternalAgentConfiguration,
  ): Promise<{ executable: string; command: string; args: string[]; env: NodeJS.ProcessEnv }> {
    const env = { ...options.environment.getLaunchEnvironment() };
    if (process.platform === 'win32' && config.harness === 'codex') {
      // This is a standalone CLI launch. The desktop flag requests an OS package
      // identity that Windows does not grant to Varin's standalone child.
      for (const name of Object.keys(env)) {
        if (name.toUpperCase() === 'CODEX_WINDOWS_REGISTERED_CORE') delete env[name];
      }
    }
    const { executable, nodeEntry } = await resolveExecutable(config, env);
    let entry = nodeEntry ? executable : undefined;
    if (!entry && process.platform === 'win32' && /\.cmd$/i.test(executable)) {
      // npm shims invoke a JS entry point; run that entry directly without a shell quoting layer.
      const shim = await readFile(executable, 'utf8');
      const script = /"(?:%dp0%[\\/]|%~dp0)([^"\r\n]+\.(?:c?js|mjs))"/i.exec(shim)?.[1];
      if (script) entry = path.resolve(path.dirname(executable), script);
    }
    if (entry) {
      const bundledNode = path.join(path.dirname(executable), 'node.exe');
      const node = !nodeEntry && (await stat(bundledNode).catch(() => null))?.isFile() ? bundledNode
        : options.environment.searchPathFor('node', env.PATH ?? env.Path) ?? process.execPath;
      return {
        executable,
        command: node,
        args: [entry, ...config.args],
        env: { ...env, ...(node === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
      };
    }
    return { executable, command: executable, args: config.args, env };
  }
  async function probeVersion(launch: Awaited<ReturnType<typeof executable>>, signal?: AbortSignal, profile?: ExternalAgentProfile) {
    if (profile?.versionProbe === 'handshake') return undefined;
    const cwd = probeDirectory;
    await mkdir(cwd, { recursive: true });
    // This deadline bounds only a version query, never a model turn or native effect.
    const timeout = AbortSignal.timeout(15_000);
    const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const args = profileVersionArguments(launch.args, profile);
    const child = await options.spawn(launch.command, args, {
      cwd, env: launch.env, stdio: ['ignore', 'pipe', 'pipe'],
      signal: probeSignal, windowsHide: true,
    });
    const stdout: Buffer[] = [];
    // Native completion confirms capture and exit, not delivery of already
    // buffered Readable bytes to this consumer. Observe errors immediately, but
    // keep native completion first so output cannot mask unconfirmed ownership.
    const stdoutDrained = finished(child.stdout, { cleanup: true, writable: false, signal: probeSignal });
    void stdoutDrained.catch(() => {});
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.resume();
    try {
      await child.completion;
      if (!child.exitConfirmed) throw new Error('Program version query exit is unconfirmed');
      await stdoutDrained;
      signal?.throwIfAborted();
      if (timeout.aborted) throw new ExternalAgentError('probe_timeout', 'Program version query did not finish');
      if (child.exitCode !== 0) throw new Error(`Program version check exited with ${child.exitCode}`);
      const version = Buffer.concat(stdout).toString('utf8').trim();
      if (!version) throw new Error('Program version query returned no version');
      return version;
    } catch (error) {
      if (!child.exitConfirmed) throw new AggregateError([error], 'Program version query failed and process exit is unconfirmed');
      signal?.throwIfAborted();
      if (timeout.aborted) throw new ExternalAgentError('probe_timeout', 'Program version query did not finish');
      throw error;
    } finally {
      if (child.exitConfirmed) await child.release();
    }
  }
  async function managedLaunch(config: ExternalAgentConfiguration, harness: ExternalAgentConfiguration['harness'], sessionId?: string, signal?: AbortSignal, admit?: (key: string) => void) {
    if (!config.enabled || config.harness !== harness) throw new ExternalAgentError('agent_disabled', 'The target Host configuration is disabled or changed');
    const launch = await executable(config);
    const profile = getExternalAgentProfile(config.profileId ?? config.id);
    const programKey = replacementIdentity(await programOrigin(launch.executable, launch.env, profile), launch.executable);
    admit?.(programKey);
    const version = await probeVersion(launch, signal, profile).catch(error => {
      if (signal?.aborted || config.harness === 'pi' || error instanceof AggregateError) throw error;
      return undefined;
    });
    const command = harness === 'claude' ? process.execPath : launch.command;
    const args = harness === 'claude' ? [fileURLToPath(new URL('./claude-worker.js', import.meta.url))]
      : [...launch.args, ...(harness === 'codex' ? ['app-server'] : harness === 'pi' ? ['--mode','rpc',...(sessionId ? ['--session',sessionId] : [])] : [])];
    const env = {...launch.env,...(harness === 'claude' ? {ELECTRON_RUN_AS_NODE:'1'} : {})};
    const configurationIdentity = createHash('sha256').update(JSON.stringify([config,command,args,env,version])).digest('hex');
    const binding = {configurationIdentity,configuration:config,command:launch.command,args:launch.args,
      programKey, ...(version ? {version} : {})};
    return { binding, command, args, env };
  }
  async function terminalLaunch(config: ExternalAgentConfiguration, session: import('./native-sessions.js').NativeTerminalSession, hostId: string) {
    if (!config.enabled || config.id !== session.configurationId || config.harness !== session.harness || !session.nativeId)
      throw new ExternalAgentError('terminal_handoff_unavailable', 'The original external Agent configuration changed', 409);
    const launch = await executable(config);
    const store = await nativeSessionStore(config, launch.env, hostId);
    if (store?.namespace !== session.namespace)
      throw new ExternalAgentError('native_store_changed', 'Select the original external Agent session store to reconnect', 409);
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(launch.command))
      throw new ExternalAgentError('terminal_handoff_unavailable', 'Choose the direct Agent executable for terminal handoff', 409);
    return {
      executable: launch.command,
      args: [...launch.args, session.harness === 'codex' ? 'resume' : '--resume', session.nativeId],
      env: Object.fromEntries(Object.entries(launch.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    };
  }
  return { executable, discoverPrograms, probeVersion, managedLaunch, connectProgramGateway, nativeSessions, nativeHistoryBatch, terminalLaunch,
    close: async () => { await Promise.all([...gateways].map(close => close())); } };
}
