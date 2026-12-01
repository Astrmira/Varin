import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { join } from "node:path";
import type { ComputerDesktop, ComputerMachine, ComputerPlatform, ComputerVmBinding, ComputerVmCreateParams,
  ComputerVmDescriptor, ComputerVmProviderConfig, ComputerVmState } from "@varin/protocol";
import type { ComputerService, ComputerServiceOptions } from "./computer-service.js";
import { HarnessServiceError } from "../harness/service-error.js";
import { computerDriverDir } from "./driver-host.js";
import { createLibvirtProvider } from "./libvirt-provider.js";
import { prepareVmGuestSeed } from "./vm-guest-seed.js";
import { resolveDebianCloudImage, downloadDebianCloudImage } from "./vm-guest-image.js";
import { forgetVmGuestPassword, probeVmGuest, vmGuestBootstrapStatus, vmGuestIpv4, vmGuestPassword } from "./vm-guest-connection.js";
import type { VmExec, VmProvider } from "./vm-provider.js";

type VmOptions = Pick<ComputerServiceOptions, "vmExec" | "vmProviderFactory" | "vmProviders" | "hostId" | "dataDir" |
  "driverDir" | "appVersion" | "vmGuestFetch" | "registerVmGuest" | "removeVmGuest" | "remoteHosts">;

interface VmCatalog {
  getMachine(id: string): Promise<ComputerMachine | null>;
  listMachines(): Promise<ComputerMachine[]>;
  saveMachine(id: string, state: ComputerMachine["status"], payload: Record<string, unknown>): Promise<unknown>;
  findGuestDesktop(connectionId: string, hostId: string): Promise<ComputerDesktop | undefined | null>;
  markRemoteDesktopsUnavailable(connectionId: string, detail: string): Promise<void>;
  refreshRemoteDesktops(): Promise<void>;
  probeDesktop(id: string): Promise<ComputerDesktop>;
}

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

export function createVmLifecycle(options: VmOptions, platform: ComputerPlatform, catalog: VmCatalog) {
  let closed = false;
  let closing: Promise<void> | undefined;
  const active = new Set<Promise<unknown>>();
  const admit = <T>(operation: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new HarnessServiceError("unavailable", "Computer VM service is closed"));
    const task = operation();
    active.add(task);
    const remove = () => { active.delete(task); };
    void task.then(remove, remove);
    return task;
  };
  const reconcile = () => closed ? Promise.resolve() : admit(reconcileVmGuests);
  const refreshGuests = () => { void reconcile().catch(() => undefined); };

  const vmExec: VmExec = options.vmExec ?? ((command, args, execOptions) => new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: [execOptions?.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, LC_ALL: "C" } });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (execOptions?.stdin !== undefined) {
      child.stdin?.end(execOptions.stdin);
    }
  }));

  const vmProviderCache = new Map<string, VmProvider>();
  const vmMutations = new Map<string, Promise<unknown>>();
  const serializeVm = <T>(machineId: string, operation: () => Promise<T>): Promise<T> => {
    const task = (vmMutations.get(machineId) ?? Promise.resolve()).catch(() => undefined).then(operation);
    vmMutations.set(machineId, task);
    return task.finally(() => { if (vmMutations.get(machineId) === task) vmMutations.delete(machineId); });
  };
  const vmProviderFactory = options.vmProviderFactory ?? ((config: ComputerVmProviderConfig, exec: VmExec) =>
    createLibvirtProvider(config, exec));

  const vmProviderFor = async (providerId: string): Promise<{ config: ComputerVmProviderConfig; provider: VmProvider }> => {
    const configs = options.vmProviders ? await options.vmProviders() : [];
    const config = configs.find((entry) => entry.id === providerId);
    if (!config) {
      throw new HarnessServiceError("not-found", `Unknown VM provider "${providerId}"`);
    }
    let provider = vmProviderCache.get(providerId);
    if (!provider || JSON.stringify(provider.config) !== JSON.stringify(config)) {
      provider = vmProviderFactory(config, vmExec);
      vmProviderCache.set(providerId, provider);
    }
    return { config, provider };
  };

  const boundVmProvider = async (binding: ComputerVmBinding): Promise<VmProvider> => {
    const { provider } = await vmProviderFor(binding.providerId);
    if (provider.config.uri !== binding.uri || (provider.config.storagePool || "default") !== (binding.storagePool || "default")) {
      throw new HarnessServiceError("unavailable", "VM provider target or storage pool changed; restore its recorded connection before operating this machine");
    }
    return provider;
  };

  const vmMachineFor = async (machineId: string): Promise<ComputerMachine> => {
    const machine = await catalog.getMachine(machineId);
    if (!machine || machine.provider !== "virtual" || !machine.vm) {
      throw new HarnessServiceError("not-found", `Unknown virtual machine "${machineId}"`);
    }
    if (!machine.vm.domainUuid) {
      throw new HarnessServiceError("invalid-params", `Virtual machine "${machineId}" was never defined — retry createVm`);
    }
    return machine;
  };

  const statusForVmState = (state: ComputerVmState): { status: ComputerMachine["status"]; detail?: string } => {
    switch (state) {
      case "running": return { status: "active" };
      case "paused": return { status: "unavailable", detail: "domain paused" };
      case "shutoff": return { status: "unavailable", detail: "domain shut off" };
      case "crashed": return { status: "unavailable", detail: "domain crashed" };
      default: return { status: "unavailable", detail: "provider state unknown" };
    }
  };

  const describeVm = async (machine: ComputerMachine): Promise<ComputerVmDescriptor> => {
    const binding = machine.vm!;
    let state: ComputerVmState = "unknown";
    let statusDetail: string | undefined;
    try {
      const provider = await boundVmProvider(binding);
      state = await provider.domainState(binding.domainUuid);
    } catch (error) {
      statusDetail = error instanceof Error ? error.message : String(error);
    }
    const mapped = statusForVmState(state);
    const detail = statusDetail ?? mapped.detail;
    return {
      machineId: machine.id,
      name: machine.name,
      binding,
      state,
      ...(detail ? { statusDetail: detail } : {}),
      createdAt: machine.createdAt,
      updatedAt: machine.updatedAt,
    };
  };

  const vmGuestReconciling = new Map<string, Promise<void>>();
  const reconcileVmGuests = async (): Promise<void> => {
    if (!options.registerVmGuest) return;
    const machines = (await catalog.listMachines())
      .filter((machine) => machine.status !== "archived"
        && !!machine.vm?.guest);
    if (closed) return;
    await Promise.allSettled(machines.map((machine) => {
      const pending = vmGuestReconciling.get(machine.id);
      if (pending) return pending;
      const task = serializeVm(`vm:${machine.vm!.providerId}:${machine.name}`, async () => {
        const fresh = await vmMachineFor(machine.id);
        const binding = fresh.vm!;
        const guest = binding.guest;
        if (!guest) return;
        const provider = await boundVmProvider(binding);
        const state = await provider.domainState(binding.domainUuid).catch((): ComputerVmState => "unknown");
        if (state === "shutoff" || state === "crashed") {
          await catalog.markRemoteDesktopsUnavailable(`vm:${binding.domainUuid}`, `Guest domain is ${state}`);
          if (guest.state === "stopped") return;
          guest.state = "stopped";
          guest.detail = `Guest domain is ${state}`;
        } else if (state === "running") {
          if (guest.state === "ready" && guest.apiUrl && guest.hostId) {
            const liveHostId = await probeVmGuest(guest.apiUrl, options.appVersion!, options.vmGuestFetch).catch(() => null);
            const connection = (await options.remoteHosts?.())?.find((entry) => entry.id === `vm:${binding.domainUuid}`);
            if (liveHostId === guest.hostId && connection?.apiUrl === guest.apiUrl && connection.clientToken) return;
            if (liveHostId === guest.hostId) {
              guest.state = "preparing";
              guest.detail = "Restoring the guest Host connection";
            } else {
            // A running domain does not imply its Host is still usable. In
            // particular a Host upgrade can leave an older guest runtime here.
              guest.state = "preparing";
              guest.detail = "Guest Host is unavailable or its version differs from this Host";
            }
            await catalog.saveMachine(fresh.id, "unavailable", {
              id: fresh.id, name: fresh.name, provider: "virtual", platform: "linux", coordinatorHostId: options.hostId,
              vm: binding, createdAt: fresh.createdAt, statusDetail: guest.detail,
            });
            if (liveHostId !== guest.hostId) {
              await options.removeVmGuest?.(`vm:${binding.domainUuid}`);
              await catalog.refreshRemoteDesktops();
            }
          }
          const noteBootstrapFailure = async () => {
            const status = await vmGuestBootstrapStatus(vmExec, binding.uri, binding.domainUuid);
            if (!status?.startsWith("failed:") || guest.detail === `Guest bootstrap ${status}`) return;
            guest.state = "failed";
            guest.detail = `Guest bootstrap ${status}`;
            await catalog.saveMachine(fresh.id, "unavailable", {
              id: fresh.id, name: fresh.name, provider: "virtual", platform: "linux", coordinatorHostId: options.hostId,
              vm: binding, createdAt: fresh.createdAt, statusDetail: guest.detail,
            });
          };
          const ip = await vmGuestIpv4(vmExec, binding.uri, binding.domainUuid);
          if (!ip) { await noteBootstrapFailure(); return; }
          const apiUrl = `http://${ip}:8765`;
          const hostId = await probeVmGuest(apiUrl, options.appVersion!, options.vmGuestFetch).catch(() => null);
          if (!hostId) { await noteBootstrapFailure(); return; }
          if (guest.hostId && guest.hostId !== hostId) {
            if (guest.state === "failed" && guest.detail === "Guest Host identity changed; the recorded desktop cannot be rebound to another Host") return;
            guest.state = "failed";
            guest.detail = "Guest Host identity changed; the recorded desktop cannot be rebound to another Host";
            await catalog.saveMachine(fresh.id, "unavailable", {
              id: fresh.id, name: fresh.name, provider: "virtual", platform: "linux", coordinatorHostId: options.hostId,
              vm: binding, createdAt: fresh.createdAt, statusDetail: guest.detail,
            });
            return;
          }
          const connectionId = `vm:${binding.domainUuid}`;
          const password = await vmGuestPassword(options.dataDir!, binding.domainUuid);
          await options.registerVmGuest!({ connectionId, label: fresh.name, apiUrl, password,
            hostId });
          await catalog.refreshRemoteDesktops();
          const mirror = await catalog.findGuestDesktop(connectionId, hostId);
          if (!mirror) return;
          try {
            const ready = await catalog.probeDesktop(mirror.id);
            if (ready.status !== "available" || ready.capabilities?.status !== "ready") return;
          } catch { return; }
          guest.connectionId = connectionId;
          guest.hostId = hostId;
          guest.apiUrl = apiUrl;
          guest.state = "ready";
          delete guest.detail;
        } else return;
        await catalog.saveMachine(fresh.id, guest.state === "ready" ? "active" : "unavailable", {
          id: fresh.id, name: fresh.name, provider: "virtual", platform: "linux", coordinatorHostId: options.hostId,
          vm: binding, createdAt: fresh.createdAt,
          statusDetail: guest.state === "ready" ? "Guest Host and desktop are ready" : guest.detail,
        });
      }).catch(async (error) => {
        const fresh = await vmMachineFor(machine.id);
        if (fresh.status === "archived" || !fresh.vm?.guest || fresh.vm.guest.state === "ready") return;
        fresh.vm.guest.detail = error instanceof Error ? error.message : String(error);
        await catalog.saveMachine(fresh.id, "unavailable", {
          id: fresh.id, name: fresh.name, provider: "virtual", platform: "linux", coordinatorHostId: options.hostId,
          vm: fresh.vm, createdAt: fresh.createdAt, statusDetail: fresh.vm.guest.detail,
        });
      });
      vmGuestReconciling.set(machine.id, task);
      void task.finally(() => { if (vmGuestReconciling.get(machine.id) === task) vmGuestReconciling.delete(machine.id); }).catch(() => {});
      return task;
    }));
  };

  const listVms = async (): Promise<ComputerVmDescriptor[]> => {
    refreshGuests();
    const machines = (await catalog.listMachines())
      .filter((m) => m.provider === "virtual" && !!m.vm && m.status !== "archived");
    const descriptors: ComputerVmDescriptor[] = [];
    for (const machine of machines) {
      const descriptor = await describeVm(machine);
      // Listing is a projection. A stale read must not resurrect a machine
      // archived by a concurrent delete.
      descriptors.push(descriptor);
    }
    return descriptors;
  };

  const createVm = async (params: ComputerVmCreateParams): Promise<{ machine: ComputerMachine; created: boolean }> => serializeVm(`vm:${params.providerId}:${params.name}`, async () => {
    const providerId = asString(params.providerId);
    const name = asString(params.name);
    if (!providerId || !name) {
      throw new HarnessServiceError("invalid-params", "providerId and name are required");
    }
    const { provider } = await vmProviderFor(providerId);
    const existing = (await catalog.listMachines())
      .find((machine) => machine.provider === "virtual" && machine.vm?.providerId === providerId && machine.name === name && machine.status !== "archived") ?? null;
    const machineId = existing?.id ?? `vm:${providerId}:${randomUUID()}`;
    if (existing?.vm) await boundVmProvider(existing.vm);
    const now = new Date().toISOString();
    const binding: ComputerVmBinding = existing?.vm ?? {
      providerId, kind: "libvirt", uri: provider.config.uri,
      storagePool: provider.config.storagePool || "default",
      domainUuid: randomUUID(), volumePaths: [], steps: [],
    };
    const managed = params.managed === true || Boolean(binding.guest);
    if (managed && existing && !binding.guest) throw new HarnessServiceError("invalid-params", "This existing VM was created without a managed guest recipe");
    if (managed && (platform !== "linux" || process.arch !== "x64" || provider.config.uri !== "qemu:///system")) {
      throw new HarnessServiceError("unavailable", "Managed VM preparation requires a Linux x64 Host on the configured local libvirt server");
    }
    if (managed && (!options.appVersion || !options.registerVmGuest || !options.dataDir)) {
      throw new HarnessServiceError("unavailable", "Managed VM guest registration is not configured on this Host");
    }
    if (managed && params.baseImage) throw new HarnessServiceError("invalid-params", "The managed Debian recipe selects its own verified cloud image");
    if (managed && !binding.guest) binding.guest = { recipe: "debian13-xvnc", state: "preparing" };
    if (managed && existing?.vm?.guest?.state === "ready") {
      const state = await provider.domainState(binding.domainUuid).catch((): ComputerVmState => "unknown");
      if (state !== "unknown") return { machine: existing, created: false };
    }
    const persist = async (status: ComputerMachine["status"], detail?: string) => catalog.saveMachine(machineId, status, {
      id: machineId, name, provider: "virtual", platform: "linux", coordinatorHostId: options.hostId,
      vm: binding, createdAt: existing?.createdAt ?? now, ...(detail ? { statusDetail: detail } : {}),
    });
    // The UUID is durable before any provider side effect. A matching name
    // alone never grants authority over an existing domain or its disks.
    await persist("unavailable", "Creation is being reconciled with the provider");
    let seed: Awaited<ReturnType<typeof prepareVmGuestSeed>> | undefined;
    let imageDownload: Awaited<ReturnType<typeof downloadDebianCloudImage>> | undefined;
    try {
      let baseImage = asString(params.baseImage);
      if (managed) {
        const guest = binding.guest!;
        guest.state = "preparing";
        const tool = await vmExec("sh", [join(options.driverDir ?? computerDriverDir(), "linux", "prepare-vm.sh")]);
        if (tool.code !== 0) throw new HarnessServiceError("unavailable", tool.stderr.trim() || "NoCloud seed tooling is unavailable");
        const password = await vmGuestPassword(options.dataDir!, binding.domainUuid);
        seed = await prepareVmGuestSeed({ driverDir: options.driverDir ?? computerDriverDir(), domainUuid: binding.domainUuid,
          password, expectedVersion: options.appVersion!, exec: vmExec });
        guest.runtimeSha256 = seed.runtimeSha256;
        await persist("unavailable", "Guest runtime and NoCloud seed verified");
        const image = guest.image ?? await resolveDebianCloudImage(options.vmGuestFetch);
        guest.image = image;
        await persist("unavailable", `Debian image ${image.version} selected`);
        imageDownload = await downloadDebianCloudImage(image, options.vmGuestFetch);
        if (!provider.stageBaseImage) throw new HarnessServiceError("unavailable", "This provider cannot stage a managed cloud image");
        baseImage = await provider.stageBaseImage({ domainUuid: binding.domainUuid, file: imageDownload.file,
          volumePaths: binding.volumePaths, uploaded: guest.imageUploaded === true,
          checkpoint: async (paths) => { binding.volumePaths = paths; await persist("unavailable", "Cloud image allocation receipt committed"); } });
        guest.imageUploaded = true;
        binding.steps.push({ step: "guest-image", status: "done", detail: `${image.ref} sha512:${image.sha512}`, at: new Date().toISOString() });
        await persist("unavailable", "Verified Debian cloud image uploaded");
      }
      const priorSteps = [...binding.steps];
      const outcome = await provider.create({
        name,
        memoryMiB: params.memoryMiB ?? 4096,
        vcpus: params.vcpus ?? 4,
        diskGiB: params.diskGiB ?? 40,
        ...(baseImage ? { baseImage } : {}),
        ...(seed ? { seedIsoFile: seed.isoFile } : {}),
        domainUuid: binding.domainUuid,
        volumePaths: binding.volumePaths,
        checkpoint: async (progress) => {
          binding.volumePaths = progress.volumePaths;
          binding.steps = [...priorSteps, ...progress.steps.map((entry) => ({ ...entry, at: new Date().toISOString() }))];
          await persist("unavailable", "Creation in progress; allocation receipt committed");
        },
      });
      if (outcome.domainUuid && outcome.domainUuid !== binding.domainUuid) throw new HarnessServiceError("failed", "Provider returned another domain's identity");
      binding.volumePaths = outcome.volumePaths;
      binding.steps = [...priorSteps, ...outcome.steps.map((entry) => ({ ...entry, at: new Date().toISOString() }))];
      if (!outcome.ok) throw new HarnessServiceError("failed", outcome.error ?? "VM create failed");
      let state = await provider.domainState(binding.domainUuid).catch((): ComputerVmState => "unknown");
      if (managed && state === "shutoff") {
        await provider.start(binding.domainUuid);
        state = await provider.domainState(binding.domainUuid).catch((): ComputerVmState => "unknown");
      }
      const mapped = statusForVmState(state);
      if (managed && state !== "running") throw new HarnessServiceError("unavailable", `Guest domain did not start: ${state}`);
      await persist(mapped.status, managed ? "Guest Host is bootstrapping" : mapped.detail);
      if (managed) refreshGuests();
      return { machine: await vmMachineFor(machineId), created: outcome.adopted !== true };
    } catch (error) {
      if (binding.guest) { binding.guest.state = "failed"; binding.guest.detail = error instanceof Error ? error.message : String(error); }
      await persist("unavailable", error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      await Promise.allSettled([seed?.cleanup(), imageDownload?.cleanup()]);
    }
  });

  const withVmMachine = async <T>(machineId: string, operation: (machine: ComputerMachine) => Promise<T>): Promise<T> => {
    const initial = await vmMachineFor(machineId);
    return serializeVm(`vm:${initial.vm!.providerId}:${initial.name}`, async () => operation(await vmMachineFor(machineId)));
  };

  const vmAction = async (params: { machineId: string; action: "start" | "shutdown" | "reboot" | "upgrade" }): Promise<ComputerVmDescriptor> => withVmMachine(params.machineId, async (machine) => {
    if (machine.status === "archived") throw new HarnessServiceError("invalid-params", "This virtual machine was deleted");
    const provider = await boundVmProvider(machine.vm!);
    const uuid = machine.vm!.domainUuid;
    if (params.action === "upgrade") {
      if (!machine.vm?.guest || !options.dataDir || !options.appVersion || !provider.upgradeSeed) {
        throw new HarnessServiceError("unavailable", "This VM has no supported managed guest upgrade path");
      }
      if (await provider.domainState(uuid) !== "shutoff") {
        throw new HarnessServiceError("invalid-params", "Shut down the VM before upgrading its guest runtime");
      }
      const tool = await vmExec("sh", [join(options.driverDir ?? computerDriverDir(), "linux", "prepare-vm.sh")]);
      if (tool.code !== 0) throw new HarnessServiceError("unavailable", tool.stderr.trim() || "NoCloud seed tooling is unavailable");
      const password = await vmGuestPassword(options.dataDir, uuid);
      const seed = await prepareVmGuestSeed({ driverDir: options.driverDir ?? computerDriverDir(), domainUuid: uuid,
        password, expectedVersion: options.appVersion, exec: vmExec });
      try { await provider.upgradeSeed({ domainUuid: uuid, isoFile: seed.isoFile, volumePaths: machine.vm.volumePaths }); }
      finally { await seed.cleanup(); }
      machine.vm.guest.runtimeSha256 = seed.runtimeSha256;
      machine.vm.guest.state = "stopped";
      machine.vm.guest.detail = "Guest runtime staged; start the VM to install it";
      machine.vm.steps.push({ step: "guest-upgrade", status: "done", detail: `sha256:${seed.runtimeSha256}`, at: new Date().toISOString() });
      await catalog.saveMachine(machine.id, "unavailable", {
        id: machine.id, name: machine.name, provider: "virtual", platform: machine.platform,
        coordinatorHostId: machine.coordinatorHostId, statusDetail: machine.vm.guest.detail,
        vm: machine.vm, createdAt: machine.createdAt,
      });
      await catalog.markRemoteDesktopsUnavailable(`vm:${uuid}`, "Guest runtime staged; VM is shut off");
      return describeVm(machine);
    }
    if (params.action === "start") await provider.start(uuid);
    else if (params.action === "shutdown") await provider.shutdown(uuid);
    else await provider.reboot(uuid);
    const state = await provider.domainState(uuid).catch((): ComputerVmState => "unknown");
    const mapped = statusForVmState(state);
    if (machine.vm?.guest) {
      if (state === "shutoff" || state === "crashed") {
        machine.vm.guest.state = "stopped";
        machine.vm.guest.detail = `Guest domain is ${state}`;
      } else if (params.action !== "shutdown") {
        machine.vm.guest.state = "preparing";
        machine.vm.guest.detail = "Guest Host is restarting";
      }
    }
    await catalog.saveMachine(machine.id, mapped.status, {
      id: machine.id,
      name: machine.name,
      provider: "virtual",
      platform: machine.platform,
      coordinatorHostId: machine.coordinatorHostId,
      statusDetail: mapped.detail,
      vm: machine.vm,
      createdAt: machine.createdAt,
    });
    if (machine.vm?.guest?.state === "stopped") {
      await catalog.markRemoteDesktopsUnavailable(`vm:${uuid}`, `Guest domain is ${state}`);
    }
    if (machine.vm?.guest?.state === "preparing") refreshGuests();
    return describeVm(machine);
  });

  const deleteVm = async (machineId: string, deleteDisks = false): Promise<void> => withVmMachine(machineId, async (machine) => {
    const provider = await boundVmProvider(machine.vm!);
    await provider.delete(machine.vm!.domainUuid, machine.vm!.volumePaths, deleteDisks);
    if (machine.vm?.guest) {
      await options.removeVmGuest?.(`vm:${machine.vm.domainUuid}`);
      await catalog.refreshRemoteDesktops();
    }
    // The record is archived, not erased — the create journal stays evidence
    // of what this Host once owned; archived machines leave `listVms`.
    await catalog.saveMachine(machine.id, "archived", {
      id: machine.id,
      name: machine.name,
      provider: "virtual",
      platform: machine.platform,
      coordinatorHostId: machine.coordinatorHostId,
      statusDetail: deleteDisks ? "domain and volumes removed" : "domain removed; volumes retained",
      vm: machine.vm,
      createdAt: machine.createdAt,
    });
    // Retained disks still contain the guest Host and its password. Keep the
    // coordinator's recovery credential with them; erase it only when those
    // UUID-owned disks were actually removed.
    if (deleteDisks && machine.vm?.guest && options.dataDir) {
      await forgetVmGuestPassword(options.dataDir, machine.vm.domainUuid);
    }
  });

  const timer = options.registerVmGuest ? setInterval(refreshGuests, 10_000) : undefined;
  timer?.unref();
  if (timer) refreshGuests();

  return {
    listVms: () => admit(listVms),
    reconcileVmGuests: reconcile,
    createVm: (params: ComputerVmCreateParams) => admit(() => createVm(params)),
    vmAction: (params: Parameters<ComputerService["vmAction"]>[0]) => admit(() => vmAction(params)),
    deleteVm: (id: string, deleteDisks?: boolean) => admit(() => deleteVm(id, deleteDisks)),
    dispose: () => {
      if (closing) return closing;
      closed = true;
      clearInterval(timer);
      closing = Promise.allSettled(active).then(() => { vmProviderCache.clear(); });
      return closing;
    },
  };
}
