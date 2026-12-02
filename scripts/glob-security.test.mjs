import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const root = createRequire(new URL('../package.json', import.meta.url));
const web = createRequire(new URL('../packages/web/package.json', import.meta.url));
const electron = createRequire(new URL('../packages/electron/package.json', import.meta.url));
const mobile = createRequire(new URL('../packages/mobile/package.json', import.meta.url));
const builtins = createRequire(new URL('../packages/extension-builtins/package.json', import.meta.url));
const from = (parent, name) => createRequire(parent.resolve(name));
const lock = fs.readFileSync(new URL('../bun.lock', import.meta.url), 'utf8');
const lockedVersions = name => [...new Set([...lock.matchAll(new RegExp(`\\["${name}@([^"]+)"`, 'g'))].map(match => match[1]))].sort();
const builder = from(from(electron, 'electron-builder'), 'app-builder-lib');
const globConsumers = [from(from(mobile, '@capacitor/cli'), 'rimraf'), from(from(web, 'vite-plugin-pwa'), 'workbox-build')];
const minimatchConsumers = [
  from(from(from(root, 'typescript-eslint'), '@typescript-eslint/parser'), '@typescript-eslint/typescript-estree'),
  from(root, 'nodemon'),
  from(from(root, 'eslint'), '@eslint/config-array'),
  builder,
  from(builder, '@electron/universal'),
  from(from(builtins, 'bash-language-server/package.json'), 'editorconfig'),
  from(from(from(web, 'exceljs'), 'archiver'), 'readdir-glob'),
  from(from(from(from(web, 'exceljs'), 'archiver'), 'archiver-utils'), 'glob'),
  ...globConsumers.map(consumer => from(consumer, 'glob')),
];

test('installed picomatch flattens a repeated wildcard or uses its literal fallback (GHSA-fc5q-39xc-vjpf)', () => {
  const consumers = [web, from(from(web, 'http-proxy-middleware'), 'micromatch')];
  const tested = new Set();
  for (const consumer of consumers) {
    tested.add(consumer('picomatch/package.json').version);
    const picomatch = consumer('picomatch');
    assert.equal(picomatch('src/+(*)/icon.svg')('src/icons/icon.svg'), true);
    assert.equal(picomatch('src/+(icon*)/file.svg')('src/+(icon*)/file.svg'), true);
    assert.equal(picomatch('src/+(small|large)/icon.svg')('src/smalllarge/icon.svg'), true);
    assert.equal(picomatch('src/+(a[*])/icon.svg')('src/a*a*/icon.svg'), true);
  }
  assert.deepEqual([...tested].sort(), lockedVersions('picomatch'));
});

test('all installed minimatch lines preserve ordinary matching and verified security repairs', async () => {
  const tested = new Set();
  for (const consumer of minimatchConsumers) {
    const manifest = consumer('minimatch/package.json');
    if (tested.has(manifest.version)) continue;
    tested.add(manifest.version);
    const major = Number(manifest.version.split('.')[0]);
    const modern = major >= 9;
    const modules = [consumer('minimatch')];
    if (modern) modules.push(await import(pathToFileURL(join(dirname(consumer.resolve('minimatch/package.json')), 'dist/esm/index.js')).href));
    for (const { Minimatch, escape, unescape } of modules) {
      const preprocess = () => new Minimatch(Array(8).fill('**/../a/b').join('/'), { optimizationLevel: 2, braceExpandMax: 64 });
      if (modern) {
        // v11 rejects the entire over-budget pattern. Our v9/v10 backports stop expanding it.
        if (major >= 11) assert.throws(preprocess, { name: 'RangeError', message: /too many patterns/ });
        else assert.ok(preprocess().set.length <= 64, `minimatch ${manifest.version} must honor the upstream preprocessing bound`);
        const large = new Minimatch('{x,*}/{0..999}', { optimizationLevel: 2 });
        if (major < 11) assert.equal(large.set.length, 2000, 'the backport preserves every expanded pattern');
        // v11 compiles numeric ranges into a matcher rather than allocating a row per number.
        assert.equal(large.match('x/0'), true);
        assert.equal(large.match('y/999'), true);
        assert.equal(large.match('y/1000'), false);
        assert.equal(large.match('.y/5'), false);
        const ordinary = new Minimatch('**/../a/b/**/../c/d', { optimizationLevel: 2 });
        assert.equal(ordinary.match('../a/b/../c/d'), true);
        for (const windowsPathsNoEscape of [false, true]) {
          const options = { windowsPathsNoEscape, magicalBraces: true };
          for (const name of ['#notes.md', '!draft.md', 'report{jan,feb}']) {
            const pattern = escape(name, options);
            assert.equal(unescape(pattern, options), name);
            assert.equal(new Minimatch(pattern, options).match(name), true);
            assert.equal(new Minimatch(pattern, options).match('notes.md'), false);
          }
        }
        const basename = 'draft\\notes';
        const pattern = escape(basename) + '.{md,txt}';
        assert.equal(new Minimatch(pattern, { platform: 'linux' }).match(basename + '.md'), true);
      } else {
        // Versions 3 and 5 predate this optimization; the advisory's broad range
        // also lists them, but they never enter either affected preprocessing pass.
        const amplified = preprocess();
        assert.equal(amplified.firstPhasePreProcess, undefined);
        assert.equal(amplified.secondPhasePreProcess, undefined);
        assert.equal(amplified.set.length, 1);
      }
      assert.equal(new Minimatch('**/*.js').match('src/app.js'), true);
    }
  }
  assert.deepEqual([...tested].sort(), lockedVersions('minimatch'), 'audit exclusions require exercising every locked minimatch version');
});

test('all affected glob walkers stop filesystem work after abort, for CJS and ESM (GHSA-3g3m-2fjr-6pw4)', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'varin-glob-abort-'));
  const tested = new Set();
  try {
    for (const directory of ['a/b/c', 'a/c/d', 'b/c/d']) {
      await mkdir(join(cwd, directory), { recursive: true });
      await writeFile(join(cwd, directory, 'file.txt'), 'fixture');
    }
    for (const consumer of globConsumers) {
      const manifest = consumer('glob/package.json');
      tested.add(manifest.version);
      const modules = [consumer('glob'), await import(pathToFileURL(join(dirname(consumer.resolve('glob/package.json')), 'dist/esm/index.js')).href)];
      for (const { glob, globStreamSync } of modules) {
        for (const stream of [false, true]) {
          const controller = new AbortController();
          const reason = new Error('stop traversal');
          let reads = 0;
          const count = () => { if (++reads === 1) controller.abort(reason); };
          const counted = { ...fs,
            readdir(...args) { count(); return fs.readdir(...args); },
            readdirSync(...args) { count(); return fs.readdirSync(...args); },
          };
          const options = { cwd, fs: counted, signal: controller.signal };
          if (stream) {
            const result = globStreamSync('**', options);
            const failed = new Promise(resolve => result.once('error', resolve));
            result.resume();
            assert.equal(await failed, reason);
          } else {
            await assert.rejects(glob('**', options), error => error === reason);
          }
          const atAbort = reads;
          await new Promise(resolve => setTimeout(resolve, 30));
          assert.equal(reads, atAbort, `glob ${manifest.version} continued traversing after abort`);
          assert.equal(reads, 1);
        }
        assert.deepEqual((await glob('**/*.txt', { cwd })).map(value => value.replaceAll('\\', '/')).sort(), ['a/b/c/file.txt', 'a/c/d/file.txt', 'b/c/d/file.txt']);
      }
    }
    assert.deepEqual([...tested].sort(), lockedVersions('glob').filter(version => Number(version.split('.')[0]) >= 9));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
