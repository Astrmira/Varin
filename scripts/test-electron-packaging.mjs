import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { electronPackagingFiles } from './test-node-files.mjs';

const repository = fileURLToPath(new URL('../', import.meta.url));
const cwd = path.join(repository, 'packages/electron');
const files = electronPackagingFiles(repository).map(file => path.relative(cwd, path.join(repository, file)));
const run = spawnSync(process.execPath, ['--test', ...files], {
  cwd, stdio: 'inherit', windowsHide: true,
});
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
