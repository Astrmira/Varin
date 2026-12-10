import { readFile, rename, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { ExternalAgentError, type ExternalAgentSettings, type ExternalAgentSettingsInput, type ExternalAgentDetection, type ExternalExecutorInspection } from '@varin/application-client';
import { createExternalPrograms, externalProgramConfigurations, validateExternalProgramSettings } from './programs.js';
import { EXTERNAL_AGENT_PROFILES, getExternalAgentProfile } from './profiles.js';
import { NATIVE_SESSION_READERS, type NativeHistoryBatchReader, type NativeSessionReader } from './native-sessions.js';
import { ExternalAgentInstaller } from './installations.js';
import { programOrigin } from './program-origin.js';

type Config = ExternalAgentSettingsInput;

/** The node owns programs and accounts. The coordinating Host owns conversations,
 * queued inputs and capability observations made through those conversations. */
export function createResourceExternalOwner(dataDir: string, programs: ReturnType<typeof createExternalPrograms>,
  processes: Pick<ReturnType<typeof import('../kernel/process-service.js').createKernelProcessService>, 'spawn' | 'removeProgram'>) {
  const detections = new Map<string, ExternalAgentDetection>();
  const directory = path.join(dataDir, 'external-agents');
  const configurationPath = path.join(dataDir, 'external-agents.json');
  const read = async () => {
    const raw = await readFile(configurationPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    const value = raw === undefined ? { agents: [], defaultAgent: null } : JSON.parse(raw) as Config;
    validateExternalProgramSettings(value);
    return { ...value, revision: createHash('sha256').update(raw ?? '').digest().readUIntBE(0, 6),
      declared: value.agents.map(agent => agent.id), agents: externalProgramConfigurations(value.agents) };
  };
  const configurationFor = async (id: string) => {
    const value = (await read()).agents.find(agent => agent.id === id);
    if (!value) throw new ExternalAgentError('agent_missing', 'External Agent configuration is unavailable on this Resource Node');
    return value;
  };
  const detectProgram = async (agent: ExternalAgentSettings['agents'][number], signal?: AbortSignal): Promise<ExternalAgentDetection> => {
    const id = agent.id;
    let result: ExternalAgentDetection;
    try {
      signal?.throwIfAborted();
      const launch = await programs.executable(agent);
      const profile = getExternalAgentProfile(agent.profileId ?? agent.id);
      const version = await programs.probeVersion(launch, signal, profile);
      const managed = await installer.inspect(agent);
      const origin = managed ? { kind: profile?.installation?.kind === 'npm' ? 'legacy-npm' as const : 'archive' as const }
        : await programOrigin(launch.executable, launch.env, profile);
      signal?.throwIfAborted();
      result = { id, status: 'available', executable: launch.executable, origin, ...(version ? { version } : {}), ...(managed ? { managed } : {}), checkedAt: Date.now() };
    } catch (error) {
      signal?.throwIfAborted();
      const code = error instanceof ExternalAgentError ? error.code : 'detection_failed';
      result = { id, status: code === 'program_missing' ? 'missing' : 'failed', code,
        message: error instanceof Error ? error.message : String(error), checkedAt: Date.now() };
    }
    detections.set(id, result);
    return result;
  };
  const detect = async (id: string, signal?: AbortSignal) => detectProgram(await configurationFor(id), signal);
  let writing = Promise.resolve();
  const installer = new ExternalAgentInstaller({
    directory, spawn: processes.spawn, removeProgram: processes.removeProgram, fetch,
    settings: read, executable: programs.executable, detect: detectProgram,
    allowed: () => true, retireIdle: async () => {}, changed: () => {},
    configure(value, revision) {
      const work = writing.then(async () => {
        const current = await read();
        if (current.revision !== revision) throw new ExternalAgentError('configuration_changed', 'The execution device configuration changed');
        const agents = value.agents.filter(agent => current.declared.includes(agent.id) || agent.availability !== 'auto' ||
          agent.command !== getExternalAgentProfile(agent.profileId ?? agent.id)?.launch.command);
        const temporary = `${configurationPath}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify({ agents, defaultAgent: value.defaultAgent, ...(current.idleMinutes !== undefined ? { idleMinutes: current.idleMinutes } : {}) }, null, 2));
        await rename(temporary, configurationPath);
      });
      writing = work.catch(() => {});
      return work;
    },
  });
  installer.startChecks();
  return {
    close: () => installer.close(),
    externalInstallations: (input: import('@varin/application-client').ExternalAgentInstallationRequest, signal?: AbortSignal) => installer.request(input, signal),
    externalInstallationLog: (id: string) => installer.log(id),
    externalProgramUse: installer,
    externalNativeSessions: (async (id, query, hostId, canRead, signal) =>
      programs.nativeSessions(await configurationFor(id), query, hostId, canRead, signal)) satisfies NativeSessionReader,
    externalNativeHistoryBatch: (async (id, reads, hostId, canRead, report, signal) =>
      programs.nativeHistoryBatch(await configurationFor(id), reads, hostId, canRead, report, signal)) satisfies NativeHistoryBatchReader,
    async externalTerminalLaunch(session: import('./native-sessions.js').NativeTerminalSession, hostId: string) {
      return programs.terminalLaunch(await configurationFor(session.configurationId), session, hostId);
    },
    async externalSettings(signal?: AbortSignal, discover = false): Promise<ExternalAgentSettings> {
      const { declared: _declared, ...value } = await read();
      const saved = await installer.cachedDetections(value.agents);
      const programDetections = new Map([...saved.map(result => [result.id, result] as const), ...detections]);
      signal?.throwIfAborted();
      return { ...value, idleSettingSource: 'file', profiles: [...EXTERNAL_AGENT_PROFILES], nativeSessionReaders: [...NATIVE_SESSION_READERS], host: { platform: process.platform, architecture: process.arch },
        ...(programDetections.size ? { detections: [...programDetections.values()] } : {}),
        ...(discover ? { discoveredAgentIds: await programs.discoverPrograms(value.agents, signal) } : {}) };
    },
    externalDetect: detect,
    async externalInspect(id: string, refresh: boolean, signal?: AbortSignal): Promise<ExternalExecutorInspection> {
      const agent = await configurationFor(id);
      const fact = refresh || agent.enabled && !detections.has(id) ? await detect(id, signal) : detections.get(id);
      return { configurationId: id, name: agent.name, harness: agent.harness,
        availability: agent.availability ?? (agent.enabled ? 'enabled' : 'disabled'), defaults: agent.defaults ?? {},
        installation: fact ? { status: fact.status === 'available' ? 'installed' : fact.status,
          ...(fact.version !== undefined ? { version: fact.version } : {}), ...(fact.checkedAt !== undefined ? { checkedAt: fact.checkedAt } : {}),
          ...(fact.message !== undefined ? { message: fact.message } : {}) } : { status: 'unknown' },
        connection: 'not_connected', authentication: 'unknown', capabilitySource: 'unknown' };
    },
    async externalLaunch(id: string, harness: import('@varin/application-client').ExternalHarness, sessionId?: string, signal?: AbortSignal) {
      installer.requireConfigurationAvailable(id);
      const config = await configurationFor(id);
      const launch = await programs.managedLaunch(config, harness, sessionId, signal, key => installer.requireProgramAvailable(key));
      const owned = await installer.inspect(config);
      return { ...launch, ...(owned ? { programDirectory: owned.directory } : {}) };
    },
    externalGateway: programs.connectProgramGateway,
  };
}
