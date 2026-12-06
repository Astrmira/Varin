import { globSync } from 'node:fs';
import path from 'node:path';

// Node, not Vitest, owns these runtime boundaries. Paths are relative to the
// repository so discovery and execution use the same selectors on every OS.
export const transportTestFiles = ['packages/web/application-host/lib/kernel/kernel-client.test.ts'];

export function builtWebSmokeFiles(repository) {
  const files = globSync('packages/web/application-host/**/*.smoke.test.ts', {
    cwd: repository,
    exclude: ['**/node_modules/**', '**/dist/**'],
  }).map(file => file.split(path.sep).join('/')).sort();
  if (!files.length) throw new Error('No built Web smoke tests found');
  return files;
}

export function electronPackagingFiles(repository) {
  const files = globSync('packages/electron/scripts/*.test.mjs', { cwd: repository })
    .map(file => file.split(path.sep).join('/')).sort();
  if (!files.length) throw new Error('No Electron packaging tests found');
  return files;
}
