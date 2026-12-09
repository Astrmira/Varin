import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createKernelClient } from './kernel-client.js';

export const repository = fileURLToPath(new URL('../../../../../', import.meta.url));
const executable = process.platform === 'win32' ? 'varin-kernel.exe' : 'varin-kernel';
const debug = path.join(repository, 'kernel/target/debug', executable);
export const kernelPath = process.env.VARIN_TEST_KERNEL_PATH ?? (existsSync(debug) ? debug :
  path.join(repository, 'artifacts/build', `kernel-${process.platform}-${process.arch}`, executable));
const buildVersion = JSON.parse(await readFile(path.join(repository, 'package.json'), 'utf8')).version as string;

export function kernel(storageRoot: string) {
  let child: ChildProcess | undefined;
  const client = createKernelClient({ hostId: 'invariant-test', storageRoot, buildVersion, kernelPath, allowCargoDevRunner: false,
    spawnProcess: ((command, args, options) => {
      child = spawn(command, args ?? [], options ?? {});
      return child;
    }) as typeof spawn,
  });
  return { client, child: () => { assert(child, 'Kernel has not started'); return child; } };
}

export async function until<T>(read: () => Promise<T>, expected: (value: T) => boolean) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (expected(value)) return value;
    if (Date.now() >= deadline) throw new Error(`Expected a settled operation, got ${JSON.stringify(value)}`);
    await delay(50);
  }
}
