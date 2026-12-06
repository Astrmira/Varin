import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import path from 'node:path';

const cwd = path.resolve(import.meta.dirname, '..');
// These suites have their own entry points and prerequisites.
const separate = new Set([
  'scripts/dependency-security.test.mjs',
  'scripts/glob-security.test.mjs',
  'scripts/docker-release-registry.test.mjs',
]);
const files = globSync([
  'scripts/*.test.{js,mjs}',
  'packages/electron/scripts/*.test.mjs',
  'packages/mobile/scripts/*.test.mjs',
  'packages/computer-driver/{macos,windows}/test_build_helper.mjs',
], { cwd }).map(file => file.replaceAll('\\', '/')).filter(file => !separate.has(file)).sort();
if (!files.length) throw new Error('No tooling tests found');
const result = spawnSync(process.execPath, ['--test', ...files], { cwd, stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
