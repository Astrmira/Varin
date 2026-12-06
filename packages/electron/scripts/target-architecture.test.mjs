import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { nativeBuilderArguments, resolveTargetArchitecture } from './target-architecture.mjs';

const require = createRequire(import.meta.url);
const afterPack = require('./after-pack.cjs');
const { protocolVersion } = require('../../../kernel/protocol/schema.json');
const buildKernel = fileURLToPath(new URL('../../../scripts/build-kernel.mjs', import.meta.url));

test('native builder receives one canonical target from flags or environment', () => {
  for (const [flags, environment, expected] of [
    [[], { VARIN_TARGET_ARCH: 'arm64' }, 'arm64'],
    [['--arch', 'aarch64'], {}, 'arm64'],
    [['--arch=aarch64'], {}, 'arm64'],
    [['--arch=arm64'], {}, 'arm64'],
    [['--arm64'], {}, 'arm64'],
    [['--x64'], { VARIN_TARGET_ARCH: 'amd64' }, 'x64'],
  ]) {
    const builderArgs = ['--win', ...flags];
    const target = resolveTargetArchitecture({ platform: 'win32', hostArchitecture: 'x86_64', environment, builderArgs });
    assert.equal(target.node, expected);
    assert.deepEqual(nativeBuilderArguments(builderArgs, target), ['--win', '--' + expected]);
  }
});

test('packaging rejects unsupported and conflicting targets and requires a native Linux host', () => {
  const resolve = (environment, builderArgs = []) => resolveTargetArchitecture({
    platform: 'linux', hostArchitecture: 'x86_64', environment, builderArgs,
  });
  for (const flag of ['--universal', '--ia32', '--armv7l', '--arch']) {
    assert.throws(() => resolve({}, [flag]), /Supported architectures/);
  }
  assert.throws(() => resolve({ VARIN_TARGET_ARCH: 'ia32' }), /Supported architectures/);
  assert.throws(() => resolve({ VARIN_TARGET_ARCH: 'x64', ELECTRON_BUILDER_ARCH: 'arm64' }), /Conflicting target architectures/);
  assert.throws(() => resolve({ VARIN_TARGET_ARCH: 'aarch64' }), /must be built natively.*host is x64, target is arm64/);
  assert.equal(resolve({ VARIN_TARGET_ARCH: 'amd64' }).node, 'x64');
});

function kernelHeader(platform, machine) {
  const image = Buffer.alloc(128);
  if (platform === 'linux') {
    image.set([127, 69, 76, 70, 2, 1]);
    image.writeUInt16LE(machine, 18);
  } else {
    image.write('MZ');
    image.writeUInt32LE(64, 60);
    image.write('PE\0\0', 64);
    image.writeUInt16LE(machine, 68);
  }
  return image; // Header only; these tests intentionally stop before executable smokes.
}

test('afterPack validates staged kernels and physically unpacked prerequisites', async t => {
  const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'varin-after-pack-'));
  t.after(() => fs.rmSync(appOutDir, { recursive: true, force: true }));
  for (const key of ['VARIN_TARGET_ARCH', 'VARIN_TARGET_TRIPLE']) {
    const saved = process.env[key];
    delete process.env[key];
    t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
  }

  const appDir = path.join(appOutDir, 'app');
  const resources = path.join(appOutDir, 'resources');
  const archive = path.join(resources, 'app.asar');
  const unpackedModules = path.join(archive + '.unpacked', 'node_modules');
  const host = path.join(appDir, 'node_modules', '@varin');
  const worker = 'script-runtime/dist/worker.js';
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  const layout = path.join(appDir, 'runtime-layout.json');
  const web = { name: '@varin/web', version: '1.0.0', path: 'node_modules/@varin/web' };
  const writeLayout = unpacked => write(layout, JSON.stringify({ schema: 2, packages: [{ ...web, unpacked }] }));
  writeLayout(true);
  write(path.join(host, 'web', 'package.json'), JSON.stringify(web));
  // Only nonempty prerequisite markers: no host worker or native smoke is executed.
  const builtins = 'extension-builtins/dist/builtin-packages';
  for (const file of [
    'script-runtime/dist/index.js', worker,
    'extension-host/dist/index.js', 'extension-host/broker/broker-child.mjs',
    builtins + '/scripts/varin-host-binding.json',
    builtins + '/typescript-language/runtime/typescript-language-server.mjs',
    builtins + '/typescript-language/runtime/typescript/package.json',
    builtins + '/typescript-language/runtime/typescript/lib/tsserver.js',
    'web/server/production-boundary.json',
  ]) write(path.join(host, file), '{}\n');
  for (const name of ['recovery', 'typescript-language']) {
    for (const file of ['varin-builtin-fingerprint.txt', 'varin.extension.json', 'host.cjs']) {
      write(path.join(host, builtins, name, file), '{}\n');
    }
  }
  const builder = createRequire(require.resolve('electron-builder'));
  const asar = createRequire(builder.resolve('app-builder-lib'))('@electron/asar');
  t.after(() => asar.uncache(archive));
  await asar.createPackageWithOptions(appDir, archive, { unpackDir: path.join('node_modules', '@varin') });

  const packager = { info: { appDir }, appInfo: { version: '1.2.3', productFilename: 'Varin' } };
  const kernel = path.join(resources, 'kernel');
  for (const [platform, arch, alias, triple, machine] of [
    ['linux', 1, 'amd64', 'x86_64-unknown-linux-gnu', 62],
    ['win32', 1, 'amd64', 'x86_64-pc-windows-msvc', 0x8664],
    ['win32', 3, 'aarch64', 'aarch64-pc-windows-msvc', 0xaa64],
  ]) {
    await t.test(platform + ' ' + alias + ' stages and validates the requested kernel', () => {
      const context = { appOutDir, packager, arch, electronPlatformName: platform };
      const windows = platform === 'win32';
      const prebuilt = path.join(appOutDir, 'kernel-header');
      write(prebuilt, kernelHeader(platform, machine));
      execFileSync(process.execPath, [buildKernel, '--stage', kernel, '--platform', platform,
        '--arch', alias, '--target', triple], { env: { ...process.env, VARIN_KERNEL_PREBUILT: prebuilt }, stdio: 'pipe' });
      const manifestPath = path.join(kernel, 'manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      assert.equal(manifest.protocolVersion, protocolVersion);
      assert.equal(manifest.targetTriple, triple);
      if (!windows) {
        // A downstream missing addon proves the valid kernel was accepted.
        assert.throws(() => afterPack(context), /Missing target TriviumDB binary/);
        write(manifestPath, JSON.stringify({ ...manifest, protocolVersion: protocolVersion + 1 }));
      } else {
        const helper = path.join(unpackedModules, '@varin', 'web', 'server', 'computer-driver', 'windows', 'manifest.json');
        assert.throws(() => afterPack(context), { code: 'ENOENT', path: helper });
        if (arch === 3) {
          process.env.VARIN_TARGET_ARCH = 'x64';
          try { assert.throws(() => afterPack(context), /Package architecture .* conflicts with VARIN_TARGET_ARCH=/); }
          finally { delete process.env.VARIN_TARGET_ARCH; }
          for (const invalidArch of [0, undefined]) {
            assert.throws(() => afterPack({ ...context, arch: invalidArch }), /Unsupported package architecture/);
          }
        }
        const wrongMachine = kernelHeader(platform, arch === 1 ? 0xaa64 : 0x8664);
        write(path.join(kernel, 'varin-kernel.exe'), wrongMachine);
        write(manifestPath, JSON.stringify({ ...manifest, sha256: createHash('sha256').update(wrongMachine).digest('hex') }));
      }
      assert.throws(() => afterPack(context), /Rust kernel manifest does not match/);
    });
  }

  await t.test('checks real ASAR placement and the unpacked application worker', () => {
    const context = { appOutDir, packager, arch: 1, electronPlatformName: 'linux' };
    writeLayout(false);
    assert.throws(() => afterPack(context), /Incorrect ASAR placement for node_modules\/@varin\/web\/package\.json/);
    writeLayout(true);
    const unpackedWorker = path.join(unpackedModules, '@varin', worker);
    fs.rmSync(unpackedWorker);
    assert.throws(() => afterPack(context), error => error.message.includes('Missing unpacked Application Host build artifact')
      && error.message.includes(unpackedWorker));
  });
});
