import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { builtWebSmokeFiles } from './test-node-files.mjs';

const cwd = fileURLToPath(new URL('../', import.meta.url));
const run = spawnSync(process.execPath, ['--test', ...builtWebSmokeFiles(cwd)], {
  cwd, stdio: 'inherit', windowsHide: true,
});
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
