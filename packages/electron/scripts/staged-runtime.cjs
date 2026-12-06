const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const applicationHostArtifacts = [
  '@varin/script-runtime/dist/index.js',
  '@varin/script-runtime/dist/worker.js',
  '@varin/extension-host/dist/index.js',
  '@varin/extension-host/broker/broker-child.mjs',
  '@varin/extension-builtins/dist/builtin-packages/scripts/varin-host-binding.json',
  '@varin/extension-builtins/dist/builtin-packages/recovery/varin-builtin-fingerprint.txt',
  '@varin/extension-builtins/dist/builtin-packages/recovery/varin.extension.json',
  '@varin/extension-builtins/dist/builtin-packages/recovery/host.cjs',
  '@varin/extension-builtins/dist/builtin-packages/typescript-language/varin-builtin-fingerprint.txt',
  '@varin/extension-builtins/dist/builtin-packages/typescript-language/varin.extension.json',
  '@varin/extension-builtins/dist/builtin-packages/typescript-language/host.cjs',
  '@varin/extension-builtins/dist/builtin-packages/typescript-language/runtime/typescript-language-server.mjs',
  '@varin/extension-builtins/dist/builtin-packages/typescript-language/runtime/typescript/package.json',
  '@varin/extension-builtins/dist/builtin-packages/typescript-language/runtime/typescript/lib/tsserver.js',
  '@varin/web/server/production-boundary.json',
];

function verifyUnpackedFile(resourcesPath, relativePath, description) {
  const file = path.join(resourcesPath, 'app.asar.unpacked', relativePath);
  const info = fs.statSync(file, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size === 0) throw new Error(`Missing unpacked ${description} at ${file}`);
}

module.exports = function beforeBuild({ appDir }) {
  verify(appDir, file => fs.readFileSync(path.join(appDir, file), 'utf8'));
  return false; // electron-builder documents false as externally managed node_modules
};

module.exports.verifyApplicationHostArtifacts = function verifyApplicationHostArtifacts(resourcesPath) {
  for (const file of applicationHostArtifacts) verifyUnpackedFile(resourcesPath, path.join('node_modules', file), 'Application Host build artifact');
};

function layout(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'runtime-layout.json'), 'utf8'));
  if (manifest.schema !== 2 || !manifest.packages.length) throw new Error('Desktop runtime layout is missing its package inventory');
  return manifest;
}

function verify(directory, read) {
  for (const entry of layout(directory).packages) {
    const file = `${entry.path}/package.json`;
    const identity = `${entry.name}@${entry.version} (${file})`;
    let installed;
    try { installed = JSON.parse(read(file, entry.unpacked)); }
    catch (cause) { throw new Error(`Desktop runtime package ${identity}: ${cause.message}`, { cause }); }
    if (installed.name !== entry.name || installed.version !== entry.version) {
      throw new Error(`Expected desktop runtime package ${identity}, found ${installed.name}@${installed.version}`);
    }
  }
}

module.exports.verifyPackagedRuntime = function verifyPackagedRuntime(appDir, resourcesPath) {
  const builder = createRequire(require.resolve('electron-builder'));
  const asar = createRequire(builder.resolve('app-builder-lib'))('@electron/asar');
  const archive = path.join(resourcesPath, 'app.asar');
  verify(appDir, (file, unpacked) => {
    const entry = path.normalize(file);
    if (Boolean(asar.statFile(archive, entry).unpacked) !== unpacked) throw new Error(`Incorrect ASAR placement for ${file}`);
    return asar.extractFile(archive, entry).toString('utf8');
  });
  for (const item of asar.listPackage(archive)) {
    if (!/\.(?:node|exe|dll)$/iu.test(item)) continue;
    const entry = path.normalize(item).slice(1);
    if (!asar.statFile(archive, entry).unpacked) throw new Error(`Native file is inside ASAR: ${entry}`);
    verifyUnpackedFile(resourcesPath, entry, 'native runtime file');
  }
};
