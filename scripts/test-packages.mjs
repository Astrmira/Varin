import { spawnSync } from 'node:child_process';
import { readFileSync, globSync } from 'node:fs';
import path from 'node:path';
import { repository, resolveBunExecutable } from './build-products.mjs';

const [suite = 'all', ...args] = process.argv.slice(2);
if (args.length || !['all', 'ui', 'host', 'libraries'].includes(suite)) {
  throw new Error('Usage: node scripts/test-packages.mjs [all|ui|host|libraries]');
}

const packages = globSync('packages/*/package.json', { cwd: repository }).sort()
  .map(file => JSON.parse(readFileSync(path.join(repository, file), 'utf8')))
  .filter(manifest => manifest.name?.startsWith('@varin/') && manifest.scripts?.test);
const matches = name => {
  if (suite === 'all') return true;
  if (suite === 'ui') return name === '@varin/ui';
  if (suite === 'host') return name === '@varin/web';
  return name !== '@varin/ui' && name !== '@varin/web';
};
const filters = packages.filter(({ name }) => matches(name)).flatMap(({ name }) => ['--filter', name]);
if (!filters.length) throw new Error(`No package tests found for ${suite}`);
const result = spawnSync(resolveBunExecutable(), ['run', '--sequential', '--no-exit-on-error', ...filters, 'test'], {
  cwd: repository, stdio: 'inherit', windowsHide: true,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
