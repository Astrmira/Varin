import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { it } from 'vitest';

const kernelPath = process.env.VARIN_TEST_KERNEL_PATH;

it.skipIf(!kernelPath)('releases the kernel when principal initialization fails and can start again in the same process', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'varin-host-startup-'));
  const principals = path.join(dataDir, 'ui-principals.json');
  try {
    await writeFile(principals, '{"version":99}');
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { rm } from 'node:fs/promises';
      const { startWebUiServer } = await import(${JSON.stringify(new URL('../index.ts', import.meta.url).href)});
      const options = { port: 0, apiOnly: true, attachSignals: false };
      await assert.rejects(startWebUiServer(options), /principal.*malformed/i);
      await rm(${JSON.stringify(principals)});
      const host = await startWebUiServer(options);
      try {
        assert.equal(host.isReady(), true);
      } finally {
        await host.stop({ exitProcess: false });
      }
    `], { timeout: 30_000, env: { ...process.env, VARIN_DATA_DIR: dataDir, VARIN_KERNEL_PATH: kernelPath } });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}, 45_000);
