import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ExternalAgentConfiguration, ExternalAgentProfile } from '@varin/application-client';
import type { createPlatformEnvironmentRuntime } from '../platform/environment-runtime.js';

const claudeBridge = '@agentclientprotocol/claude-agent-acp';
const claudeSdk = '@anthropic-ai/claude-agent-sdk';
const isFile = async (file: string) => Boolean((await stat(file).catch(() => null))?.isFile());
type ProgramSearch = Pick<ReturnType<typeof createPlatformEnvironmentRuntime>, 'searchPathFor' | 'isExecutable'>;
type InstalledProgram = { executable: string; nodeEntry?: true };
const present = (value: string | undefined | false): value is string => Boolean(value);

/** The desktop app extracts its CLI into a different directory on upgrade. */
export async function findDesktopCodexExecutable(localAppData: string | undefined): Promise<string | undefined> {
  if (!localAppData || !path.isAbsolute(localAppData)) return;
  const root = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const candidates = await Promise.all(entries.filter(entry => entry.isDirectory()).map(async entry => {
    const executable = path.join(root, entry.name, 'codex.exe');
    const metadata = await stat(executable).catch(() => null);
    return metadata?.isFile() ? { executable, modifiedAt: metadata.mtimeMs } : null;
  }));
  return candidates.filter(candidate => candidate !== null)
    .sort((a, b) => b.modifiedAt - a.modifiedAt || a.executable.localeCompare(b.executable))[0]?.executable;
}

function userInstallLocations(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform) {
  const windows = platform === 'win32';
  const absolute = (value: string | undefined) => value && path.isAbsolute(value) ? value : undefined;
  const npm = absolute(env.npm_config_prefix ?? env.NPM_CONFIG_PREFIX);
  const roaming = absolute(env.APPDATA);
  const local = absolute(env.LOCALAPPDATA ?? env.LocalAppData);
  const bun = absolute(env.BUN_INSTALL) ?? path.join(home, '.bun');
  const pnpm = absolute(env.PNPM_HOME) ?? (windows ? local && path.join(local, 'pnpm')
    : platform === 'darwin' ? path.join(home, 'Library', 'pnpm')
      : path.join(absolute(env.XDG_DATA_HOME) ?? path.join(home, '.local', 'share'), 'pnpm'));
  const npmPrefixes = [...new Set([npm, ...(windows ? [roaming && path.join(roaming, 'npm')]
    : [path.join(home, '.local'), '/usr/local', ...(platform === 'darwin' ? ['/opt/homebrew'] : [])])].filter(present))];
  const bins = [path.join(home, '.local', 'bin'), ...npmPrefixes.map(prefix => windows ? prefix : path.join(prefix, 'bin')),
    windows && path.join(home, '.local'),
    path.join(bun, 'bin'), pnpm, windows && local && path.join(local, 'Microsoft', 'WinGet', 'Links'),
    windows && path.join(absolute(env.SCOOP) ?? path.join(home, 'scoop'), 'shims')].filter(present);
  const npmModules = [...npmPrefixes.map(prefix => windows ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules')),
    path.join(home, '.local', ...(windows ? [] : ['lib']), 'node_modules'),
    path.join(bun, 'install', 'global', 'node_modules')];
  return { bins: [...new Set(bins)], npmModules, local };
}

async function findPackageProgram(modules: string[], name: string, command: string, search: ProgramSearch): Promise<InstalledProgram | undefined> {
  for (const directory of modules) {
    const root = path.join(directory, name);
    const manifest = await readFile(path.join(root, 'package.json'), 'utf8')
      .then(raw => JSON.parse(raw) as { name?: string; bin?: string | Record<string, string> }).catch(() => null);
    if (manifest?.name !== name) continue;
    const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.[command];
    if (typeof bin !== 'string' || !bin) continue;
    const executable = path.resolve(root, bin);
    const relative = path.relative(root, executable);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
    if (/\.[cm]?js$/i.test(executable) && await isFile(executable)) return { executable, nodeEntry: true };
    if (search.isExecutable(executable)) return { executable };
  }
}

/** Inspect manifests using the installed package's own lookup paths. */
async function installedDependencyManifest(issuer: string, name: string): Promise<string | undefined> {
  for (const directory of createRequire(issuer).resolve.paths(name) ?? []) {
    const manifest = await realpath(path.join(directory, name, 'package.json')).catch(() => undefined);
    if (manifest) return manifest;
  }
}

/** Follow the installed bridge's Node dependencies, including hoisted packages. */
export async function findClaudeAcpExecutable(bridgeRoots: string[], platform: NodeJS.Platform, arch: string): Promise<string | undefined> {
  for (const root of bridgeRoots) {
    const manifest = await realpath(path.join(root, 'package.json')).catch(() => undefined);
    if (!manifest) continue;
    try {
      if (JSON.parse(await readFile(manifest, 'utf8')).name !== claudeBridge) continue;
      const sdk = await installedDependencyManifest(manifest, claudeSdk);
      if (!sdk) continue;
      const target = `${claudeSdk}-${platform}-${arch}`;
      for (const pkg of platform === 'linux' ? [target, `${target}-musl`] : [target]) {
        const packageFile = await installedDependencyManifest(sdk, pkg);
        if (!packageFile) continue;
        const executable = path.join(path.dirname(packageFile), platform === 'win32' ? 'claude.exe' : 'claude');
        if (await isFile(executable)) return executable;
      }
    } catch { /* A partial bridge installation does not supply a Claude executable. */ }
  }
}

/** The configured path and Host PATH are resolved first by the program owner. */
export async function findInstalledExternalExecutable(config: Pick<ExternalAgentConfiguration, 'harness' | 'command'>,
  profile: ExternalAgentProfile | undefined, env: NodeJS.ProcessEnv, search: ProgramSearch, home = homedir()): Promise<InstalledProgram | undefined> {
  const command = config.command.trim();
  if (path.basename(command) !== command) return;
  const { bins, npmModules, local } = userInstallLocations(env, home, process.platform);
  const launcher = search.searchPathFor(command, bins.join(path.delimiter));
  if (launcher) return { executable: launcher };

  const name = process.platform === 'win32' ? command.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '') : command;
  const packageName = name === profile?.launch.command && profile.installation?.kind === 'npm' ? profile.installation.packageName
    : name === 'claude' && config.harness === 'claude' ? '@anthropic-ai/claude-code' : undefined;
  if (packageName) {
    const declared = await findPackageProgram(npmModules, packageName, name, search);
    if (declared) return declared;
  }
  if (process.platform === 'win32' && config.harness === 'codex' && name === 'codex') {
    const executable = await findDesktopCodexExecutable(local);
    if (executable) return { executable };
  }
  if (config.harness === 'claude' && name === 'claude') {
    const roots = npmModules.map(directory => path.join(directory, claudeBridge));
    const bridge = search.searchPathFor('claude-agent-acp', [env.PATH ?? env.Path, ...bins].filter(Boolean).join(path.delimiter));
    if (bridge) {
      const entry = await realpath(bridge).catch(() => bridge);
      const bin = path.dirname(bridge);
      roots.unshift(path.join(bin, 'node_modules', claudeBridge), path.resolve(bin, '..', 'lib', 'node_modules', claudeBridge),
        path.resolve(path.dirname(entry), '..'));
    }
    const executable = await findClaudeAcpExecutable(roots, process.platform, process.arch);
    if (executable && search.isExecutable(executable)) return { executable };
  }
}
