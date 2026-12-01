import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { OFFICE_FAMILIES, type OfficeEngineEdit, type OfficeFileType, type OfficeFormat } from '@varin/protocol';
import type { ManagedSpawn } from '../process/types.js';
import { executableExists, runOwnedCommand, type ProcessDirectoryState } from '../process/run-command.js';
import { openOfficeArchive } from './archive-budget.js';
import { computerDriverDir, localDriverSpawnSpec } from '../computer/driver-host.js';
import { hasLiveOfficeConnections, identifyOfficeArchive, identifyOfficeFile } from './formats.js';

const exportFormats = ['docx', 'xlsx', 'pptx', 'pdf', 'csv', 'doc', 'xls', 'ppt', 'odt', 'ods', 'odp', 'rtf', 'xlsb'] as const;
export type OfficeExportFormat = typeof exportFormats[number];
export const isOfficeExportFormat = (format: unknown): format is OfficeExportFormat => exportFormats.includes(format as OfficeExportFormat);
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
      'soffice',
      ...(process.platform === 'win32' ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter((value): value is string => !!value)
        .map(root => path.join(root, 'LibreOffice', 'program', 'soffice.exe')) : []),
      ...(process.platform === 'darwin' ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice'] : []),
    ];
    for (const candidate of candidates) if (await executableExists(candidate)) return candidate;
    return undefined;
  };
  const allowsRecalculation = (preference: string, libreOffice: string | undefined, installed: { id: string; family: string }[]) =>
    !!libreOffice && (preference === 'auto' || preference === 'libreoffice')
    || installed.some(engine => engine.family === 'xlsx' && (preference === 'auto' || preference === engine.id));
  return {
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
        javascript: { modules: { docx: require.resolve('docx'), exceljs: require.resolve('exceljs'),
          pptxgenjs: require.resolve('pptxgenjs'), 'adm-zip': require.resolve('adm-zip') },
          usage: 'These are reusable module entry paths on this Host. In a JavaScript environment on this Host, load them with createRequire from node:module. File source and process permissions still belong to the selected task.' },
        rendering: engines.length ? { available: true, engine: engines[0]!.name }
          : { available: false, reason: 'Install an Office engine on this Host to convert, render and recalculate files.' },
      };
    },
    async convert(bytes: Buffer, sourceFormat: OfficeFileType, format: OfficeExportFormat, signal?: AbortSignal, edits: readonly OfficeEngineEdit[] = []) {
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
      const nativeSafe = process.platform === 'win32' && archive && !hasLiveOfficeConnections(archive);
      const native = nativeSafe && preference !== 'libreoffice'
        ? (await windowsEngines()).find(engine => engine.family === family && (preference === 'auto' || preference === engine.id)
          && (format === 'pdf' || format === 'csv' && family === 'xlsx' || Object.hasOwn(OFFICE_FAMILIES, format)
            && OFFICE_FAMILIES[format as OfficeFileType] === family)) : undefined;
      const helper = native ? windowsCommand() : undefined;
      if (!helper && (!command || preference !== 'auto' && preference !== 'libreoffice')) throw new Error('No configured Office engine supports this conversion in the current Host session');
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
        if (native && helper) {
          const result = await runOwnedCommand(options.spawn, helper, ['office', 'convert', native.id, family, source, resultPath, ...(edits.length ? [plan] : [])], root, signal, state);
          const value = JSON.parse(result.stdout) as { version: string };
          versions.set(native.id + ':' + family, value.version);
          return { bytes: await readFile(resultPath), format, engine: { name:engineName[native.id], version:value.version },
            recalculated:family === 'xlsx' && format === 'xlsx' };
        }
        const libreOffice = command!;
        let version = versions.get(libreOffice);
        if (version === undefined) {
          const result = await runOwnedCommand(options.spawn, libreOffice, ['--version'], root, signal, state);
          version = result.stdout.trim() || result.stderr.trim();
          versions.set(libreOffice, version);
        }
        await mkdir(path.join(profile, 'user'));
        await writeFile(path.join(profile, 'user', 'registrymodifications.xcu'), `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
<item oor:path="/org.openoffice.Office.Common/Security/Scripting"><prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>
<item oor:path="/org.openoffice.Office.Calc/Content/Update"><prop oor:name="Link" oor:op="fuse"><value>2</value></prop></item>
</oor:items>`);
        // A private profile prevents conversion from attaching to or closing the user's live Office session.
        if (edits.length && process.platform !== 'linux') throw new Error('These edits need Microsoft Office, WPS Office or LibreOffice with Python UNO on Linux');
        const conversion = edits.length ? await runOwnedCommand(options.spawn, 'python3', [
          path.join(computerDriverDir(), 'linux', 'office_candidate.py'), libreOffice, profile, source, resultPath, plan,
        ], root, signal, state)
          : await runOwnedCommand(options.spawn, libreOffice, [`-env:UserInstallation=${pathToFileURL(profile).href}`,
            '--headless', '--nologo', '--nodefault', '--nofirststartwizard', '--convert-to', format, '--outdir', output, source], root, signal, state);
        signal?.throwIfAborted();
        let result: Buffer;
        try { result = await readFile(resultPath); }
        catch { throw new Error(`LibreOffice produced no ${format} output. ${(conversion.stderr || conversion.stdout).trim()}`); }
        return { bytes: result, format, engine: { name: 'LibreOffice', version },
          recalculated: family === 'xlsx' && format === 'xlsx' };
      } catch (error) { throw new OfficeRenderFailure(error, state.safeToRemove); }
      finally { if (state.safeToRemove) await cleanup(); }
    },
  };
}
export type OfficeRenderer = ReturnType<typeof createOfficeRenderer>;
