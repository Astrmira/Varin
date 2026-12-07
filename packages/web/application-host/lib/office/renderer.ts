import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { remapAsarUnpackedPath } from '../structure/runtime-path.js';
import { OFFICE_FAMILIES, type OfficeEngineEdit, type OfficeFileType, type OfficeFormat } from '@varin/protocol';
import type { ManagedSpawn } from '../process/types.js';
import { resolveExecutable, runOwnedCommand, type ProcessDirectoryState } from '../process/run-command.js';
import { openOfficeArchive } from './archive-budget.js';
import { computerDriverDir, localDriverSpawnSpec } from '../computer/driver-host.js';
import { hasLiveOfficeConnections, identifyOfficeArchive, identifyOfficeFile, isOoxmlFileType, nativeLegacyOfficeEligible, supportsVba, type OoxmlFileType } from './formats.js';

const exportFormats = ['docx', 'xlsx', 'pptx', 'pdf', 'csv', 'doc', 'xls', 'ppt', 'odt', 'ods', 'odp', 'rtf', 'xlsb'] as const;
export type OfficeExportFormat = typeof exportFormats[number];
export type OfficeConversionFormat = OfficeExportFormat | OoxmlFileType;
export const isOfficeExportFormat = (format: unknown): format is OfficeExportFormat => exportFormats.includes(format as OfficeExportFormat);
const libreVbaFilters: Partial<Record<OfficeConversionFormat, string>> = {
  docm: 'MS Word 2007 XML VBA', dotm: 'MS Word 2007 XML Template',
  xlsm: 'Calc MS Excel 2007 VBA XML', xltm: 'Calc MS Excel 2007 XML Template',
  pptm: 'Impress MS PowerPoint 2007 XML VBA', potm: 'Impress MS PowerPoint 2007 XML Template',
};
type WindowsEngine = { id: 'microsoft' | 'wps'; family: OfficeFormat };
const engineName = { microsoft: 'Microsoft Office', wps: 'WPS Office' } as const;
export class OfficeRenderFailure extends Error {
  constructor(cause: unknown, readonly executorStopped: boolean) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}
export function createOfficeRenderer(options: { spawn: ManagedSpawn; temporaryRoot: string; command?: () => string | undefined;
  preferredEngine?: () => string | undefined | Promise<string | undefined> }) {
  const versions = new Map<string, string>();
  const knownVersions = new Map<string, Promise<string>>();
  const unoRuntimes = new Map<string, Promise<string | undefined>>();
  let windowsProbe: Promise<WindowsEngine[]> | undefined;
  const windowsCommand = () => process.platform === 'win32' ? localDriverSpawnSpec('windows')?.command : undefined;
  const windowsEngines = () => {
    if (process.platform !== 'win32') return Promise.resolve([]);
    return windowsProbe ??= (async (): Promise<WindowsEngine[]> => {
      const command = windowsCommand();
      if (!command) return [];
      const probe = await runOwnedCommand(options.spawn, command, ['office', 'probe'], options.temporaryRoot);
      const result: unknown = JSON.parse(probe.stdout);
      if (!Array.isArray(result)) return [];
      return result.filter((value): value is WindowsEngine => value && (value.id === 'microsoft' || value.id === 'wps')
        && ['docx', 'xlsx', 'pptx'].includes(value.family));
    })().catch(() => { windowsProbe = undefined; return []; });
  };
  const executable = async (): Promise<string | undefined> => {
    const explicit = options.command?.();
    const candidates = explicit ? [explicit] : [
      ...(process.platform === 'win32' ? ['soffice.com'] : []), 'soffice',
      ...(process.platform === 'win32' ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter((value): value is string => !!value)
        .flatMap(root => ['soffice.com', 'soffice.exe'].map(name => path.join(root, 'LibreOffice', 'program', name))) : []),
      ...(process.platform === 'darwin' ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice'] : []),
    ];
    for (const candidate of candidates) {
      const found = await resolveExecutable(candidate);
      if (found) return found;
    }
    return undefined;
  };
  const version = (key: string, load: () => Promise<string>) => {
    const previous = knownVersions.get(key);
    if (previous) return previous;
    const waiting = load().then(value => {
      if (!value) throw new Error('The installed Office engine did not report a version');
      versions.set(key, value);
      return value;
    }).catch(error => { knownVersions.delete(key); throw error; });
    knownVersions.set(key, waiting);
    return waiting;
  };
  const libreVersion = async (command: string, signal?: AbortSignal) => {
    const file = await stat(command);
    const key = JSON.stringify([command, file.size, file.mtimeMs]);
    const value = await version(key, async () => {
      const result = await runOwnedCommand(options.spawn, command, ['--version'], options.temporaryRoot, signal);
      return result.stdout.trim() || result.stderr.trim();
    });
    versions.set(command, value);
    return value;
  };
  const windowsVersion = (command: string, engine: WindowsEngine, signal?: AbortSignal) => {
    const key = engine.id + ':' + engine.family;
    const observed = versions.get(key);
    return observed ? Promise.resolve(observed) : version(key, async () => {
      const result = await runOwnedCommand(options.spawn, command, ['office', 'version', engine.id, engine.family], options.temporaryRoot, signal);
      return (JSON.parse(result.stdout) as { version: string }).version;
    });
  };
  const unoPython = (command: string, signal?: AbortSignal) => {
    const key = JSON.stringify([command, process.env.VARIN_LIBREOFFICE_PYTHON]);
    const previous = unoRuntimes.get(key);
    if (previous) return previous;
    const lookup = (async () => {
      const explicit = process.env.VARIN_LIBREOFFICE_PYTHON;
      const program = path.dirname(await realpath(command));
      const candidates = explicit ? [explicit] : [
        ...['python.exe', 'python', 'python3'].flatMap(name => [path.join(program, name), path.join(program, '..', 'Resources', name)]),
        ...(process.platform === 'linux' ? ['/usr/bin/python3'] : []), 'python3',
      ];
      for (const candidate of candidates) {
        const found = await resolveExecutable(candidate);
        if (!found) continue;
        try {
          await runOwnedCommand(options.spawn, found, ['-c', 'import uno'], options.temporaryRoot, signal);
          return found;
        } catch { signal?.throwIfAborted(); /* Another Python installation may own the UNO bridge. */ }
      }
      return undefined;
    })();
    unoRuntimes.set(key, lookup);
    void lookup.then(found => { if (!found) unoRuntimes.delete(key); }, () => unoRuntimes.delete(key));
    return lookup;
  };
  const allowsRecalculation = (preference: string, libreOffice: string | undefined, installed: { id: string; family: string }[]) =>
    !!libreOffice && (preference === 'auto' || preference === 'libreoffice')
    || installed.some(engine => engine.family === 'xlsx' && (preference === 'auto' || preference === engine.id));
  return {
    async conversionVersion(file: OfficeFileType, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const preference = await options.preferredEngine?.() ?? 'auto';
      const family = OFFICE_FAMILIES[file];
      const candidates: Promise<unknown>[] = [];
      const add = (id: string, version: Promise<string>) => candidates.push(version.then(value => [id, value], () => [id, null]));
      const helper = preference === 'libreoffice' ? undefined : windowsCommand();
      if (helper) for (const engine of await windowsEngines()) {
        if (engine.family === family && (preference === 'auto' || preference === engine.id))
          add(engine.id, windowsVersion(helper, engine, signal));
      }
      const libreOffice = preference === 'auto' || preference === 'libreoffice' ? await executable() : undefined;
      if (libreOffice) add('libreoffice', libreVersion(libreOffice, signal));
      const engines = await Promise.all(candidates);
      signal?.throwIfAborted();
      return engines.some(entry => Array.isArray(entry) && entry[1]) ? JSON.stringify([preference, engines]) : undefined;
    },
    async recalculationAvailable() {
      const preference = await options.preferredEngine?.() ?? 'auto';
      const command = preference === 'auto' || preference === 'libreoffice' ? await executable() : undefined;
      return !!command || preference !== 'libreoffice' && allowsRecalculation(preference, undefined, await windowsEngines());
    },
    async environment() {
      const require = createRequire(import.meta.url);
      const command = await executable();
      const installed = await windowsEngines();
      const preference = await options.preferredEngine?.() ?? 'auto';
      const engines = [...installed.map(engine => ({ name:engineName[engine.id], id:engine.id, family:engine.family,
        ...(versions.has(engine.id + ':' + engine.family) ? { version: versions.get(engine.id + ':' + engine.family) } : {}) })),
      ...(command ? [{ name:'LibreOffice', id:'libreoffice', command, ...(versions.has(command) ? { version: versions.get(command) } : {}) }] : [])];
      return {
        engines, preference,
        formats: { docx: { read: true, create: true, editText: true, preserveOtherParts: true },
          xlsx: { read: true, create: true, editCells: true, preserveOtherParts: true, recalculate: allowsRecalculation(preference, command, installed) },
          pptx: { read: true, create: true, editTextAndGeometry: true, preserveOtherParts: true } },
        javascript: { modules: { docx: remapAsarUnpackedPath(require.resolve('docx')), exceljs: remapAsarUnpackedPath(require.resolve('exceljs')),
          pptxgenjs: remapAsarUnpackedPath(require.resolve('pptxgenjs')), 'adm-zip': remapAsarUnpackedPath(require.resolve('adm-zip')) },
          usage: 'These are reusable module entry paths on this Host. In a JavaScript environment on this Host, load them with createRequire from node:module. File source and process permissions still belong to the selected task.' },
        rendering: engines.length ? { available: true, engine: engines[0]!.name }
          : { available: false, reason: 'Install an Office engine on this Host to convert, render and recalculate files.' },
      };
    },
    async convert(bytes: Buffer, sourceFormat: OfficeFileType, format: OfficeConversionFormat, signal?: AbortSignal, edits: readonly OfficeEngineEdit[] = []) {
      signal?.throwIfAborted();
      const archive = bytes[0] === 0x50 && bytes[1] === 0x4b ? openOfficeArchive(bytes) : undefined;
      archive?.validateAll();
      const detected = archive ? identifyOfficeArchive(archive) : identifyOfficeFile(bytes);
      if (!detected || detected === 'encrypted-office' || OFFICE_FAMILIES[detected] !== OFFICE_FAMILIES[sourceFormat])
        throw new Error('The conversion source is encrypted, unsupported, or different from its declared Office family');
      sourceFormat = detected;
      signal?.throwIfAborted();
      const command = await executable();
      const preference = await options.preferredEngine?.() ?? 'auto';
      const family = OFFICE_FAMILIES[sourceFormat];
      const recalculated = family === 'xlsx' && isOoxmlFileType(format) && OFFICE_FAMILIES[format] === 'xlsx';
      const nativeSafe = process.platform === 'win32' && (archive ? !['odt', 'ods', 'odp'].includes(detected) && !hasLiveOfficeConnections(archive) : nativeLegacyOfficeEligible(bytes, detected));
      const native = nativeSafe && preference !== 'libreoffice'
        ? (await windowsEngines()).filter(engine => engine.family === family && (preference === 'auto' || preference === engine.id)
          && (format === 'pdf' || format === 'csv' && family === 'xlsx' || Object.hasOwn(OFFICE_FAMILIES, format)
            && OFFICE_FAMILIES[format as OfficeFileType] === family)) : [];
      const helper = native.length ? windowsCommand() : undefined;
      const fallback = preference === 'auto' || preference === 'libreoffice' ? command : undefined;
      if (!helper && !fallback) throw new Error('No configured Office engine supports this conversion in the current Host session');
      const root = await mkdtemp(path.join(options.temporaryRoot, 'office-'));
      const cleanup = async () => { try { await rm(root, { recursive: true, force: true }); }
        catch { console.warn('[Office] Conversion finished; its private temporary directory could not be removed'); } };
      const state: ProcessDirectoryState = { safeToRemove: true, onLateExitConfirmed: cleanup };
      try {
        const output = path.join(root, 'output'), profile = path.join(root, 'profile');
        await mkdir(output); await mkdir(profile);
        const source = path.join(root, `source.${sourceFormat}`);
        await writeFile(source, bytes);
        const resultPath = path.join(output, `source.${format}`);
        const plan = path.join(root, 'edits.json');
        if (edits.length) await writeFile(plan, JSON.stringify(edits));
        if (helper) for (const [index, engine] of native.entries()) {
          try {
            const result = await runOwnedCommand(options.spawn, helper, ['office', 'convert', engine.id, family, source, resultPath, ...(edits.length ? [plan] : [])], root, signal, state);
            const value = JSON.parse(result.stdout) as { version: string };
            versions.set(engine.id + ':' + family, value.version);
            return { bytes: await readFile(resultPath), format, engine: { name:engineName[engine.id], version:value.version }, recalculated };
          } catch (error) {
            if (signal?.aborted || !state.safeToRemove || (!fallback && index === native.length - 1)) throw error;
            await rm(resultPath, { force: true });
          }
        }
        const libreOffice = fallback!;
        const installedVersion = await libreVersion(libreOffice, signal);
        await mkdir(path.join(profile, 'user'));
        const preserveVba = isOoxmlFileType(format) && supportsVba(format);
        const vbaSettings = preserveVba && family !== 'pptx'
          ? `<item oor:path="/org.openoffice.Office.${family === 'xlsx' ? 'Calc' : 'Writer'}/Filter/Import/VBA"><prop oor:name="Save" oor:op="fuse"><value>true</value></prop><prop oor:name="Executable" oor:op="fuse"><value>false</value></prop></item>` : '';
        await writeFile(path.join(profile, 'user', 'registrymodifications.xcu'), `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Calc/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>2</value></prop></item>
${vbaSettings}
</oor:items>`);
        // A private profile prevents conversion from attaching to or closing the user's live Office session.
        const python = edits.length ? await unoPython(libreOffice, signal) : undefined;
        if (edits.length && !python) throw new Error('LibreOffice structural edits require a Python runtime with UNO. Select the LibreOffice Python executable with VARIN_LIBREOFFICE_PYTHON.');
        const filter = libreVbaFilters[format];
        const conversion = python ? await runOwnedCommand(options.spawn, python, [
          path.join(computerDriverDir(), 'office_candidate.py'), libreOffice, profile, source, resultPath, plan,
        ], root, signal, state)
          : await runOwnedCommand(options.spawn, libreOffice, [`-env:UserInstallation=${pathToFileURL(profile).href}`,
            '--headless', '--nologo', '--nodefault', '--nofirststartwizard', '--convert-to', filter ? `${format}:${filter}` : format, '--outdir', output, source], root, signal, state);
        signal?.throwIfAborted();
        let result: Buffer;
        try { result = await readFile(resultPath); }
        catch { throw new Error(`LibreOffice produced no ${format} output. ${(conversion.stderr || conversion.stdout).trim()}`); }
        return { bytes: result, format, engine: { name: 'LibreOffice', version: installedVersion }, recalculated };
      } catch (error) { throw new OfficeRenderFailure(error, state.safeToRemove); }
      finally { if (state.safeToRemove) await cleanup(); }
    },
  };
}
export type OfficeRenderer = ReturnType<typeof createOfficeRenderer>;
