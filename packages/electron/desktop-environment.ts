import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { clearAppImageArgv0FromProcessEnv } from '../web/application-host/lib/platform/inherited-env.js';
import { mergePathValues, pathLooksUserConfigured } from '../web/application-host/lib/platform/path-utils.js';

const execFileAsync = promisify(execFile);
const SHELL_ENV_TIMEOUT_MS = 5_000;

const probeShellEnv = async (shell: string, mode: string): Promise<Record<string, string> | null> => {
  const output = await new Promise<string | null>((resolve) => {
    const child = execFile(shell, [mode, '-c', 'env -0'], {
      encoding: 'utf8',
      timeout: SHELL_ENV_TIMEOUT_MS,
      windowsHide: true,
    }, (error, stdout) => resolve(error ? null : stdout));
    child.stdin?.end();
  });
  if (output === null) return null;
  const env: Record<string, string> = Object.create(null);
  for (const line of output.split('\0')) {
    const separator = line.indexOf('=');
    if (separator > 0) env[line.slice(0, separator)] = line.slice(separator + 1);
  }
  return Object.keys(env).length ? env : null;
};

const queryWindowsPath = async (key: string): Promise<string> => {
  try {
    const { stdout } = await execFileAsync('reg.exe', ['query', key, '/v', 'Path'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    for (const line of stdout.split(/\r?\n/)) {
      const match = /^\s*Path\s+REG_\S+\s+(.+)$/i.exec(line);
      if (match?.[1]) return match[1].trim();
    }
  } catch { /* Registry keys can be absent. */ }
  return '';
};

const loadWindowsEnv = async (home: string): Promise<Record<string, string>> => {
  const [machinePath, userPath] = await Promise.all([
    queryWindowsPath('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
    queryWindowsPath('HKCU\\Environment'),
  ]);
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const entries = [
    machinePath, userPath, process.env.PATH || '',
    path.join(home, '.bun', 'bin'),
    path.join(home, '.local', 'bin'),
    path.join(localAppData, 'Programs', 'Microsoft VS Code', 'bin'),
    path.join(localAppData, 'Programs', 'Cursor', 'resources', 'app', 'bin'),
    path.join(appData, 'npm'),
  ];
  return { PATH: entries.map(value => value.replace(/%([^%]+)%/g, (_match, key: string) => process.env[key] || '')).filter(Boolean).join(path.delimiter) };
};

const loadShellEnv = async (home: string): Promise<Record<string, string> | null> => {
  if (process.platform === 'win32') return loadWindowsEnv(home);
  const shell = process.env.SHELL || '/bin/sh';
  if (/^nu(?:\.exe)?$/i.test(path.basename(shell))) return null;
  return await probeShellEnv(shell, '-il') ?? await probeShellEnv(shell, '-l');
};

let inherited: Promise<void> | undefined;

/** The embedded Host and its process owners inherit the same merged environment. */
export function inheritUserShellEnv(): Promise<void> {
  return inherited ??= (async () => {
    clearAppImageArgv0FromProcessEnv();
    const home = os.homedir();
    const shellEnv = await loadShellEnv(home);
    if (!shellEnv) return;

    const currentPath = process.env.PATH || '';
    const userConfigured = pathLooksUserConfigured(currentPath, home, path.delimiter);
    for (const [key, value] of Object.entries(shellEnv)) {
      if (key !== 'PATH' && key !== 'ARGV0' && process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
    if ((process.platform === 'win32' || !userConfigured) && shellEnv.PATH) {
      process.env.PATH = mergePathValues(shellEnv.PATH, currentPath, path.delimiter);
    }
  })();
}
