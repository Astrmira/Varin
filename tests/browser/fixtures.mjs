import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test as playwright, expect } from '@playwright/test';
import { stopChildTree } from '../../scripts/dev-startup.mjs';
import { startProvider } from './provider.mjs';

const repository = path.resolve(import.meta.dirname, '../..');
const build = path.join(repository, 'artifacts/build');
const target = `${process.platform}-${process.arch}`;

function hostPort(child) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const onMessage = message => {
      if (message?.type !== 'varin:ready') return;
      cleanup();
      resolve(message.port);
    };
    const onExit = (code, signal) => onError(new Error(`Host exited before readiness (${code ?? signal})`));
    const onError = error => { cleanup(); reject(error); };
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
  });
}

async function stopHost(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 15_000);
  try {
    const stopped = once(child, 'exit', { signal: timeout.signal });
    if (child.connected) child.disconnect();
    const [code, signal] = await stopped;
    if (code !== 0) throw new Error(`Host did not shut down cleanly (${code ?? signal})`);
  } catch (error) {
    if (child.exitCode === 0) return;
    if (child.exitCode === null && child.signalCode === null) await stopChildTree(child);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export { expect };
export const test = playwright.extend({
  uiPassword: [null, { option: true }],
  product: async ({ uiPassword }, use, info) => {
    const root = await mkdtemp(path.join(tmpdir(), 'varin-browser-'));
    const data = path.join(root, 'data');
    const workspace = path.join(root, 'workspace');
    let provider;
    let child;
    const log = [];
    try {
      await Promise.all([mkdir(data), mkdir(workspace)]);
      provider = await startProvider();
      const models = [
        { id: 'fixture-chat', name: 'Fixture Chat', enabled: true, operations: ['chat'] },
        { id: 'fixture-alternate', name: 'Fixture Alternate', enabled: true, operations: ['chat'], reasoning: true,
          thinking: { mode: 'levels', levels: ['low', 'high'], allowOff: true } },
      ];
      const config = {
        'models.json': { channels: [{
          id: 'fixture', name: 'Local fixture', enabled: true, type: 'openai-compatible',
          baseUrl: `${provider.url}/v1`, authentication: { kind: 'none' }, parameters: {}, models,
        }] },
        'agent-settings.json': { defaultProvider: 'fixture', defaultModel: models[0].id },
        'settings.json': {
          autoUpdateChecksEnabled: false,
          projects: [{ id: 'browser-workspace', label: 'Browser workspace', path: workspace }],
        },
      };
      await Promise.all(Object.entries(config).map(([name, value]) => writeFile(path.join(data, name), JSON.stringify(value))));
      const inheritedEnv = Object.fromEntries(Object.entries(process.env)
        .filter(([name]) => !/^(VARIN_|(?:GH|GITHUB)(?:_ENTERPRISE)?_TOKEN$)/i.test(name)));
      child = fork(path.join(import.meta.dirname, 'host-child.mjs'), [
        path.join(repository, 'packages/web/server/index.js'),
      ], {
        cwd: workspace,
        env: {
          ...inheritedEnv,
          GH_CONFIG_DIR: path.join(root, 'github'),
          VARIN_DATA_DIR: data,
          VARIN_WORKSPACE_ROOT: workspace,
          VARIN_WORKSPACE_LOCKDOWN: 'true',
          ...(uiPassword && { VARIN_UI_PASSWORD: uiPassword }),
          VARIN_DIST_DIR: path.join(build, 'frontend'),
          VARIN_KERNEL_PATH: path.join(build, `kernel-${target}`, process.platform === 'win32' ? 'varin-kernel.exe' : 'varin-kernel'),
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
      for (const output of [child.stdout, child.stderr]) output.on('data', chunk => log.push(chunk.toString()));
      const port = await hostPort(child).catch(error => {
        throw new Error(`${error.message}\n${log.join('')}`, { cause: error });
      });
      await use({ url: `http://127.0.0.1:${port}`, workspace, provider });
    } finally {
      try {
        await stopHost(child);
      } catch (error) {
        await info.attach('host-shutdown.log', { body: log.join(''), contentType: 'text/plain' });
        throw error;
      } finally {
        if (provider) await provider.close();
        if (info.status !== info.expectedStatus) {
          await info.attach('host.log', { body: log.join(''), contentType: 'text/plain' });
        }
        await rm(root, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  },
});
