import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import {
  nativeBuilderArguments,
  normalizeTargetArchitecture,
  readElectronBuilderArchitecture,
  resolveTargetArchitecture,
} from './target-architecture.mjs';

const require = createRequire(import.meta.url);
const {
  defaultKernelTargetTriple,
  detectKernelBinaryIdentity,
  normalizeKernelArchitecture,
} = require('../../../scripts/kernel-binary-identity.cjs');

test('normalizes host and release architecture aliases', () => {
  assert.equal(normalizeTargetArchitecture('amd64').node, 'x64');
  assert.equal(normalizeTargetArchitecture('x86_64').electronBuilder, 'x64');
  assert.equal(normalizeTargetArchitecture('aarch64').node, 'arm64');
});

test('reads a single electron-builder target architecture', () => {
  assert.equal(readElectronBuilderArchitecture(['--linux', '--arch=aarch64']), 'arm64');
  assert.equal(readElectronBuilderArchitecture(['--linux', '--x64']), 'x64');
});

test('passes exactly one actual CPU to the native builder even for env-only and --arch alias input', () => {
  for (const args of [['--win'], ['--win', '--arch', 'aarch64'], ['--win', '--arch=arm64'], ['--win', '--arm64']]) {
    const target = resolveTargetArchitecture({ platform: 'win32', hostArchitecture: 'x64', environment: { VARIN_TARGET_ARCH: 'arm64' }, builderArgs: args });
    assert.deepEqual(nativeBuilderArguments(args, target), ['--win', '--arm64']);
  }
  for (const unsupported of ['--universal', '--ia32', '--armv7l', '--arch']) {
    assert.throws(() => readElectronBuilderArchitecture([unsupported]), /Supported architectures/);
  }
});

test('rejects unsupported architectures', () => {
  assert.throws(() => normalizeTargetArchitecture('ia32'), /Supported architectures: x64, arm64/);
});

test('rejects conflicting architecture inputs', () => {
  assert.throws(
    () => resolveTargetArchitecture({
      platform: 'linux',
      hostArchitecture: 'x64',
      environment: { VARIN_TARGET_ARCH: 'x64', ELECTRON_BUILDER_ARCH: 'arm64' },
    }),
    /Conflicting target architectures/,
  );
});

test('rejects cross-architecture Linux packaging', () => {
  assert.throws(
    () => resolveTargetArchitecture({
      platform: 'linux',
      hostArchitecture: 'x86_64',
      environment: { VARIN_TARGET_ARCH: 'aarch64' },
    }),
    /must be built natively.*host is x64, target is arm64/,
  );
});

test('accepts matching native Linux architecture aliases', () => {
  assert.equal(resolveTargetArchitecture({
    platform: 'linux',
    hostArchitecture: 'x64',
    environment: { VARIN_TARGET_ARCH: 'amd64' },
  }).node, 'x64');
});

test('normalizes kernel aliases and binds the target triple', () => {
  assert.equal(normalizeKernelArchitecture('amd64'), 'x64');
  assert.equal(normalizeKernelArchitecture('aarch64'), 'arm64');
  assert.equal(defaultKernelTargetTriple('win32', 'amd64'), 'x86_64-pc-windows-msvc');
});

test('reads the architecture from the actual kernel binary header', () => {
  const x64 = Buffer.alloc(0x80);
  x64.write('MZ', 0, 'ascii');
  x64.writeUInt32LE(0x40, 0x3c);
  x64.write('PE\0\0', 0x40, 'binary');
  x64.writeUInt16LE(0x8664, 0x44);
  assert.deepEqual(detectKernelBinaryIdentity(x64), { platform: 'win32', arch: 'x64', format: 'pe' });

  const arm64 = Buffer.from(x64);
  arm64.writeUInt16LE(0xaa64, 0x44);
  assert.deepEqual(detectKernelBinaryIdentity(arm64), { platform: 'win32', arch: 'arm64', format: 'pe' });
});

const root = fileURLToPath(new URL('../../../', import.meta.url));
const afterPack = require('./after-pack.cjs');

function writeFixtureFile(directory, relative, contents) {
  const file = path.join(directory, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

async function createPackagedResources(t, electronPlatformName, arch) {
  const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'varin-package-target-'));
  t.after(() => fs.rmSync(appOutDir, { recursive: true, force: true }));
  const appDir = path.join(appOutDir, 'staged-app');
  const resources = path.join(appOutDir, 'resources');
  const archive = path.join(resources, 'app.asar');

  const web = { name: '@varin/web', version: '1.0.0', path: 'node_modules/@varin/web', unpacked: true };
  const layout = path.join(appDir, 'runtime-layout.json');
  writeFixtureFile(appDir, 'runtime-layout.json', JSON.stringify({ schema: 2, packages: [web] }));
  writeFixtureFile(appDir, path.join(web.path, 'package.json'), JSON.stringify({ name: web.name, version: web.version }));

  // Use actual ASAR files and physical unpacked outputs. These markers only
  // fulfill the prerequisite file-presence check; no fixture binary is run.
  for (const file of [
    'script-runtime/dist/index.js',
    'script-runtime/dist/worker.js',
    'extension-host/dist/index.js',
    'extension-host/broker/broker-child.mjs',
    'extension-builtins/dist/builtin-packages/scripts/varin-host-binding.json',
    'extension-builtins/dist/builtin-packages/recovery/varin-builtin-fingerprint.txt',
    'extension-builtins/dist/builtin-packages/recovery/varin.extension.json',
    'extension-builtins/dist/builtin-packages/recovery/host.cjs',
    'extension-builtins/dist/builtin-packages/typescript-language/varin-builtin-fingerprint.txt',
    'extension-builtins/dist/builtin-packages/typescript-language/varin.extension.json',
    'extension-builtins/dist/builtin-packages/typescript-language/host.cjs',
    'extension-builtins/dist/builtin-packages/typescript-language/runtime/typescript-language-server.mjs',
    'extension-builtins/dist/builtin-packages/typescript-language/runtime/typescript/package.json',
    'extension-builtins/dist/builtin-packages/typescript-language/runtime/typescript/lib/tsserver.js',
    'web/server/production-boundary.json',
  ]) {
    const contents = file.endsWith('.json') ? '{}\n' : '// packaged fixture\n';
    writeFixtureFile(appDir, path.join('node_modules', '@varin', file), contents);
  }

  const fromBuilder = createRequire(require.resolve('electron-builder'));
  const asar = createRequire(fromBuilder.resolve('app-builder-lib'))('@electron/asar');
  t.after(() => asar.uncache(archive));
  await asar.createPackageWithOptions(appDir, archive, { unpackDir: path.join('node_modules', '@varin') });

  return {
    context: {
      electronPlatformName, arch, appOutDir,
      packager: { info: { appDir }, appInfo: { version: '1.2.3', productFilename: 'Varin' } },
    },
    resources,
    layout,
    unpackedModules: path.join(resources, 'app.asar.unpacked', 'node_modules'),
  };
}

function stageKernel(resources, platform, architecture, image) {
  const executable = platform === 'win32' ? 'varin-kernel.exe' : 'varin-kernel';
  const prebuilt = path.join(path.dirname(resources), 'fixture-' + executable);
  fs.writeFileSync(prebuilt, image);
  const stage = path.join(resources, 'kernel');
  execFileSync(process.execPath, [path.join(root, 'scripts', 'build-kernel.mjs'), '--stage', stage,
    '--platform', platform, '--arch', architecture, '--target', defaultKernelTargetTriple(platform, architecture)], {
    env: { ...process.env, VARIN_KERNEL_PREBUILT: prebuilt }, stdio: 'pipe',
  });
  return { executable: path.join(stage, executable), manifest: path.join(stage, 'manifest.json') };
}

function withTargetEnvironment(target, triple, callback) {
  const settings = { VARIN_TARGET_ARCH: target, VARIN_TARGET_TRIPLE: triple };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  const apply = values => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(settings);
  try { return callback(); } finally { apply(previous); }
}

function peHeader(architecture) {
  const header = Buffer.alloc(0x80);
  header.write('MZ'); header.writeUInt32LE(0x40, 0x3c); header.write('PE\0\0', 0x40);
  header.writeUInt16LE(architecture === 'arm64' ? 0xaa64 : 0x8664, 0x44);
  return header;
}

test('kernel staging and Electron packaging consume the owning wire version', async t => {
  const { context, resources } = await createPackagedResources(t, 'linux', 1);
  const header = Buffer.alloc(20);
  header.write('\x7fELF', 0, 'binary'); header[5] = 1; header.writeUInt16LE(62, 18);
  const { manifest: manifestPath } = stageKernel(resources, 'linux', 'x64', header);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const { protocolVersion } = require('../../../kernel/protocol/schema.json');
  assert.equal(manifest.protocolVersion, protocolVersion);

  withTargetEnvironment('x64', 'x86_64-unknown-linux-gnu', () => {
    // The later owner's intentionally absent addon proves the staged kernel was accepted.
    assert.throws(() => afterPack(context), /Missing target TriviumDB binary/);
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, protocolVersion: protocolVersion + 1 }));
    assert.throws(() => afterPack(context), /Rust kernel manifest does not match/);
  });
});

for (const [architecture, builderArch] of [['arm64', 3], ['x64', 1]]) {
  test('afterPack uses the ' + architecture + ' Windows target from builder context, not the host or environment', async t => {
    const { context, resources, unpackedModules } = await createPackagedResources(t, 'win32', builderArch);
    const matchingMachine = peHeader(architecture);
    const { executable, manifest: manifestPath } = stageKernel(resources, 'win32', architecture, matchingMachine);
    const helperManifest = path.join(unpackedModules, '@varin', 'web', 'server', 'computer-driver', 'windows', 'manifest.json');
    const other = architecture === 'arm64' ? 'x64' : 'arm64';
    withTargetEnvironment(undefined, undefined, () => {
      // The missing helper is a downstream witness that the context's kernel was accepted.
      assert.throws(() => afterPack(context), { code: 'ENOENT', path: helperManifest });

      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const wrongMachine = peHeader(other);
      fs.writeFileSync(executable, wrongMachine);
      fs.writeFileSync(manifestPath, JSON.stringify({
        ...manifest, sha256: createHash('sha256').update(wrongMachine).digest('hex'),
      }));
      // Metadata and digest agree, but the PE machine type cannot be relabeled.
      assert.throws(() => afterPack(context), /Rust kernel manifest does not match/);
      fs.writeFileSync(executable, matchingMachine);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      assert.throws(() => afterPack({ ...context, arch: 0 }), /Unsupported package architecture: 0/);
      assert.throws(() => afterPack({ ...context, arch: undefined }), /Unsupported package architecture: undefined/);
    });
    withTargetEnvironment(other, undefined, () => {
      assert.throws(() => afterPack(context), /Package architecture .* conflicts with VARIN_TARGET_ARCH=/);
    });
  });
}

test('afterPack rejects a mismatched archive layout and a missing unpacked Application Host file', async t => {
  const { context, layout, unpackedModules } = await createPackagedResources(t, 'linux', 1);
  const validLayout = JSON.parse(fs.readFileSync(layout, 'utf8'));
  const [entry] = validLayout.packages;
  fs.writeFileSync(layout, JSON.stringify({ ...validLayout, packages: [{ ...entry, unpacked: false }] }));
  withTargetEnvironment(undefined, undefined, () => {
    assert.throws(() => afterPack(context), /Incorrect ASAR placement for node_modules\/@varin\/web\/package\.json/);
    fs.writeFileSync(layout, JSON.stringify(validLayout));
    const worker = path.join(unpackedModules, '@varin', 'script-runtime', 'dist', 'worker.js');
    fs.rmSync(worker);
    assert.throws(() => afterPack(context), error => error.message.includes('Missing unpacked Application Host build artifact')
      && error.message.includes(worker));
  });
});
