#!/usr/bin/env node
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const webRoot = path.resolve(process.argv[2] ?? 'packages/web');
const executable = process.platform === 'win32' ? 'varin-kernel.exe' : 'varin-kernel';
const { version } = JSON.parse(await fs.readFile(path.join(webRoot, 'package.json'), 'utf8'));
const { createKernelClient } = await import(pathToFileURL(path.join(webRoot, 'server/lib/kernel/kernel-client.js')).href);
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'varin-release-'));
const client = createKernelClient({
  hostId: 'release-readiness', storageRoot: root, cwd: root,
  kernelPath: path.join(webRoot, 'kernel', executable), buildVersion: version,
  allowCargoDevRunner: false, requireKernelManifest: true,
});
try {
  const handshake = await client.start();
  if (handshake.kernelBuildIdentity !== version) throw new Error('Packaged Kernel version differs from the Host');
  if (!await client.probeControl(AbortSignal.timeout(5000))) throw new Error('Packaged Kernel control is unavailable');
  console.log('Packaged Kernel is ready.');
} finally {
  try { await client.close(); } finally { await fs.rm(root, { recursive: true, force: true }); }
}
