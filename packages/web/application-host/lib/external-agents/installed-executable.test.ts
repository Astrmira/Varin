import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createPlatformEnvironmentRuntime } from '../platform/environment-runtime.js';
import { findClaudeAcpExecutable, findDesktopCodexExecutable, findInstalledExternalExecutable } from './installed-executable.js';
import { getExternalAgentProfile } from './profiles.js';
import { createExternalPrograms } from './programs.js';

it('finds the newer desktop CLI when old and unrelated tool directories remain after updates', async () => {
  const localAppData = await mkdtemp(path.join(tmpdir(), 'varin-desktop-codex-'));
  try {
    const root = path.join(localAppData, 'OpenAI', 'Codex', 'bin');
    const addFile = async (directory: string, filename: string, modifiedAt: number) => {
      const folder = path.join(root, directory);
      await mkdir(folder, { recursive: true });
      const file = path.join(folder, filename);
      await writeFile(file, '');
      await utimes(file, modifiedAt, modifiedAt);
      return file;
    };
    await addFile('old', 'codex.exe', 1_700_000_000);
    const current = await addFile('current', 'codex.exe', 1_710_000_000);
    await addFile('tools', 'rg.exe', 1_720_000_000);
    expect(await findDesktopCodexExecutable(localAppData)).toBe(current);
  } finally {
    await rm(localAppData, { recursive: true, force: true });
  }
});

it('resolves the Claude Code executable from the installed ACP bridge and its SDK dependencies', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'varin-installed-claude-'));
  const modules = path.join(root, 'node_modules');
  const bridgeRoot = path.join(modules, '@agentclientprotocol', 'claude-agent-acp');
  const sdkRoot = path.join(bridgeRoot, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
  const binaryRoot = path.join(modules, '@anthropic-ai', 'claude-agent-sdk-win32-x64');
  try {
    await Promise.all([mkdir(sdkRoot, { recursive: true }), mkdir(binaryRoot, { recursive: true })]);
    await Promise.all([
      writeFile(path.join(bridgeRoot, 'package.json'), JSON.stringify({ name: '@agentclientprotocol/claude-agent-acp' })),
      writeFile(path.join(sdkRoot, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', main: 'index.js' })),
      writeFile(path.join(sdkRoot, 'index.js'), ''),
      writeFile(path.join(binaryRoot, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk-win32-x64' })),
    ]);
    expect(await findClaudeAcpExecutable([bridgeRoot], 'win32', 'x64')).toBeUndefined();
    const binary = path.join(binaryRoot, 'claude.exe');
    await writeFile(binary, '');
    expect(await findClaudeAcpExecutable([bridgeRoot], 'win32', 'x64')).toBe(await realpath(binary));
    expect(await findClaudeAcpExecutable([bridgeRoot], 'win32', 'arm64')).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('finds existing agent launchers and declared CLI entries even when the Host PATH omits the package manager', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'varin-installed-agents-'));
  const windows = process.platform === 'win32';
  const prefix = path.join(root, 'npm-prefix');
  const bins = windows ? prefix : path.join(prefix, 'bin');
  const modules = windows ? path.join(prefix, 'node_modules') : path.join(prefix, 'lib', 'node_modules');
  const packageRoot = path.join(modules, 'opencode-ai');
  const environment = { npm_config_prefix: prefix, PATH: '' };
  const search = createPlatformEnvironmentRuntime({ processLike: { platform: process.platform, env: environment } });
  try {
    await Promise.all([mkdir(bins, { recursive: true }), mkdir(packageRoot, { recursive: true })]);
    const pi = path.join(bins, windows ? 'pi.cmd' : 'pi');
    const opencode = path.join(packageRoot, 'cli.mjs');
    await Promise.all([
      writeFile(pi, '', { mode: 0o755 }),
      writeFile(opencode, ''),
      writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'opencode-ai', bin: { opencode: './cli.mjs' } })),
    ]);
    const installedPi = await findInstalledExternalExecutable({ harness: 'pi', command: 'pi' }, getExternalAgentProfile('pi'), environment, search, root);
    expect(installedPi).toBeDefined();
    expect(await realpath(installedPi!.executable)).toBe(await realpath(pi));
    const programs = createExternalPrograms({ directory: root, environment: { ...search, getLaunchEnvironment: () => environment },
      spawn: async () => { throw new Error('Executable discovery must not start a process'); } });
    const config = { id: 'opencode', name: 'OpenCode', harness: 'acp' as const, command: 'opencode', enabled: true, args: ['acp'] };
    expect(await programs.executable(config)).toMatchObject({ executable: opencode, command: process.execPath, args: [opencode, 'acp'] });
    await expect(programs.executable({ ...config, command: path.join(root, 'missing-opencode') })).rejects.toMatchObject({ code: 'program_missing' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
