import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  writeFile,
  rename,
  rm,
  chmod,
  realpath,
  readdir,
} from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline, finished } from "node:stream/promises";
import { setTimeout as delay } from 'node:timers/promises';
import path from "node:path";
import AdmZip from "adm-zip";
import { x as extractTar } from "tar";
import {
  ExternalAgentError,
  type ExternalAgentConfiguration,
  type ExternalAgentSettings,
  type ExternalAgentInstallation,
  type ExternalAgentInstallations,
  type ExternalAgentInstallationRequest,
  type ExternalAgentDetection,
  type ExternalAgentUpdate,
  type ExternalProgramOrigin,
  type ExternalAgentProfile,
  type ExternalProgramUpdateWait,
} from "@varin/application-client";
import { waitWithSignal } from '../cancellation.js';
import type { createKernelProcessService } from "../kernel/process-service.js";
import { getExternalAgentProfile } from "./profiles.js";
import { assertProfilePlatform } from "./profile-launch.js";
import { ManagedProcessLaunchError } from "../process/types.js";
import { compareReleases, npmBin, npmPackage, onPath, releaseVersion, replacementIdentity, userProgramPrefix } from './program-origin.js';
import { requirePiRpcVersion } from './pi-version.js';

type Launch = { command: string; args: string[]; env: NodeJS.ProcessEnv };
export type ExternalAgentDownload = (
  url: string,
  init?: RequestInit & { dispatcher?: never },
) => Promise<Response>;
type Manifest = { version: string; profileId: string; command: string };
type Archive = { archive: string; cmd: string; args?: string[]; sha256?: string };
type Rollback = { version: string; installedVersion: string; command?: string; programKey?: string };
type Release = { version?: string | undefined; incompatible?: string };
type CheckedProgram = { configuration: string; update: ExternalAgentUpdate; detection?: ExternalAgentDetection | undefined };
const UPDATE_CHECK_MAX_AGE = 24 * 60 * 60_000;
const STARTUP_UPDATE_DELAY = 3 * 60_000;
const installationIdentity = (agent: ExternalAgentConfiguration) => createHash('sha256')
  .update(JSON.stringify([agent.harness, agent.profileId ?? agent.id, agent.command, agent.args])).digest('hex');
type Job = {
  state: ExternalAgentInstallation & { operationId: string };
  programName: string;
  controller: AbortController;
  work: Promise<void>;
  log: string;
  detection?: ExternalAgentDetection;
};
interface Dependencies {
  directory: string;
  spawn: ReturnType<typeof createKernelProcessService>["spawn"];
  fetch: ExternalAgentDownload;
  settings(): Promise<ExternalAgentSettings>;
  configure(
    value: Pick<ExternalAgentSettings, "agents" | "defaultAgent">,
    revision: number,
    key: string,
  ): Promise<unknown>;
  executable(config: ExternalAgentConfiguration): Promise<Launch>;
  detect(config: ExternalAgentConfiguration, signal?: AbortSignal): Promise<ExternalAgentDetection>;
  allowed(config: ExternalAgentConfiguration): boolean;
  retireIdle(key: string, signal: AbortSignal, waiting: () => void): Promise<void>;
  changed(id: string): void;
  /** Original process owner must join users before their installation is removed. */
  removeProgram(directory: string): Promise<void>;
}

function childPath(root: string, relative: string) {
  const target = path.resolve(root, relative.replaceAll("\\", "/"));
  const suffix = path.relative(root, target);
  if (
    !suffix ||
    suffix === ".." ||
    suffix.startsWith(`..${path.sep}`) ||
    path.isAbsolute(suffix)
  )
    throw new Error(`Installation path escapes its directory: ${relative}`);
  return target;
}

/** One owner per execution Host. Jobs continue when a settings view disconnects.
 * Catalog configuration selects the active immutable generation; there is no second active pointer. */
export class ExternalAgentInstaller {
  private readonly jobs = new Map<string, Job>();
  private readonly checks = new Map<string, CheckedProgram>();
  private readonly checksReady: Promise<void>;
  private cacheWrite = Promise.resolve();
  private checkTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly replacements = new Map<string, Promise<void>>();
  private readonly replacingJobs = new Map<string, Set<Job>>();
  private readonly using = new Map<string, Set<Promise<void>>>();
  private readonly processes = new Map<string, { key: string; configurationId: string; active: () => Promise<boolean> }>();
  private readonly releaseLookups = new Map<string, Promise<Release>>();
  private readonly listeners = new Set<() => void>();
  private readonly epoch = randomUUID();
  private revision = 0;
  private closing = false;
  constructor(private readonly deps: Dependencies) {
    this.checksReady = this.loadChecks();
  }

  update(id: string) { return this.checks.get(id)?.update; }

  async cachedDetections(agents: ExternalAgentConfiguration[]) {
    await this.checksReady;
    return agents.flatMap(agent => {
      const checked = this.checks.get(agent.id);
      return checked?.configuration === installationIdentity(agent) && checked.detection ? [checked.detection] : [];
    });
  }

  private recentCheck(agent: ExternalAgentConfiguration) {
    const checked = this.checks.get(agent.id);
    return checked?.configuration === installationIdentity(agent) && Date.now() - checked.update.checkedAt < UPDATE_CHECK_MAX_AGE ? checked : undefined;
  }

  private async loadChecks() {
    const file = path.join(this.deps.directory, 'update-checks.json');
    try {
      const saved = JSON.parse(await readFile(file, 'utf8')) as Record<string, CheckedProgram>;
      for (const [id, row] of Object.entries(saved)) if (typeof row?.configuration === 'string' && Number.isFinite(row.update?.checkedAt)) this.checks.set(id, row);
    } catch { /* A missing or unreadable cache can be refreshed. */ }
  }

  private saveChecks() {
    const file = path.join(this.deps.directory, 'update-checks.json');
    const writing = this.cacheWrite.then(async () => {
      await mkdir(this.deps.directory, { recursive: true });
      const staged = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(staged, JSON.stringify(Object.fromEntries(this.checks)));
        await rename(staged, file);
      } finally { await rm(staged, { force: true }); }
    });
    this.cacheWrite = writing.catch(() => {});
    return writing;
  }

  startChecks(onError: (error: unknown) => void = () => {}) {
    const schedule = (ms: number) => {
      if (this.closing) return;
      this.checkTimer = setTimeout(() => void check(), ms);
      this.checkTimer.unref();
    };
    const check = async () => {
      try {
        await this.request({ action: 'check-all' });
        await Promise.all([...this.jobs.values()].filter(job => job.state.operation === 'check').map(job => job.work));
        const settings = await this.deps.settings();
        const now = Date.now();
        const due = settings.agents.filter(agent => agent.enabled && this.deps.allowed(agent))
          .map(agent => (this.recentCheck(agent)?.update.checkedAt ?? 0) + UPDATE_CHECK_MAX_AGE - now).filter(ms => ms > 0);
        schedule(Math.min(UPDATE_CHECK_MAX_AGE, ...due));
      } catch (error) { onError(error); schedule(UPDATE_CHECK_MAX_AGE); }
    };
    schedule(STARTUP_UPDATE_DELAY);
  }

  blockingUpdate(key: string): ExternalProgramUpdateWait | undefined {
    const job = this.replacingJobs.get(key)?.values().next().value;
    if (!job) return undefined;
    const { configurationId, operationId, status, stage, version } = job.state;
    return { configurationId, operationId, programName: job.programName, ...(version ? { version } : {}),
      canCancel: status === 'running' && stage !== 'activating' && stage !== 'removing' };
  }

  requireProgramAvailable(key: string) {
    const waiting = this.blockingUpdate(key);
    if (waiting) throw new ExternalAgentError('program_update_in_progress', 'Waiting for an external Agent program update', 409, { waiting }, 'not_started');
  }

  requireConfigurationAvailable(id: string) {
    const key = this.replacingConfiguration(id);
    if (key) this.requireProgramAvailable(key);
  }

  waitForConfiguration(id: string, signal: AbortSignal, onWait: (waiting: ExternalProgramUpdateWait | undefined) => void) {
    const key = this.replacingConfiguration(id);
    if (key) return this.waitForProgram(key, signal, onWait);
  }

  private replacingConfiguration(id: string) {
    const job = this.jobs.get(id);
    const key = job?.state.programKey;
    return job && key && this.replacingJobs.get(key)?.has(job) ? key : undefined;
  }

  private async waitForProgram(key: string, signal?: AbortSignal, onWait?: (waiting: ExternalProgramUpdateWait | undefined) => void) {
    if (this.replacements.has(key)) {
      let reported: ExternalProgramUpdateWait | undefined;
      const report = () => {
        const waiting = this.blockingUpdate(key);
        if (!waiting || waiting.operationId === reported?.operationId && waiting.canCancel === reported.canCancel) return;
        reported = waiting;
        onWait?.(waiting);
      };
      if (onWait) this.listeners.add(report);
      try {
        report();
        while (this.replacements.has(key)) await waitWithSignal(this.replacements.get(key)!, signal);
      } finally { this.listeners.delete(report); onWait?.(undefined); }
    }
  }

  async useProgram<T>(key: string, signal: AbortSignal | undefined, run: () => Promise<T>,
    onWait?: (waiting: ExternalProgramUpdateWait | undefined) => void): Promise<T> {
    while (this.replacements.has(key)) await this.waitForProgram(key, signal, onWait);
    signal?.throwIfAborted();
    const uses = this.using.get(key) ?? new Set();
    this.using.set(key, uses);
    const work = Promise.resolve().then(run);
    const done = work.then(() => {}, () => {});
    uses.add(done);
    try { return await work; }
    finally { uses.delete(done); if (!uses.size) this.using.delete(key); }
  }

  async spawnOnBehalf<T extends { writerActive: boolean }>(key: string, id: string, configurationId: string, active: () => Promise<boolean>,
    run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!this.processes.has(id)) this.requireProgramAvailable(key);
    const spawn = async () => {
      this.processes.set(id, { key, configurationId, active });
      const result = await run();
      if (!result.writerActive) this.processes.delete(id);
      return result;
    };
    return this.processes.has(id) ? spawn() : this.useProgram(key, signal, spawn);
  }

  processStopped(id: string) {
    const process = this.processes.get(id);
    this.processes.delete(id);
    if (!process || this.closing) return;
    void this.deps.settings().then(settings => {
      const config = settings.agents.find(agent => agent.id === process.configurationId);
      if (config) return this.retireUnused(config);
    }).catch(() => {});
  }

  private replace(job: Job, key: string, install: () => Promise<void>) {
    const signal = job.controller.signal;
    const previous = this.replacements.get(key);
    const jobs = this.replacingJobs.get(key) ?? new Set<Job>();
    jobs.add(job);
    this.replacingJobs.set(key, jobs);
    job.state.programKey = key;
    if (previous) this.stage(job, 'waiting');
    const work = (async () => {
      if (previous) await waitWithSignal(previous, signal);
      signal.throwIfAborted();
      await waitWithSignal(Promise.all(this.using.get(key) ?? []), signal);
      await this.deps.retireIdle(key, signal, () => this.stage(job, 'waiting'));
      for (const [id, process] of this.processes) {
        if (process.key !== key) continue;
        while (this.processes.has(id) && await process.active()) {
          this.stage(job, 'waiting');
          await delay(300, undefined, { signal });
        }
      }
      signal.throwIfAborted();
      await install();
    })();
    const done = work.then(() => previous, () => previous).finally(() => {
      jobs.delete(job);
      if (!jobs.size) this.replacingJobs.delete(key);
      if (this.replacements.get(key) === done) this.replacements.delete(key);
      this.changed();
    });
    this.replacements.set(key, done);
    this.changed();
    return work;
  }

  activeOperations(): number {
    return [...this.jobs.values()].filter(job => job.state.status === 'running' || job.state.status === 'cancelling').length;
  }
  private root(id: string) {
    return path.join(
      this.deps.directory,
      "programs",
      createHash("sha256").update(id).digest("hex"),
    );
  }
  private changed() {
    this.revision++;
    for (const wake of [...this.listeners]) wake();
  }
  private snapshot(): ExternalAgentInstallations {
    return {
      revision: `${this.epoch}:${this.revision}`,
      operations: [...this.jobs.values()].map((job) => ({ ...job.state })),
      updates: Object.fromEntries([...this.checks].map(([id, row]) => [id, row.update])),
      detections: Object.fromEntries([...this.checks].flatMap(([id, row]) => row.detection ? [[id, row.detection]] : [])),
    };
  }
  async inspect(
    config: ExternalAgentConfiguration,
  ): Promise<{ directory: string; version: string } | undefined> {
    const root = this.root(config.id);
    const relative = path.relative(root, config.command);
    if (
      path.isAbsolute(relative) ||
      relative.startsWith("..") ||
      !relative.includes(path.sep)
    )
      return;
    const directory = childPath(root, relative.split(path.sep)[0]!);
    try {
      const manifest: Manifest = JSON.parse(
        await readFile(
          path.join(directory, ".varin-installation.json"),
          "utf8",
        ),
      );
      if (
        childPath(directory, manifest.command) !== path.resolve(config.command)
      )
        return;
      return { directory, version: manifest.version };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  async log(id: string) {
    return this.jobs.get(id)?.log ?? "";
  }
  async request(
    input: ExternalAgentInstallationRequest,
    signal?: AbortSignal,
    background = false,
  ): Promise<ExternalAgentInstallations> {
    await waitWithSignal(this.checksReady, signal);
    if (input.action === 'check-all' || input.action === 'update-all') {
      const settings = await this.deps.settings();
      await Promise.all(settings.agents.filter(agent => agent.enabled && this.deps.allowed(agent) && (input.action === 'check-all'
        ? input.force || !this.recentCheck(agent) : this.update(agent.id)?.version))
        .map(agent => this.request({ action: input.action === 'check-all' ? 'check' : 'update', id: agent.id }, signal, input.action === 'check-all')));
      return this.snapshot();
    }
    if (input.action === "watch") {
      if (input.after === this.snapshot().revision)
        await new Promise<void>((resolve, reject) => {
          const clean = () => {
            this.listeners.delete(wake);
            signal?.removeEventListener("abort", abort);
          };
          const wake = () => {
            clean();
            resolve();
          };
          const abort = () => {
            clean();
            reject(signal?.reason);
          };
          this.listeners.add(wake);
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
        });
    } else if (input.action !== "state") {
      if (!('id' in input) || typeof input.id !== "string" || !input.id.trim())
        throw new ExternalAgentError(
          "invalid_request",
          "A configuration is required",
        );
      const previous = this.jobs.get(input.id);
      if (input.action === "cancel") {
        if (
          previous?.state.status === "running" &&
          (!input.operationId || input.operationId === previous.state.operationId) &&
          !["activating", "removing"].includes(previous.state.stage)
        ) {
          previous.state.status = "cancelling";
          previous.controller.abort();
          this.changed();
        }
      } else {
        if (this.closing)
          throw new ExternalAgentError("host_stopping", "Host is stopping");
        if (
          previous &&
          ["running", "cancelling"].includes(previous.state.status)
        )
          return this.snapshot();
        if (!["install", "check", "check-independent", "update", "rollback", "uninstall"].includes(input.action))
          throw new ExternalAgentError(
            "invalid_request",
            "Unknown installation action",
          );
        const config = (await this.deps.settings()).agents.find(
          (agent) => agent.id === input.id,
        );
        if (!config || !this.deps.allowed(config))
          throw new ExternalAgentError(
            "agent_missing",
            "External Agent configuration is unavailable",
          );
        // Recheck after the settings read so simultaneous clients share one operation.
        if (this.jobs.get(input.id) !== previous) return this.snapshot();
        const job: Job = {
          state: {
            configurationId: input.id,
            operationId: randomUUID(),
            operation: input.action === 'check-independent' ? 'check' : input.action,
            status: "running",
            stage: "resolving",
          },
          programName: config.name,
          controller: new AbortController(),
          work: Promise.resolve(),
          log: "",
        };
        this.jobs.set(input.id, job);
        const failedMigration = input.action === 'update' && input.location === 'user' && input.operationId === previous?.state.operationId &&
          previous?.state.code === 'installation_permission_denied' && previous.state.userPrefix
          ? previous.state.version : undefined;
        job.work = this.perform(
          job,
          config,
          input,
          failedMigration,
        )
          .then(
            () => {
              job.state.status = "succeeded";
            },
            async (error) => {
              const unconfirmed =
                (error instanceof ExternalAgentError &&
                  error.code === "process_unconfirmed") ||
                (error instanceof ManagedProcessLaunchError &&
                  !error.child.exitConfirmed);
              job.state.status =
                job.controller.signal.aborted && !unconfirmed
                  ? "cancelled"
                  : "failed";
              job.state.error =
                error instanceof Error ? error.message : String(error);
              if (error instanceof ExternalAgentError)
                job.state.code = error.code;
              if (job.state.operation === 'check' && !job.controller.signal.aborted) {
                const saved = this.checks.get(config.id);
                const configuration = installationIdentity(config);
                const previousCheck = saved?.configuration === configuration ? saved : undefined;
                this.checks.set(config.id, { configuration, detection: job.detection ?? previousCheck?.detection,
                  update: { ...previousCheck?.update, checkedAt: Date.now(), error: job.state.error } });
                await this.saveChecks().catch(() => {});
              }
            },
          )
          .finally(() => {
            if (background && this.jobs.get(config.id) === job) this.jobs.delete(config.id);
            this.deps.changed(config.id);
            this.changed();
          });
        this.changed();
      }
    }
    return this.snapshot();
  }
  private async run(
    job: Job,
    launch: Launch,
    args: string[],
    cwd: string,
  ): Promise<string> {
    const signal = job.controller.signal;
    signal.throwIfAborted();
    const child = await this.deps.spawn(
      launch.command,
      [...launch.args, ...args],
      {
        cwd,
        env: launch.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        signal,
      },
    );
    let output = "";
    const drained = Promise.all([
      finished(child.stdout, { cleanup: true }),
      finished(child.stderr, { cleanup: true }),
    ]);
    void drained.catch(() => {});
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      job.log += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      job.log += chunk;
    });
    try {
      await child.completion;
      if (!child.exitConfirmed)
        throw new ExternalAgentError(
          "process_unconfirmed",
          "Installer process exit is unconfirmed; its files are retained",
        );
      await drained;
      signal.throwIfAborted();
      if (child.exitCode !== 0) {
        if (/\b(?:EBUSY|ETXTBSY|ERROR_SHARING_VIOLATION)\b|being used by another process|file is locked/i.test(job.log) ||
          process.platform === 'win32' && /\bEPERM\b[^\r\n]*(?:unlink|rename|\.exe)/i.test(job.log))
          throw new ExternalAgentError('program_in_use', 'A running program is holding the installation files open. Close it and try again.');
        if (/\b(?:EACCES|EPERM)\b|permission denied|access is denied/i.test(job.log))
          throw new ExternalAgentError('installation_permission_denied', 'The package manager could not write to the installation directory.');
        throw new Error(
          `Installer exited with ${child.exitCode}. See the installation log for details.`,
        );
      }
      return output.trim();
    } catch (error) {
      if (!child.exitConfirmed)
        throw new ExternalAgentError(
          "process_unconfirmed",
          "Installer process exit is unconfirmed; its files are retained",
        );
      throw error;
    } finally {
      if (child.exitConfirmed) await child.release();
    }
  }
  private stage(job: Job, stage: ExternalAgentInstallation["stage"]) {
    if (job.state.stage === stage) return;
    job.state.stage = stage;
    this.changed();
  }
  private manager(config: ExternalAgentConfiguration, command: string) {
    return this.deps.executable({ ...config, command, args: [] });
  }

  private async archiveRelease(profile: ExternalAgentProfile, signal: AbortSignal) {
    const response = await this.deps.fetch('https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json', { signal });
    if (!response.ok) throw new Error(`Agent registry returned ${response.status}`);
    const registry = await response.json() as { agents: Array<{ id: string; version: string; distribution?: { binary?: Record<string, Archive> } }> };
    const entry = registry.agents.find(agent => agent.id === (profile.id === 'antigravity' ? 'antigravity-acp' : profile.id));
    const platform = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : process.arch}`;
    const binary = entry?.distribution?.binary?.[platform];
    if (!entry || !binary) throw new ExternalAgentError('platform_unsupported', 'The upstream registry has no distribution for this device');
    return { version: entry.version, binary };
  }

  private npmRelease(job: Job, npm: Launch, profile: ExternalAgentProfile, packageName: string, current?: string) {
    const prerelease = current?.match(/^[\d.]+-([^.\s+]+)/)?.[1];
    const key = JSON.stringify([packageName, prerelease]);
    const cached = this.releaseLookups.get(key);
    if (cached) return cached;
    const load = async () => {
      if (!prerelease && profile.id !== 'pi') {
        const version = JSON.parse(await this.run(job, npm, ['view', `${packageName}@latest`, 'version', '--json'], this.deps.directory));
        return { version: releaseVersion(typeof version === 'string' ? version : undefined) };
      }
      const tags = JSON.parse(await this.run(job, npm, ['view', packageName, 'dist-tags', '--json'], this.deps.directory)) as Record<string, string>;
      const version = releaseVersion(prerelease ? tags[prerelease] ?? Object.values(tags).filter(value =>
        value.match(/^[\d.]+-([^.\s+]+)/)?.[1] === prerelease).sort(compareReleases).at(-1) : tags.latest);
      if (version && profile.id === 'pi') {
        try { requirePiRpcVersion(version); }
        catch { return { incompatible: version }; }
      }
      return { version };
    };
    const work = load().finally(() => this.releaseLookups.delete(key));
    this.releaseLookups.set(key, work);
    return work;
  }

  private async readRollback(id: string): Promise<Rollback | undefined> {
    return readFile(path.join(this.root(id), '.rollback.json'), 'utf8').then(value => JSON.parse(value) as Rollback).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    });
  }

  private async saveRollback(id: string, previous?: Rollback) {
    const root = this.root(id);
    if (!previous) { await rm(path.join(root, '.rollback.json'), { force: true }); return; }
    await mkdir(root, { recursive: true });
    const temporary = path.join(root, `.rollback-${randomUUID()}`);
    await writeFile(temporary, JSON.stringify(previous));
    await rename(temporary, path.join(root, '.rollback.json'));
  }

  async cleanup(config: ExternalAgentConfiguration) {
    const root = this.root(config.id);
    const active = await this.inspect(config);
    const previous = await this.readRollback(config.id);
    const previousDirectory = previous?.command ? (await this.inspect({ ...config, command: previous.command }))?.directory : undefined;
    const entries = await readdir(root, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[0-9a-f-]{36}$/i.test(entry.name)) continue;
      const directory = childPath(root, entry.name);
      if (directory === active?.directory || directory === previousDirectory) continue;
      // The process owner retains a generation that an old session still uses.
      await this.deps.removeProgram(directory).catch(() => {});
    }
  }

  async retireUnused(config: ExternalAgentConfiguration) {
    const status = this.jobs.get(config.id)?.state.status;
    if (status !== 'running' && status !== 'cancelling') await this.cleanup(config);
  }

  private async perform(job: Job, config: ExternalAgentConfiguration, input: ExternalAgentInstallationRequest, failedMigration?: string) {
    const signal = job.controller.signal;
    const profile = getExternalAgentProfile(config.profileId ?? config.id);
    if (input.action !== 'check') {
      if (!profile) throw new ExternalAgentError('installation_unavailable', 'Use the program’s own installer on this execution device');
      assertProfilePlatform(profile, process.platform, process.arch);
    }
    await mkdir(this.deps.directory, { recursive: true });
    const found = await this.deps.detect(config, signal);
    job.detection = found;
    const origin = found.origin;
    const current = releaseVersion(found.version) ?? found.managed?.version;
    const previous = await this.readRollback(config.id);
    const rollback = previous && current === previous.installedVersion && (origin?.kind === 'archive' || origin?.kind === 'npm') &&
      (!previous.programKey || previous.programKey === replacementIdentity(origin, found.executable ?? config.command)) ? previous : undefined;
    const archive = input.action === 'install' ? profile?.installation?.kind === 'archive' : origin?.kind === 'archive';
    const packageName = origin?.kind === 'npm' ? origin.packageName : npmPackage(profile);
    const standalone = origin?.kind === 'bundled' && origin.application === 'codex-desktop' && profile?.id === 'codex';
    const installing = input.action === 'install';
    const migratingToUser = input.action === 'update' && input.location === 'user';
    if (migratingToUser && (origin?.kind !== 'legacy-npm' || !failedMigration))
      throw new ExternalAgentError('installation_unavailable', 'Choose the user directory from a failed global migration');
    let installedConfig = config;
    const update = async (next: Omit<ExternalAgentUpdate, 'checkedAt'>) => {
      const detection = job.state.operation === 'check' ? found : await this.deps.detect(installedConfig).catch(() => undefined);
      this.checks.set(config.id, { configuration: installationIdentity(installedConfig),
        ...(detection ? { detection } : {}),
        update: { checkedAt: Date.now(), installedVersion: current, ...next } });
      this.changed();
      await this.saveChecks().catch(() => {});
    };
    if (!profile) { await update({}); return; } // Custom Agents still report their installed version.

    if (input.action === 'uninstall') {
      if (origin?.kind !== 'npm' && origin?.kind !== 'archive' && origin?.kind !== 'legacy-npm')
        throw new ExternalAgentError('installation_unavailable', 'Use the owning installer to remove this program');
      if (origin.kind === 'npm') {
        const npm = await this.manager(config, 'npm');
        await this.replace(job, replacementIdentity(origin, found.executable!), async () => {
          this.stage(job, 'removing');
          await this.run(job, npm, ['uninstall', '-g', '--prefix', origin.prefix, origin.packageName], this.deps.directory);
        });
      } else {
        this.stage(job, 'activating');
        await this.activate(config, profile.launch.command, config.args);
      }
      if (path.isAbsolute(config.command) && origin.kind === 'npm') await this.activate(config, profile.launch.command, config.args);
      if (origin.kind !== 'npm' || path.isAbsolute(config.command)) installedConfig = { ...config, command: profile.launch.command };
      await this.saveRollback(config.id);
      await this.cleanup({ ...config, command: profile.launch.command });
      await update({ installedVersion: undefined });
      return;
    }

    if (installing && (found.status === 'available' && !standalone || found.status === 'failed' || profile.installation?.kind === 'external'))
      throw new ExternalAgentError('installation_unavailable', 'Use the program already installed on this device or its official installation instructions');
    if (!installing && (origin?.kind === 'existing' || origin?.kind === 'bundled' && (!standalone || input.action !== 'check-independent') || found.status !== 'available')) {
      if (input.action === 'check') { await update({ independentVersion: standalone ? this.update(config.id)?.independentVersion : undefined }); return; }
      throw new ExternalAgentError('installation_unavailable', 'This installation is managed by another application or installer');
    }
    if (input.action === 'check-independent' && !standalone) throw new ExternalAgentError('installation_unavailable', 'Select a bundled Codex installation');

    let candidate: Release;
    let binary: Archive | undefined;
    let npm: Launch | undefined;
    if (migratingToUser) {
      candidate = { version: failedMigration };
    } else if (input.action === 'rollback') {
      if (!rollback) throw new ExternalAgentError('rollback_unavailable', 'The previous version is unavailable');
      candidate = { version: rollback.version };
    } else if (archive) {
      const release = await this.archiveRelease(profile, signal);
      candidate = { version: release.version };
      binary = release.binary;
    } else if (origin?.kind === 'brew') {
      const brew = await this.manager(config, path.join(origin.prefix, 'bin', 'brew'));
      const result = JSON.parse(await this.run(job, brew, ['outdated', '--json=v2', origin.cask ? '--cask' : '--formula', origin.token], this.deps.directory)) as {
        formulae?: Array<{ current_version: string }>; casks?: Array<{ current_version: string }>;
      };
      const version = (origin.cask ? result.casks : result.formulae)?.[0]?.current_version;
      candidate = { ...(version ? { version } : {}) };
    } else if (origin?.kind === 'claude-native') {
      const launch = await this.deps.executable({ ...config, args: [] });
      const home = launch.env.USERPROFILE || launch.env.HOME || path.dirname(userProgramPrefix(launch.env));
      const settings = await readFile(path.join(launch.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json'), 'utf8')
        .then(raw => JSON.parse(raw) as { autoUpdatesChannel?: string }).catch(() => undefined);
      const channel = settings?.autoUpdatesChannel === 'stable' ? 'stable' : 'latest';
      const response = await this.deps.fetch(`https://downloads.claude.ai/claude-code-releases/${channel}`, { signal });
      if (!response.ok) throw new Error(`Claude Code release channel returned ${response.status}`);
      candidate = { version: releaseVersion(await response.text()) };
    } else if (packageName) {
      npm = await this.manager(config, 'npm');
      candidate = await this.npmRelease(job, npm, profile, packageName, standalone ? undefined : current);
    } else {
      if (input.action === 'check') { await update({}); return; }
      throw new ExternalAgentError('official_installer', 'Use this product’s official installer on the selected device');
    }
    const offered = candidate.version && (origin?.kind === 'legacy-npm' || !current || compareReleases(candidate.version, current) > 0) ? candidate.version : undefined;
    if (input.action === 'check' || input.action === 'check-independent') {
      await update({ ...(standalone ? { independentVersion: candidate.version } : { version: offered, incompatible: candidate.incompatible }), rollback: rollback?.version });
      await this.cleanup(config);
      return;
    }
    const version = installing ? input.version ?? candidate.version : input.action === 'rollback' ? rollback!.version : offered;
    if (!version) throw new ExternalAgentError('update_unavailable', candidate.incompatible ? `The current Varin adapter does not support ${candidate.incompatible}` : 'No newer compatible version is available');
    job.state.version = version;
    this.changed();

    if (archive) {
      const record = current ? { version: current, installedVersion: version, command: config.command } : undefined;
      await this.saveRollback(config.id, record);
      let command: string;
      try {
        if (rollback?.command && input.action === 'rollback') {
          const saved = await this.inspect({ ...config, command: rollback.command });
          if (saved?.version !== version) throw new ExternalAgentError('rollback_unavailable', 'The previous archive is unavailable');
          this.stage(job, 'activating');
          command = rollback.command;
          await this.activate(config, command, config.args);
        } else {
          if (!binary || version !== candidate.version) throw new ExternalAgentError('update_unavailable', 'This archive version is unavailable');
          command = await this.installArchive(job, config, profile, binary, version);
        }
      } catch (error) {
        await this.saveRollback(config.id, previous);
        throw error;
      }
      await this.cleanup({ ...config, command });
      installedConfig = { ...config, command };
    } else if (origin?.kind === 'brew' || origin?.kind === 'claude-native') {
      const launch = origin.kind === 'brew' ? await this.manager(config, path.join(origin.prefix, 'bin', 'brew')) : await this.deps.executable({ ...config, args: [] });
      const args = origin.kind === 'brew' ? ['upgrade', origin.cask ? '--cask' : '--formula', origin.token] : ['update'];
      await this.replace(job, replacementIdentity(origin, found.executable!), async () => {
        this.stage(job, 'installing');
        await this.run(job, launch, args, this.deps.directory);
      });
    } else {
      if (!packageName || releaseVersion(version) !== version) throw new ExternalAgentError('invalid_request', 'Choose one published package version');
      if (profile.id === 'pi') requirePiRpcVersion(version);
      const npmCommand = npm ?? await this.manager(config, 'npm');
      const userPrefix = userProgramPrefix(npmCommand.env);
      const useUserPrefix = migratingToUser || installing && input.location === 'user';
      const prefix = useUserPrefix ? userPrefix : origin?.kind === 'npm' ? origin.prefix :
        await this.run(job, npmCommand, ['prefix', '-g'], this.deps.directory);
      if (!path.isAbsolute(prefix)) throw new Error('npm did not report an absolute installation prefix');
      const args = ['install', '-g', '--prefix', prefix, '--engine-strict', `${packageName}@${version}`];
      const key = replacementIdentity({ kind: 'npm', prefix, packageName, onPath: onPath(npmBin(prefix), npmCommand.env) }, config.command);
      const record = current && !standalone ? { version: current, installedVersion: version, programKey: key } : undefined;
      let started = false;
      try {
        await this.replace(job, key, async () => {
          this.stage(job, 'installing');
          await this.saveRollback(config.id, record);
          started = true;
          await this.run(job, npmCommand, args, this.deps.directory);
          if (installing || origin?.kind === 'legacy-npm') {
            const explicit = useUserPrefix || !onPath(npmBin(prefix), npmCommand.env);
            const command = explicit ? path.join(npmBin(prefix), `${profile.launch.command}${process.platform === 'win32' ? '.cmd' : ''}`) : profile.launch.command;
            this.stage(job, 'activating');
            await this.activate(config, command, config.args);
            installedConfig = { ...config, command };
          }
        });
      } catch (error) {
        if (started) {
          const observed = await this.deps.detect(config).catch(() => undefined);
          if (releaseVersion(observed?.version) !== version) await this.saveRollback(config.id, previous);
        }
        if (error instanceof ExternalAgentError && error.code === 'installation_permission_denied') {
          const prefixArg = process.platform === 'win32' ? `'${prefix.replaceAll("'", "''")}'` : `'${prefix.replaceAll("'", "'\\''")}'`;
          job.state.terminalCommand = `${process.platform === 'win32' ? '' : 'sudo '}npm install -g --prefix ${prefixArg} --engine-strict ${packageName}@${version}`;
          if (!useUserPrefix && (installing || origin?.kind === 'legacy-npm')) {
            job.state.userPrefix = userPrefix;
            job.state.userPrefixOnPath = onPath(npmBin(userPrefix), npmCommand.env);
          }
        }
        throw error;
      }
      if (installedConfig !== config) await this.cleanup(installedConfig);
    }
    await update({ installedVersion: version, rollback: archive || packageName && origin?.kind !== 'brew' && origin?.kind !== 'claude-native' ? (standalone ? undefined : current) : undefined });
  }

  private async installArchive(job: Job, config: ExternalAgentConfiguration, profile: ExternalAgentProfile, binary: Archive, version: string) {
    const root = this.root(config.id);
    const signal = job.controller.signal;
    await mkdir(root, { recursive: true });
    const generation = randomUUID();
    const staging = path.join(root, `.preparing-${generation}`);
    const destination = path.join(root, generation);
    await mkdir(staging);
    let published = false;
    let archivePath: string | undefined;
    try {
        this.stage(job, "downloading");
        const response = await this.deps.fetch(binary.archive, { signal });
        if (!response.ok || !response.body)
          throw new Error(`Download returned ${response.status}`);
        const archive = path.join(root, `.download-${generation}`);
        archivePath = archive;
        const digest = createHash("sha256");
        const total = Number(response.headers.get('content-length'));
        if (total > 0) job.state.totalBytes = total;
        let progress = -1;
        const bytes = Readable.fromWeb(
          response.body as import("node:stream/web").ReadableStream,
        );
        bytes.on('data', (chunk: Buffer) => {
          digest.update(chunk);
          job.state.downloadedBytes = (job.state.downloadedBytes ?? 0) + chunk.length;
          const next = total > 0 ? Math.floor(job.state.downloadedBytes / total * 100) : 0;
          if (next !== progress) { progress = next; this.changed(); }
        });
        await pipeline(bytes, createWriteStream(archive), { signal });
        if (binary.sha256 && digest.digest("hex") !== binary.sha256)
          throw new Error("Downloaded archive failed SHA-256 verification");
        this.stage(job, "installing");
        if (new URL(binary.archive).pathname.endsWith(".zip")) {
          const zip = new AdmZip(archive);
          for (const entry of zip.getEntries())
            childPath(staging, entry.entryName);
          await zip.extractAllToAsync(staging, true, false);
        } else
          await extractTar({
            file: archive,
            cwd: staging,
            strict: true,
            preservePaths: false,
          });
        await rm(archive);
        const command = binary.cmd.replaceAll("\\", "/");
        if (process.platform !== "win32") {
          await chmod(childPath(staging, command), 0o755);
          if (profile.id === "antigravity")
            await chmod(path.join(staging, "localharness_external"), 0o755);
        }
      signal.throwIfAborted();
      // Compare canonical paths so a symlink or junction above the generation is harmless.
      const canonicalStaging = await realpath(staging);
      const entry = await realpath(childPath(staging, command));
      childPath(canonicalStaging, path.relative(canonicalStaging, entry));
      await writeFile(
        path.join(staging, ".varin-installation.json"),
        JSON.stringify({
          profileId: profile.id,
          version,
          command,
        } satisfies Manifest),
      );
      await rename(staging, destination);
      published = true;
      signal.throwIfAborted();
      this.stage(job, "activating");
      const executable = childPath(destination, command);
      await this.activate(config, executable, config.args);
      return executable;
    } finally {
      if (archivePath) await rm(archivePath, { force: true });
      if (!published) {
        try {
          await this.deps.removeProgram(staging);
        } catch (error) {
          job.log += `\nPreparation files retained: ${error instanceof Error ? error.message : String(error)}\n`;
        }
      }
    }
  }
  private async activate(
    original: ExternalAgentConfiguration,
    command: string,
    args: string[],
  ) {
    const settings = await this.deps.settings();
    const current = settings.agents.find((agent) => agent.id === original.id);
    if (
      !current ||
      current.harness !== original.harness ||
      current.profileId !== original.profileId ||
      current.command !== original.command ||
      JSON.stringify(current.args) !== JSON.stringify(original.args)
    )
      throw new ExternalAgentError(
        "configuration_changed",
        "The program configuration changed during installation; the prepared installation was retained",
      );
    await this.deps.configure(
      {
        defaultAgent: settings.defaultAgent,
        agents: settings.agents.map((agent) =>
          agent.id === original.id
            ? {
                ...agent,
                command,
                args,
              }
            : agent,
        ),
      },
      settings.revision,
      randomUUID(),
    );
  }
  async close() {
    this.closing = true;
    clearTimeout(this.checkTimer);
    for (const job of this.jobs.values())
      if (!["activating", "removing"].includes(job.state.stage))
        job.controller.abort();
    await Promise.all([...this.jobs.values()].map((job) => job.work));
    await this.cacheWrite;
    this.changed();
  }
}
