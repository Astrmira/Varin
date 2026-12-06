import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtWebSmokeFiles, electronPackagingFiles, transportTestFiles } from './test-node-files.mjs';

const repository = fileURLToPath(new URL('../', import.meta.url));
const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const linuxOnly = 'packages/electron/linux-autostart.test.ts';
const toRepoPath = file => path.relative(repository, file).split(path.sep).join('/');

const Vitest = path.join(repository, 'node_modules/vitest/vitest.mjs');
function listVitest(owner, config = 'vitest.config.ts') {
  const output = execFileSync(process.execPath, [Vitest, 'list', '--config', config, '--filesOnly', '--json'], {
    cwd: path.join(repository, 'packages', owner), encoding: 'utf8', windowsHide: true,
  });
  return JSON.parse(output).map(({ file }) => toRepoPath(file));
}

export function checkInventory(files, primary, variants) {
  const issues = [];
  const expected = new Set(files);
  const owners = new Map();
  for (const [lane, collected] of Object.entries(primary)) {
    if (!collected.length) issues.push(`${lane}: no discovered files`);
    for (const file of collected) {
      if (!expected.has(file)) issues.push(`${lane}: unexpected file ${file}`);
      const existing = owners.get(file);
      if (existing) issues.push(`${file}: collected by ${existing} and ${lane}`);
      else owners.set(file, lane);
    }
  }
  for (const file of expected) {
    if (!owners.has(file)) issues.push(`${file}: no primary test lane`);
  }
  for (const [lane, { parent, collected }] of Object.entries(variants)) {
    if (!collected.length) issues.push(`${lane}: no discovered files`);
    for (const file of collected) {
      if (owners.get(file) !== parent) issues.push(`${lane}: ${file} not in primary lane ${parent}`);
    }
  }
  if (issues.length) throw new Error(`Test inventory mismatch:\n${issues.join('\n')}`);
}

function main() {
  const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'packages/web', 'packages/ui', 'packages/electron'], {
    cwd: repository, encoding: 'utf8', windowsHide: true,
  }).split('\0').filter(file => testFile.test(file));
  // The Electron package's Linux autostart implementation has no Windows/macOS equivalent.
  const expected = tracked.filter(file => process.platform === 'linux' || file !== linuxOnly);
  const primary = {
    'ui:portable': listVitest('ui'),
    'web:portable': listVitest('web'),
    'web:native': listVitest('web', 'vitest.kernel.config.ts'),
    'web:node-transport': transportTestFiles,
    'web:node-built': builtWebSmokeFiles(repository),
    'electron:portable': listVitest('electron'),
    'electron:packaging': electronPackagingFiles(repository),
  };
  const variants = {
    'web:platform': { parent: 'web:portable', collected: listVitest('web', 'vitest.platform.config.ts') },
    'web:native-platform': { parent: 'web:native', collected: listVitest('web', 'vitest.kernel.platform.config.ts') },
  };
  checkInventory(expected, primary, variants);
  console.log(JSON.stringify({
    primary: Object.fromEntries(Object.entries(primary).map(([lane, files]) => [lane, files.length])),
    platformSubsets: Object.fromEntries(Object.entries(variants).map(([lane, { collected }]) => [lane, collected.length])),
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
