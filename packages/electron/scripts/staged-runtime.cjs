const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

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

module.exports = function beforeBuild({ appDir }) {
  verify(appDir, file => fs.readFileSync(path.join(appDir, file), 'utf8'));
  return false; // electron-builder documents false as externally managed node_modules
};

module.exports.verifyPackagedRuntime = function verifyPackagedRuntime(appDir, resourcesPath) {
  const builder = createRequire(require.resolve('electron-builder'));
  const asar = createRequire(builder.resolve('app-builder-lib'))('@electron/asar');
  const archive = path.join(resourcesPath, 'app.asar');
  verify(appDir, (file, unpacked) => {
    const entry = path.normalize(file);
    if (Boolean(asar.statFile(archive, entry).unpacked) !== unpacked) throw new Error(`Incorrect ASAR placement for ${file}`);
    return asar.extractFile(archive, entry).toString('utf8');
  });
};
