import { readFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ExternalAgentProfile, ExternalProgramOrigin } from '@varin/application-client';

export const userProgramPrefix = (env: NodeJS.ProcessEnv) => path.join(env.USERPROFILE || env.HOME || homedir(), '.local');
export const npmBin = (prefix: string) => process.platform === 'win32' ? prefix : path.join(prefix, 'bin');
const normalized = (value: string) => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
export const onPath = (directory: string, env: NodeJS.ProcessEnv) => (env.PATH ?? env.Path ?? '').split(path.delimiter)
  .some(entry => entry && normalized(entry.replace(/^"|"$/g, '')) === normalized(directory));

function within(directory: string, executable: string) {
  const relative = path.relative(normalized(directory), normalized(executable));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export const npmPackage = (profile: ExternalAgentProfile | undefined) =>
  profile?.id === 'claude' ? '@anthropic-ai/claude-code' : profile?.installation?.packageName;

/** Start at the executable actually selected, including its symlink or npm shim. A nearby
 * package alone is insufficient evidence to modify it. App-owned launchers take precedence. */
export async function programOrigin(executable: string, env: NodeJS.ProcessEnv, profile?: ExternalAgentProfile): Promise<ExternalProgramOrigin> {
  const resolved = await realpath(executable).catch(() => executable);
  const slash = (value: string) => value.replaceAll('\\', '/');
  const actual = slash(resolved);
  const local = env.LOCALAPPDATA ?? env.LocalAppData;
  if (profile?.id === 'codex' && ((local && within(path.join(local, 'OpenAI', 'Codex', 'bin'), resolved))
    || /\/WindowsApps\/OpenAI\.Codex[^/]*\/app\//i.test(actual))) return { kind: 'bundled', application: 'codex-desktop' };
  if (profile?.id === 'claude' && /\/node_modules\/(?:@agentclientprotocol\/claude-agent-acp|@anthropic-ai\/claude-agent-sdk-[a-z0-9-]+)(?:\/|$)/i.test(actual))
    return { kind: 'bundled', application: 'claude-acp' };

  if (/\/(?:\.pnpm|\.bun\/install\/global|pnpm\/global|node_modules\/\.store)\//i.test(actual)) return { kind: 'existing' };

  const brew = /^(.*)\/(Cellar|Caskroom)\/([a-z0-9][a-z0-9+_.@-]*)\//i.exec(actual);
  if (brew) return { kind: 'brew', token: brew[3]!, cask: brew[2] === 'Caskroom', prefix: brew[1]! };

  const packageName = npmPackage(profile);
  if (packageName && profile) {
    const marker = `/node_modules/${packageName}/`;
    const position = actual.lastIndexOf(marker);
    const shim = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(executable)
      ? await readFile(executable, 'utf8').catch(() => '') : '';
    const binDirectory = path.dirname(executable);
    const moduleParent = position !== -1 ? actual.slice(0, position)
      : slash(shim).includes(`%dp0%/node_modules/${packageName}/`) || slash(shim).includes(`%~dp0/node_modules/${packageName}/`) ||
          slash(shim).includes(`%~dp0node_modules/${packageName}/`) ? binDirectory : undefined;
    if (moduleParent) {
      const prefix = process.platform === 'win32' ? moduleParent : path.dirname(moduleParent);
      const manifest = await readFile(path.join(moduleParent, 'node_modules', packageName, 'package.json'), 'utf8')
        .then(raw => JSON.parse(raw) as { name?: string; bin?: string | Record<string, string> }).catch(() => null);
      const bin = typeof manifest?.bin === 'string' ? manifest.bin : manifest?.bin?.[profile.launch.command];
      if (manifest?.name === packageName && bin && (process.platform === 'win32' || path.basename(moduleParent) === 'lib') &&
        (position === -1 || normalized(path.join(moduleParent, 'node_modules', packageName, bin)) === normalized(resolved)))
        return { kind: 'npm', prefix, packageName, onPath: onPath(npmBin(prefix), env) };
    }
  }

  const home = env.USERPROFILE || env.HOME || homedir();
  if (profile?.id === 'claude' && (within(path.join(home, '.local', 'share', 'claude', 'versions'), resolved)
    || (local && within(path.join(local, 'Claude', 'versions'), resolved)) ||
    process.platform === 'win32' && normalized(path.join(home, '.local', 'bin', 'claude.exe')) === normalized(executable))) return { kind: 'claude-native' };
  return { kind: 'existing' };
}

export function releaseVersion(output: string | undefined) {
  return output?.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\b/)?.[0];
}

export function compareReleases(left: string, right: string): number {
  const parts = (value: string) => /^v?(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?/.exec(value);
  const a = parts(left), b = parts(right);
  if (!a || !b) return left.localeCompare(right, 'en', { numeric: true });
  for (const index of [1, 2, 3]) if (a[index] !== b[index]) return Number(a[index]) - Number(b[index]);
  if (!a[4] || !b[4]) return Number(!a[4]) - Number(!b[4]);
  const first = a[4].split('.'), second = b[4].split('.');
  for (let index = 0; index < Math.min(first.length, second.length); index++) {
    const x = first[index]!, y = second[index]!;
    if (x === y) continue;
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y);
    return xn && yn ? Number(x) - Number(y) : xn !== yn ? Number(yn) - Number(xn) : x < y ? -1 : 1;
  }
  return first.length - second.length;
}

export function replacementIdentity(origin: ExternalProgramOrigin, executable: string) {
  const key = origin.kind === 'npm' ? ['npm', normalized(origin.prefix), origin.packageName]
    : origin.kind === 'brew' ? ['brew', normalized(origin.prefix), origin.token] : [normalized(executable)];
  return createHash('sha256').update(JSON.stringify(key)).digest('hex');
}
