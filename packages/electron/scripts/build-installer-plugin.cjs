const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createRequire } = require('node:module');
const { windowsMsvcEnvironment } = require('../../../scripts/windows-msvc.cjs');
const exec = promisify(execFile);
const root = path.resolve(__dirname, '..');

async function prepareInstallerUI(destination) {
  await fs.mkdir(destination, { recursive: true });
  const builder = createRequire(require.resolve('electron-builder'));
  const library = createRequire(builder.resolve('app-builder-lib'));
  const { bundledLanguages, lcid } = library('./util/langs');
  const messages = JSON.parse(await fs.readFile(path.join(root, 'installer/messages.json'), 'utf8'));
  const strings = [];
  for (const [key, translations] of Object.entries(messages)) {
    for (const lang of bundledLanguages) {
      const text = translations[lang === 'zh_CN' ? 1 : lang === 'zh_TW' ? 2 : 0];
      strings.push(`LangString ${key} ${lcid[lang]} "${text.replaceAll('$', '$$').replaceAll('"', '$\\"')}"`);
    }
  }
  // The native installer has its own palette, including the neutral dark grid.
  const palettes = {
    LIGHT: { BACKGROUND: 'fafafb', FOREGROUND: '20242b', MUTED: '56606d', SURFACE: 'ffffff', PRIMARY: '31598e', ON_PRIMARY: 'ffffff' },
    DARK: { BACKGROUND: '24262b', FOREGROUND: 'eef0f5', MUTED: 'b5bcc8', SURFACE: '2c2f36', PRIMARY: 'a5c4f4', ON_PRIMARY: '1d304d' },
  };
  for (const [appearance, palette] of Object.entries(palettes)) {
    for (const [key, value] of Object.entries(palette)) strings.push(`!define VARIN_${appearance}_${key} "${value}"`);
  }
  await fs.writeFile(path.join(destination, 'installer-generated.nsh'), '\uFEFF' + strings.join('\n') + '\n');
  // Render the same vector mark as the product, without a second hand-copied logo.
  const glyph = await fs.readFile(path.join(root, 'resources/icons/tray/tray-glyph.svg'), 'utf8');
  const polygons = [...glyph.matchAll(/<path d="([^"]+)"/g)].map(([, data], index) => {
    if (/[a-z]/i.test(data.replace(/[MLZ]/g, ''))) throw new Error('Installer glyph requires polygon paths.');
    const numbers = data.match(/-?\d+(?:\.\d+)?/g)?.map(Number) || [];
    if (numbers.length < 6 || numbers.length % 2) throw new Error('Invalid installer glyph polygon.');
    const points = [];
    for (let i = 0; i < numbers.length; i += 2) points.push(`{${numbers[i].toFixed(3)}f, ${numbers[i + 1].toFixed(3)}f}`);
    return `static const Gdiplus::PointF brand${index}[]{${points.join(',')}};`;
  });
  if (polygons.length !== 2) throw new Error('Expected the two-part Varin brand mark.');
  await fs.writeFile(path.join(destination, 'installer-brand.h'), polygons.join('\n') + '\n');
  if (process.platform !== 'win32') throw new Error('Building the Windows installer UI requires the Windows MSVC toolchain.');
  const source = path.join(root, 'installer/VarinSetup.cpp');
  const definitions = path.join(root, 'installer/VarinSetup.def');
  const output = path.join(destination, 'VarinSetup.dll');
  const built = await exec('cl.exe', ['/nologo', '/LD', '/std:c++17', '/W4', '/O2', '/MT', '/utf-8', '/DUNICODE', '/D_UNICODE',
    `/I${destination}`, source, `/Fo${path.join(destination, 'VarinSetup.obj')}`, '/link', `/OUT:${output}`, `/DEF:${definitions}`,
    'user32.lib', 'gdi32.lib', 'comctl32.lib', 'uxtheme.lib', 'dwmapi.lib', 'gdiplus.lib', 'shell32.lib', 'propsys.lib', 'ole32.lib', 'uuid.lib'], {
    windowsHide: true, cwd: destination, env: { ...windowsMsvcEnvironment('x86'), VSLANG: '1033' },
  });
  if (built.stderr.trim()) process.stderr.write(built.stderr);
  const binary = await fs.readFile(output);
  const pe = binary.readUInt32LE(0x3c);
  if (binary.readUInt32LE(pe) !== 0x4550 || binary.readUInt16LE(pe + 4) !== 0x14c) throw new Error('The NSIS UI plugin must be a Windows x86 DLL.');
  return output;
}
module.exports = { prepareInstallerUI };
if (require.main === module) {
  prepareInstallerUI(path.join(root, 'resources/installer-tools'))
    .then(file => console.log(`[electron] installer UI prepared: ${file}`))
    .catch(error => { console.error(error.stdout || '', error.stderr || '', error); process.exitCode = 1; });
}
