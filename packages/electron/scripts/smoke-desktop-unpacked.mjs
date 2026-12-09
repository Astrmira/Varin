#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseRoleArgument } from './desktop-distribution.mjs';

async function rendererReady(target) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Packaged renderer did not answer')), 5_000);
      const finish = ready => { clearTimeout(timer); resolve(ready); };
      socket.addEventListener('error', () => finish(false), { once: true });
      socket.addEventListener('open', () => socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate',
        params: { expression: 'window.__varinAppReady === true', returnByValue: true },
      })), { once: true });
      socket.addEventListener('message', event => {
        const message = JSON.parse(String(event.data));
        if (message.id === 1) finish(message.result?.result?.value === true);
      });
    });
  } finally { socket.close(); }
}

async function waitForStartup(child, profile) {
  const portFile = path.join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('The desktop package exited during startup');
    const port = Number((await fs.readFile(portFile, 'utf8').catch(() => '')).split('\n')[0]);
    if (port > 0 && port <= 65535) {
      const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) })
        .then(response => response.json()).catch(() => []);
      const renderer = targets.find(target => target.type === 'page' && /^varin-ui:\/\/app\/index\.html(?:[?#]|$)/.test(target.url)
        && target.webSocketDebuggerUrl);
      if (renderer && await rendererReady(renderer)) return;
    }
    await delay(300);
  }
  throw new Error('The packaged Varin window did not become ready');
}

export async function smokeDesktopApp(executable, appArguments = [], role = 'full') {
  if (!executable) throw new Error('A packaged Varin executable is required');
  const app = path.resolve(executable);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'varin-desktop-smoke-'));
  const profile = path.join(root, role === 'light' ? 'Varin Light' : 'full');
  const workspace = path.join(root, 'workspace');
  await Promise.all([fs.mkdir(profile), fs.mkdir(workspace)]);
  if (role === 'full') await fs.writeFile(path.join(profile, 'settings.json'), JSON.stringify({
    desktopDefaultHostId: 'local', desktopInitialHostChoiceCompleted: true,
  }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(VARIN_|ELECTRON_RUN_AS_NODE$|NODE_PATH$)/i.test(name)));
  const child = spawn(app, [
    ...(role === 'light' ? ['--varin-smoke-profile'] : [`--user-data-dir=${profile}`]),
    '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--remote-allow-origins=*', ...appArguments,
  ], { cwd: path.dirname(app), env: { ...env, VARIN_SMOKE_APP_DATA: root,
    ...(role === 'light' && { XDG_CONFIG_HOME: root, XDG_CACHE_HOME: path.join(root, 'cache'), XDG_DATA_HOME: path.join(root, 'data') }),
    VARIN_DATA_DIR: role === 'light' ? path.join(root, 'absent-host') : profile, VARIN_WORKSPACE_ROOT: workspace },
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let output = '';
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => { output = (output + chunk).slice(-8000); });
  const exited = once(child, 'exit').catch(() => {});
  try {
    await once(child, 'spawn');
    await waitForStartup(child, profile);
    console.log(`Varin ${role} opened its packaged window.`);
  } catch (error) {
    const log = await fs.readFile(path.join(profile, 'logs/main.log'), 'utf8').catch(() => '');
    throw new Error(`${error.message}\n${output}\n${log.slice(-8000)}`, { cause: error });
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      if (process.platform === 'win32') spawnSync('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      else child.kill('SIGTERM');
      await Promise.race([exited, delay(5_000, undefined, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const role = parseRoleArgument(args);
  await smokeDesktopApp(args.shift(), args, role);
}
