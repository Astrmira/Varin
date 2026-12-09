const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { protocolVersion } = require('../../../kernel/protocol/schema.json');
const pruneTriviumRuntime = require('./prune-trivium-runtime.cjs');
const { verifyPackagedRuntime, verifyApplicationHostArtifacts } = require('./staged-runtime.cjs');
const {
  defaultKernelTargetTriple,
  detectKernelBinaryIdentity,
  normalizeKernelArchitecture,
} = require('../../../scripts/kernel-binary-identity.cjs');

module.exports = (context) => {
  // The builder context owns the target of this package, including cross-arch
  // invocations that did not come through package.mjs's environment setup.
  const targetArchitecture = ({ 1: 'x64', 3: 'arm64' })[context.arch];
  if (!targetArchitecture) throw new Error(`Unsupported package architecture: ${context.arch}`);
  if (process.env.VARIN_TARGET_ARCH && normalizeKernelArchitecture(process.env.VARIN_TARGET_ARCH) !== targetArchitecture) {
    throw new Error(`Package architecture ${targetArchitecture} conflicts with VARIN_TARGET_ARCH=${process.env.VARIN_TARGET_ARCH}`);
  }
  const resourcesPath = context.electronPlatformName === 'darwin'
    ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
    : path.join(context.appOutDir, 'resources');
  verifyPackagedRuntime(context.packager.info.appDir, resourcesPath);
  verifyApplicationHostArtifacts(resourcesPath);
  const unpackedNodeModulesPath = path.join(resourcesPath, 'app.asar.unpacked', 'node_modules');
  const packagedWebRoot = path.join(unpackedNodeModulesPath, '@varin', 'web');
  // The embedded Host consumes its production server generation. Frontend assets
  // belong to resources/web-dist, and private dev/staging generations are not runtime inputs.
  const webRuntimeEntries = new Set(['server', 'bin', 'node_modules', 'package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md']);
  for (const name of fs.readdirSync(packagedWebRoot)) {
    if (!webRuntimeEntries.has(name)) throw new Error(`Non-runtime Web package entry entered the desktop payload: ${name}`);
  }
  const kernelExecutable = context.electronPlatformName === 'win32' ? 'varin-kernel.exe' : 'varin-kernel';
  const packagedKernelPath = path.join(resourcesPath, 'kernel', kernelExecutable);
  const kernelManifestPath = path.join(resourcesPath, 'kernel', 'manifest.json');
  if (!fs.existsSync(packagedKernelPath) || !fs.existsSync(kernelManifestPath)) {
    throw new Error(`Missing packaged Rust kernel or manifest at ${path.join(resourcesPath, 'kernel')}`);
  }
  let kernelManifest;
  try {
    kernelManifest = JSON.parse(fs.readFileSync(kernelManifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`Unable to read packaged Rust kernel manifest at ${kernelManifestPath}: ${error.message}`);
  }
  const kernelBytes = fs.readFileSync(packagedKernelPath);
  const kernelDigest = crypto.createHash('sha256').update(kernelBytes).digest('hex');
  const binaryIdentity = detectKernelBinaryIdentity(kernelBytes);
  const expectedTargetTriple = process.env.VARIN_TARGET_TRIPLE || defaultKernelTargetTriple(context.electronPlatformName, targetArchitecture);
  if (kernelManifest.schema !== 3 || kernelManifest.executable !== kernelExecutable || kernelManifest.sha256 !== kernelDigest
    || kernelManifest.protocolVersion !== protocolVersion || kernelManifest.platform !== context.electronPlatformName
    || kernelManifest.arch !== targetArchitecture || kernelManifest.targetTriple !== expectedTargetTriple
    || kernelManifest.binaryFormat !== binaryIdentity.format
    || binaryIdentity.platform !== context.electronPlatformName || binaryIdentity.arch !== targetArchitecture
    || typeof kernelManifest.buildIdentity !== 'string' || !kernelManifest.buildIdentity
    || kernelManifest.kernelVersion !== '0.1.0') {
    throw new Error(`Packaged Rust kernel manifest does not match ${packagedKernelPath}`);
  }
  if (context.electronPlatformName === 'win32') {
    const { verifyHelper } = require('../../computer-driver/windows/helper-artifact.cjs');
    verifyHelper(path.join(packagedWebRoot, 'server', 'computer-driver', 'windows'), { architecture: targetArchitecture,
      version: context.packager.appInfo.version });
  }
  if (context.electronPlatformName === 'darwin') {
    const workspace = path.join(resourcesPath, 'kernel', 'VarinWorkspace.app');
    for (const binary of ['Contents/MacOS/VarinWorkspace', 'Contents/PlugIns/VarinWorkspace.appex/Contents/MacOS/VarinWorkspace']) {
      execFileSync('lipo', [path.join(workspace, binary), '-verify_arch', targetArchitecture === 'x64' ? 'x86_64' : 'arm64'], { stdio: 'inherit' });
    }
    execFileSync('codesign', ['--verify', '--strict', '--deep', workspace], { stdio: 'inherit' });
    // macOS signing below also sees the native tools resource.
    const helper = path.join(unpackedNodeModulesPath, '@varin', 'web', 'server', 'computer-driver', 'macos',
      'Varin Computer.app', 'Contents', 'MacOS', 'VarinComputer');
    if (!fs.existsSync(helper)) throw new Error('Missing native macOS Computer helper: ' + helper);
    execFileSync('lipo', [helper, '-verify_arch', targetArchitecture === 'x64' ? 'x86_64' : 'arm64'], { stdio: 'inherit' });
    execFileSync('codesign', ['--verify', '--strict', path.dirname(path.dirname(path.dirname(helper)))], { stdio: 'inherit' });
    // The normal electron-builder signing phase runs after this hook and signs
    // nested app bundles with the enclosing app's identity. Unsigned packaging
    // retains the explicit ad-hoc development signature.
  }
  pruneTriviumRuntime(unpackedNodeModulesPath, context.electronPlatformName, targetArchitecture);
  const rg = path.join(resourcesPath, 'tools', context.electronPlatformName === 'win32' ? 'rg.exe' : 'rg');
  const rgIdentity = detectKernelBinaryIdentity(fs.readFileSync(rg));
  if (rgIdentity.platform !== context.electronPlatformName || rgIdentity.arch !== targetArchitecture) throw new Error('Packaged ripgrep architecture mismatch');
  for (const license of ['ripgrep-LICENSE', 'ripgrep-MIT-LICENSE.txt', 'pcre2-LICENSE.txt']) {
    if (!fs.existsSync(path.join(resourcesPath, 'tools', license))) throw new Error('Packaged ripgrep license is missing: ' + license);
  }
  for (const optional of ['@huggingface/transformers', 'onnxruntime-node', 'onnxruntime-web']) {
    if (fs.existsSync(path.join(unpackedNodeModulesPath, optional))) {
      throw new Error(`Optional local inference dependency entered the base installer: ${optional}`);
    }
  }
  for (const legacy of ['node-pty', 'bun-pty', 'better-sqlite3']) {
    if (fs.existsSync(path.join(unpackedNodeModulesPath, legacy))) throw new Error('Obsolete native authority entered release: ' + legacy);
  }

  const packagedWebDistPath = path.join(resourcesPath, 'web-dist');
  for (const name of ['companion-assets', 'companion-review-director']) {
    if (fs.existsSync(path.join(packagedWebDistPath, name))) throw new Error(`Optional companion artwork entered the base installer: ${name}`);
  }
  if (!fs.existsSync(path.join(packagedWebDistPath, 'companion-catalog.json'))) throw new Error('Missing companion download catalog');
  if (!fs.existsSync(path.join(packagedWebDistPath, 'index.html'))) {
    throw new Error(`Missing packaged web UI at ${packagedWebDistPath}`);
  }
  const packagedPdfjsRoot = path.join(unpackedNodeModulesPath, 'pdfjs-dist');
  for (const relativePath of [
    path.join('legacy', 'build', 'pdf.mjs'),
    path.join('legacy', 'build', 'pdf.worker.mjs'),
    path.join('cmaps', 'Adobe-GB1-0.bcmap'),
    path.join('standard_fonts', 'FoxitDingbats.pfb'),
    path.join('wasm', 'openjpeg.wasm'),
    path.join('wasm', 'qcms_bg.wasm'),
  ]) {
    const packagedPath = path.join(packagedPdfjsRoot, relativePath);
    let complete = false;
    try {
      const details = fs.statSync(packagedPath);
      complete = details.isFile() && details.size > 0;
    } catch {
      // Report the same actionable path below for missing and unreadable files.
    }
    if (!complete) {
      throw new Error(`Missing unpacked PDF.js runtime file at ${packagedPath}`);
    }
  }
  const bundledModelDirectory = path.join(unpackedNodeModulesPath, '@varin', 'web', 'server', 'lib', 'knowledge', 'semantic', 'runtime');
  if (fs.existsSync(bundledModelDirectory)) throw new Error('Local model weights entered the base installer');

  if (context.electronPlatformName !== 'darwin') return;

  const sourceAssetsPath = path.join(__dirname, '..', 'resources', 'icons', 'Assets.car');

  if (!fs.existsSync(sourceAssetsPath)) {
    throw new Error(`Missing compiled app icon asset catalog at ${sourceAssetsPath}`);
  }

  fs.copyFileSync(sourceAssetsPath, path.join(resourcesPath, 'Assets.car'));
};
