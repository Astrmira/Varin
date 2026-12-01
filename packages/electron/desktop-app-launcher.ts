import { app, shell } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { access, mkdtemp, readFile, readdir, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildLinuxInstalledApps,
  buildLinuxOpenSpecs,
  fetchLinuxAppIcons,
  filterLinuxInstalledApps,
  readLinuxDesktopEntries,
  type InstalledAppInfo,
  type LinuxDesktopEntry,
  type LinuxOpenSpec,
} from './linux-app-discovery.js';
import { unsupportedAppSpecificOpenError } from './path-open-utils.js';

const execFileAsync = promisify(execFile);
const exists = (file: string) => access(file).then(() => true, () => false);

const JETBRAINS_APP_IDS = new Set([
  'pycharm',
  'intellij',
  'webstorm',
  'phpstorm',
  'rider',
  'rustrover',
  'android-studio',
]);

const CLI_BY_APP_ID: Record<string, string> = {
  vscode: 'code',
  cursor: 'cursor',
  vscodium: 'codium',
  windsurf: 'windsurf',
  zed: 'zed',
};

const WINDOWS_CLI_BY_APP_ID: Record<string, string> = {
  vscode: 'code.cmd',
  cursor: 'cursor.cmd',
  vscodium: 'codium.cmd',
  windsurf: 'windsurf.cmd',
  zed: 'zed.cmd',
};

const WINDOWS_APP_EXECUTABLES: Record<string, readonly string[]> = {
  terminal: ['wt.exe', 'WindowsTerminal.exe'],
  vscode: ['code.exe', 'code.cmd'],
  cursor: ['cursor.exe', 'cursor.cmd'],
  vscodium: ['codium.exe', 'codium.cmd'],
  windsurf: ['windsurf.exe', 'windsurf.cmd'],
  zed: ['zed.exe', 'zed.cmd'],
  'visual-studio': ['devenv.exe'],
  'sublime-text': ['subl.exe', 'sublime_text.exe'],
};

const WINDOWS_APP_ID_BY_NAME = new Map<string, string>([
  ['finder', 'finder'],
  ['file explorer', 'finder'],
  ['terminal', 'terminal'],
  ['windows terminal', 'terminal'],
  ['visual studio code', 'vscode'],
  ['cursor', 'cursor'],
  ['vscodium', 'vscodium'],
  ['windsurf', 'windsurf'],
  ['zed', 'zed'],
  ['visual studio', 'visual-studio'],
  ['sublime text', 'sublime-text'],
]);

const getWindowsAppIdForName = (appName: unknown): string => WINDOWS_APP_ID_BY_NAME.get(String(appName || '').trim().toLowerCase()) || '';

const whereProbes = new Map<string, Promise<string | null>>();
const runWhere = (program: string): Promise<string | null> => {
  const pending = whereProbes.get(program);
  if (pending) return pending;

  const result = execFileAsync('where.exe', [program], { encoding: 'utf8', windowsHide: true })
    .then(({ stdout }) => stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? null, () => null)
    .finally(() => whereProbes.delete(program));
  whereProbes.set(program, result);
  return result;
};

const findWindowsExecutable = async (appId: string): Promise<string | null> => {
  for (const program of WINDOWS_APP_EXECUTABLES[appId] || []) {
    const resolved = await runWhere(program);
    if (resolved) return resolved;
  }
  return null;
};

const resolveWindowsScriptIconExecutable = async (scriptPath: string): Promise<string | null> => {
  if (!scriptPath || !/\.(?:cmd|bat)$/i.test(scriptPath)) return null;
  let source = '';
  try {
    source = await readFile(scriptPath, 'utf8');
  } catch {
    return null;
  }
  const scriptDir = path.dirname(scriptPath);
  const matches = [...source.matchAll(/(?:(?:%~dp0|%~dp0\\|%~dp0\/|\.\.\\|\.\.\/|[A-Za-z]:\\|[A-Za-z]:\/)[^"'\r\n]*?\.exe)/gi)];
  for (const match of matches) {
    const raw = String(match[0] || '').replace(/^%~dp0[\\/]?/i, '').trim();
    const candidate = path.isAbsolute(raw) ? raw : path.resolve(scriptDir, raw);
    if (await exists(candidate)) return candidate;
  }
  return null;
};

let windowsTerminalPackagePath: Promise<string | null> | undefined;

const findWindowsTerminalPackagePath = async (): Promise<string | null> => {
  const powershell = await runWhere('powershell.exe') ?? await runWhere('pwsh.exe');
  if (powershell) {
    const command = '$packages = @(' +
      'Get-AppxPackage -Name Microsoft.WindowsTerminal -ErrorAction SilentlyContinue;' +
      'Get-AppxPackage -Name Microsoft.WindowsTerminalPreview -ErrorAction SilentlyContinue' +
      ') | Where-Object { $_.InstallLocation } | Sort-Object Version -Descending; ' +
      'if ($packages) { $packages[0].InstallLocation }';
    try {
      const { stdout } = await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
        encoding: 'utf8',
        windowsHide: true,
      });
      const packagePath = stdout.split(/\r?\n/).map(line => line.trim()).find(Boolean);
      if (packagePath && await exists(packagePath)) return packagePath;
    } catch { /* WindowsApps discovery below also works without PowerShell. */ }
  }

  const roots = new Set([process.env.ProgramW6432, process.env.ProgramFiles, 'C:\\Program Files']);
  for (const root of roots) {
    if (!root) continue;
    const windowsAppsPath = path.join(root, 'WindowsApps');
    const entries = await readdir(windowsAppsPath, { withFileTypes: true }).catch(() => []);
    const packages = entries.filter(entry => entry.isDirectory() && /^Microsoft\.WindowsTerminal(?:Preview)?_.*__8wekyb3d8bbwe$/i.test(entry.name))
      .map(entry => entry.name).sort().reverse();
    const selected = packages.find(name => /^Microsoft\.WindowsTerminal_/i.test(name)) ?? packages[0];
    if (selected) return path.join(windowsAppsPath, selected);
  }
  return null;
};

const resolveWindowsTerminalPackagePath = () => windowsTerminalPackagePath ??= findWindowsTerminalPackagePath();

const resolveWindowsTerminalIconPath = async () => {
  const packagePath = await resolveWindowsTerminalPackagePath();
  if (!packagePath) return null;
  const candidates = [
    path.join(packagePath, 'Images', 'Square44x44Logo.targetsize-96_altform-unplated.png'),
    path.join(packagePath, 'Images', 'Square44x44Logo.targetsize-96.png'),
    path.join(packagePath, 'Images', 'StoreLogo.scale-200.png'),
    path.join(packagePath, 'Images', 'StoreLogo.scale-100.png'),
  ];
  for (const candidate of candidates) if (await exists(candidate)) return candidate;
  return null;
};

const resolveWindowsTerminalExecutable = async () => {
  const packagePath = await resolveWindowsTerminalPackagePath();
  if (packagePath) {
    const executable = path.join(packagePath, 'WindowsTerminal.exe');
    if (await exists(executable)) return executable;
  }
  return findWindowsExecutable('terminal');
};

const imageFileToDataUrl = async (filePath: string | null): Promise<string | null> => {
  if (!filePath) return null;
  try {
    return `data:image/png;base64,${(await readFile(filePath)).toString('base64')}`;
  } catch {
    return null;
  }
};

interface AppOpenIdentity { appId: string; appName: string }
interface ProjectOpenIdentity extends AppOpenIdentity { projectPath: string }
interface FileOpenIdentity extends AppOpenIdentity { filePath: string }
interface LaunchSpec { args: string[]; program: string; shellStart?: boolean | undefined }

const findWindowsAppExecutable = async ({ appId, appName }: AppOpenIdentity): Promise<string | null> => {
  if (appId === 'finder') {
    const explorerPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    return await exists(explorerPath) ? explorerPath : 'explorer.exe';
  }
  if (appId === 'terminal') return resolveWindowsTerminalExecutable();
  return await findWindowsExecutable(appId) ?? await findWindowsAppNameExecutable(appName);
};

const readWindowsAppIcon = async (appId: string, executable: string | null): Promise<string | null> => {
  if (appId === 'terminal') {
    const image = await imageFileToDataUrl(await resolveWindowsTerminalIconPath());
    if (image) return image;
  }
  if (!executable) return null;
  const iconExecutable = await resolveWindowsScriptIconExecutable(executable);
  return windowsIconToDataUrl(iconExecutable ?? executable);
};

const windowsIconToDataUrl = async (executablePath: string | null): Promise<string | null> => {
  if (!executablePath) return null;
  try {
    const image = await app.getFileIcon(executablePath, { size: 'normal' });
    if (image.isEmpty()) return null;
    return image.toDataURL();
  } catch {
    return null;
  }
};

const findWindowsAppNameExecutable = async (appName: string): Promise<string | null> => {
  const program = `${String(appName || '').trim()}.exe`.replace(/\s+/g, '');
  return program === '.exe' ? null : runWhere(program);
};

const buildWindowsInstalledApps = async (apps: unknown): Promise<InstalledAppInfo[]> => {
  const names = new Set((Array.isArray(apps) ? apps : []).map(name => String(name || '').trim()).filter(Boolean));
  const results: InstalledAppInfo[] = [];
  for (const name of names) {
    const appId = getWindowsAppIdForName(name);
    const executable = await findWindowsAppExecutable({ appId, appName: name });
    if (executable) results.push({ name, iconDataUrl: await readWindowsAppIcon(appId, executable) });
  }
  return results;
};

const fetchWindowsAppIcons = async (apps: unknown): Promise<Array<{ app: string; dataUrl: string }>> => {
  const installed = await buildWindowsInstalledApps(apps);
  return installed.flatMap(entry => entry.iconDataUrl ? [{ app: entry.name, dataUrl: entry.iconDataUrl }] : []);
};

const buildWindowsEditorSpecs = async (targetPath: string, { appId, appName }: AppOpenIdentity): Promise<LaunchSpec[]> => {
  const cli = WINDOWS_CLI_BY_APP_ID[appId];
  const executableNames = WINDOWS_APP_EXECUTABLES[appId] ?? [];
  const programs = new Set<string>();
  const resolvedCli = cli ? await runWhere(cli) : null;
  if (resolvedCli) programs.add(resolvedCli);
  for (const name of executableNames) {
    const executable = name === cli ? resolvedCli : await runWhere(name);
    if (executable) {
      programs.add(executable);
      break;
    }
  }
  const namedExecutable = await findWindowsAppNameExecutable(appName);
  if (namedExecutable) programs.add(namedExecutable);
  return [...programs].map(program => ({ program, args: [targetPath] }));
};

const buildWindowsOpenProjectSpecs = async ({ projectPath, appId, appName }: ProjectOpenIdentity): Promise<LaunchSpec[]> => {
  if (appId === 'finder') {
    return [{ program: 'explorer.exe', args: [projectPath] }];
  }
  if (appId === 'terminal') {
    const specs: LaunchSpec[] = [];
    const terminal = await findWindowsExecutable('terminal');
    if (terminal) {
      specs.push({ program: terminal, args: ['-d', projectPath] });
    }
    const shell = await runWhere('pwsh.exe') ?? await runWhere('powershell.exe');
    if (shell) {
      specs.push({ program: shell, args: ['-NoExit', '-Command', `Set-Location -LiteralPath ${JSON.stringify(projectPath)}`], shellStart: true });
    }
    const commandPrompt = process.env.ComSpec || await runWhere('cmd.exe');
    if (commandPrompt) {
      specs.push({ program: commandPrompt, args: ['/k', 'cd', '/d', projectPath], shellStart: true });
    }
    return specs;
  }
  return buildWindowsEditorSpecs(projectPath, { appId, appName });
};

const buildWindowsOpenFileSpecs = async ({ filePath, appId, appName }: FileOpenIdentity): Promise<LaunchSpec[]> => {
  if (appId === 'finder') {
    return [{ program: 'explorer.exe', args: ['/select,', filePath] }];
  }
  if (appId === 'terminal') {
    return buildWindowsOpenProjectSpecs({ projectPath: path.dirname(filePath), appId, appName });
  }
  return buildWindowsEditorSpecs(filePath, { appId, appName });
};

const buildOpenProjectSpecs = ({ projectPath, appId, appName }: ProjectOpenIdentity): LaunchSpec[] => {
  if (appId === 'finder') {
    return [{ program: 'open', args: [projectPath] }];
  }

  if (appId === 'terminal' || appId === 'iterm2' || appId === 'ghostty') {
    return [{ program: 'open', args: ['-a', appName, projectPath] }];
  }

  const specs: LaunchSpec[] = [];

  const cli = CLI_BY_APP_ID[appId];
  if (cli) {
    specs.push({ program: cli, args: ['-n', projectPath] });
  }

  if (JETBRAINS_APP_IDS.has(appId)) {
    specs.push({ program: 'open', args: ['-na', appName, '--args', projectPath] });
  }

  specs.push({ program: 'open', args: ['-a', appName, projectPath] });
  return specs;
};

const buildOpenFileSpecs = ({ filePath, appId, appName }: FileOpenIdentity): LaunchSpec[] => {
  if (appId === 'finder') {
    return [{ program: 'open', args: ['-R', filePath] }];
  }

  const parentDir = path.dirname(filePath);
  if (appId === 'terminal' || appId === 'iterm2' || appId === 'ghostty') {
    return [{ program: 'open', args: ['-a', appName, parentDir] }];
  }

  const specs: LaunchSpec[] = [];

  const cli = CLI_BY_APP_ID[appId];
  if (cli) {
    specs.push({ program: cli, args: [filePath] });
  }

  specs.push({ program: 'open', args: ['-a', appName, filePath] });
  return specs;
};

const quoteWindowsCommandArg = (value: unknown): string => `"${String(value).replace(/"/g, '""')}"`;

const launchDetached = async (program: string, args: string[], windowsVerbatimArguments = false): Promise<void> => {
  const child = spawn(program, args, { detached: true, stdio: 'ignore', windowsHide: false, windowsVerbatimArguments });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => { child.off('error', reject); resolve(); });
  });
  child.unref();
};

const launchWindowsSpec = async (spec: LaunchSpec): Promise<void> => {
  const program = path.isAbsolute(spec.program)
    ? await exists(spec.program) ? spec.program : null
    : await runWhere(spec.program);
  if (!program) throw new Error('program not found');

  if (spec.shellStart || /\.(cmd|bat)$/i.test(program)) {
    const prefix = spec.shellStart ? ['start', '""'] : ['call'];
    const commandLine = [...prefix, quoteWindowsCommandArg(program), ...spec.args.map(quoteWindowsCommandArg)].join(' ');
    await launchDetached(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', commandLine], true);
    return;
  }
  await launchDetached(program, spec.args);
};

const runSpecToExit = (spec: LaunchSpec): Promise<void> => new Promise((resolve, reject) => {
  const child = spawn(spec.program, spec.args, { stdio: 'ignore', windowsHide: true });
  child.once('error', reject);
  child.once('close', (code, signal) => {
    if (code === 0) resolve();
    else reject(new Error(signal ? `terminated by ${signal}` : `exited ${code}`));
  });
});

const runSpecChain = async (specs: LaunchSpec[], appName: string): Promise<void> => {
  if (specs.length === 0) throw new Error(`Failed to open in ${appName}: no launch candidates`);

  const failures: string[] = [];
  for (const spec of specs) {
    try {
      if (process.platform === 'win32') await launchWindowsSpec(spec);
      else await runSpecToExit(spec);
      return;
    } catch (error) {
      failures.push(`${spec.program}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`Failed to open in ${appName}: ${failures.join('; ')}`);
};

const findAppBundlePath = async (appName: string): Promise<string | null> => {
  if (process.platform !== 'darwin') return null;
  const bundleName = appName.endsWith('.app') ? appName : `${appName}.app`;
  const candidates = [
    `/Applications/${bundleName}`,
    `/System/Applications/${bundleName}`,
    `/System/Applications/Utilities/${bundleName}`,
    path.join(os.homedir(), 'Applications', bundleName),
  ];
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  try {
    const { stdout } = await execFileAsync('mdfind', ['-name', bundleName], { encoding: 'utf8' });
    const first = (stdout || '').split('\n').map((line) => line.trim()).find(Boolean);
    return first || null;
  } catch {
    return null;
  }
};

const macAppProbes = new Map<string, Promise<string | null>>();
const resolveAppBundlePath = (appName: string): Promise<string | null> => {
  const pending = macAppProbes.get(appName);
  if (pending) return pending;
  const result = findAppBundlePath(appName).finally(() => macAppProbes.delete(appName));
  macAppProbes.set(appName, result);
  return result;
};

const isAppBundleInstalled = async (appName: string): Promise<boolean> => Boolean(await resolveAppBundlePath(appName));

const iconToDataUrl = async (iconPath: string | null): Promise<string | null> => {
  if (!iconPath || !await exists(iconPath)) return null;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'varin-app-icon-')).catch(() => null);
  if (!directory) return null;
  const tempPath = path.join(directory, 'icon.png');
  try {
    await execFileAsync('sips', ['-s', 'format', 'png', '-Z', '32', iconPath, '--out', tempPath]);
    return `data:image/png;base64,${(await readFile(tempPath)).toString('base64')}`;
  } catch {
    return null;
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
    await rmdir(directory).catch(() => {});
  }
};

const resolveAppIconPath = async (appPath: string): Promise<string | null> => {
  if (!appPath || !(await exists(appPath))) return null;
  const resourcesPath = path.join(appPath, 'Contents', 'Resources');
  if (!(await exists(resourcesPath))) return null;
  let entries;
  try {
    entries = await readdir(resourcesPath);
  } catch {
    return null;
  }
  const icon = entries.find((entry) => entry.toLowerCase().endsWith('.icns'));
  return icon ? path.join(resourcesPath, icon) : null;
};

const buildInstalledApps = async (apps: unknown): Promise<InstalledAppInfo[]> => {
  const seen = new Set<string>();
  const names = (Array.isArray(apps) ? apps : [])
    .map((raw) => String(raw || '').trim())
    .filter((raw) => raw && !seen.has(raw) && seen.add(raw));
  const results: InstalledAppInfo[] = [];
  for (const name of names) {
    const appPath = await resolveAppBundlePath(name);
    if (!appPath) continue;
    const iconDataUrl = await iconToDataUrl(await resolveAppIconPath(appPath));
    results.push({ name, iconDataUrl });
  }
  return results;
};

const LINUX_DESKTOP_ENTRIES_CACHE_TTL_MS = 30_000;
let linuxDesktopEntriesCache: { entries: LinuxDesktopEntry[] | null; expiresAt: number } = { expiresAt: 0, entries: null };
let linuxDesktopEntriesPending: Promise<LinuxDesktopEntry[]> | undefined;

const getLinuxDesktopEntries = async (): Promise<LinuxDesktopEntry[]> => {
  const now = Date.now();
  if (linuxDesktopEntriesCache.entries && linuxDesktopEntriesCache.expiresAt > now) {
    return linuxDesktopEntriesCache.entries;
  }
  return linuxDesktopEntriesPending ??= readLinuxDesktopEntries()
    .then(entries => {
      linuxDesktopEntriesCache = { entries, expiresAt: Date.now() + LINUX_DESKTOP_ENTRIES_CACHE_TTL_MS };
      return entries;
    })
    .finally(() => { linuxDesktopEntriesPending = undefined; });
};

export const buildPlatformInstalledApps = async (apps: unknown): Promise<InstalledAppInfo[]> => {
  if (process.platform === 'linux') {
    return buildLinuxInstalledApps(apps);
  }
  if (process.platform === 'win32') {
    return buildWindowsInstalledApps(apps);
  }
  return buildInstalledApps(apps);
};

const isDefaultLinuxOpenSpec = (
  spec: LinuxOpenSpec,
): spec is Extract<LinuxOpenSpec, { kind: 'default' }> => 'kind' in spec;

const runLinuxSpecChain = async (specs: LinuxOpenSpec[], appName: string): Promise<void> => {
  if (!Array.isArray(specs) || specs.length === 0) {
    throw new Error(`Failed to open in ${appName}: no launch candidates`);
  }

  const failures: string[] = [];
  for (const spec of specs) {
    if (isDefaultLinuxOpenSpec(spec)) {
      if (spec.targetKind === 'file') {
        shell.showItemInFolder(spec.targetPath);
        return;
      }
      const errorMessage = await shell.openPath(spec.targetPath);
      if (!errorMessage) return;
      failures.push(`default opener: ${errorMessage}`);
      continue;
    }

    try {
      await launchDetached(spec.program, spec.args);
      return;
    } catch (error) {
      failures.push(`${spec.program}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`Failed to open in ${appName}: ${failures.join('; ')}`);
};

export const openDesktopApp = async ({ targetPath, targetKind, appId, appName }: AppOpenIdentity & {
  targetPath: string;
  targetKind: 'project' | 'file';
}): Promise<void> => {
  const project = targetKind === 'project';
  if (process.platform === 'win32') {
    if (project && appId === 'finder') {
      const error = await shell.openPath(targetPath);
      if (error) throw new Error(error);
      return;
    }
    const specs = project
      ? await buildWindowsOpenProjectSpecs({ projectPath: targetPath, appId, appName })
      : await buildWindowsOpenFileSpecs({ filePath: targetPath, appId, appName });
    return runSpecChain(specs, appName);
  }
  if (process.platform === 'linux') {
    const entries = await getLinuxDesktopEntries();
    return runLinuxSpecChain(buildLinuxOpenSpecs({ targetPath, targetKind, appId, appName, entries }), appName);
  }
  if (process.platform !== 'darwin') throw new Error(unsupportedAppSpecificOpenError(project ? 'projects' : 'files'));
  const specs = project
    ? buildOpenProjectSpecs({ projectPath: targetPath, appId, appName })
    : buildOpenFileSpecs({ filePath: targetPath, appId, appName });
  return runSpecChain(specs, appName);
};

export const filterDesktopInstalledApps = async (apps: unknown): Promise<string[]> => {
  if (process.platform === 'win32') {
    const names = new Set((Array.isArray(apps) ? apps : []).map(name => String(name || '').trim()).filter(Boolean));
    const installed: string[] = [];
    for (const appName of names) {
      if (await findWindowsAppExecutable({ appId: getWindowsAppIdForName(appName), appName })) installed.push(appName);
    }
    return installed;
  }
  if (process.platform === 'linux') return filterLinuxInstalledApps(apps);
  if (process.platform !== 'darwin') throw new Error('desktop_filter_installed_apps is only supported on macOS, Windows, and Linux');
  if (!Array.isArray(apps)) return [];
  const results = await Promise.all(apps.map(async name => await isAppBundleInstalled(String(name)) ? String(name) : null));
  return results.filter(result => result !== null);
};

export const fetchDesktopAppIcons = async (apps: unknown): Promise<Array<{ app: string; dataUrl: string }>> => {
  if (process.platform === 'win32') return fetchWindowsAppIcons(apps);
  const names = Array.isArray(apps) ? apps : [];
  if (process.platform === 'linux') {
    const icons = await fetchLinuxAppIcons(names);
    return icons.flatMap(icon => icon.dataUrl ? [{ app: icon.app, dataUrl: icon.dataUrl }] : []);
  }
  if (process.platform !== 'darwin') throw new Error('desktop_fetch_app_icons is only supported on macOS, Windows, and Linux');
  const icons: Array<{ app: string; dataUrl: string }> = [];
  for (const name of names) {
    const appName = String(name);
    const bundlePath = await resolveAppBundlePath(appName);
    if (!bundlePath) continue;
    const dataUrl = await iconToDataUrl(await resolveAppIconPath(bundlePath));
    if (dataUrl) icons.push({ app: appName, dataUrl });
  }
  return icons;
};
