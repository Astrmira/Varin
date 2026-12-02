import { createRequire } from 'node:module';
import { OFFICE_FAMILIES, OFFICE_FILE_TYPES, type OfficeFileType, type OfficeFormat } from '@varin/protocol';
import { openOfficeArchive } from './archive-budget.js';
import { parseOfficeXml } from './xml.js';

const require = createRequire(import.meta.url);

export const MAIN_PART: Record<OfficeFormat, string> = {
  docx: 'word/document.xml', xlsx: 'xl/workbook.xml', pptx: 'ppt/presentation.xml',
};
export const OOXML_MAIN_TYPES = {
  docx: OFFICE_FILE_TYPES.docx + '.main+xml',
  docm: 'application/vnd.ms-word.document.macroEnabled.main+xml',
  dotx: OFFICE_FILE_TYPES.dotx + '.main+xml',
  dotm: 'application/vnd.ms-word.template.macroEnabledTemplate.main+xml',
  xlsx: OFFICE_FILE_TYPES.xlsx + '.main+xml',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.main+xml',
  xltx: OFFICE_FILE_TYPES.xltx + '.main+xml',
  xltm: 'application/vnd.ms-excel.template.macroEnabled.main+xml',
  pptx: OFFICE_FILE_TYPES.pptx + '.main+xml',
  pptm: 'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml',
  potx: OFFICE_FILE_TYPES.potx + '.main+xml',
  potm: 'application/vnd.ms-powerpoint.template.macroEnabled.main+xml',
  ppsx: OFFICE_FILE_TYPES.ppsx + '.main+xml',
} as const;
export type OoxmlFileType = keyof typeof OOXML_MAIN_TYPES;
const mainTypes = new Map(Object.entries(OOXML_MAIN_TYPES).map(([format, mime]) => [mime.toLowerCase(), format as OoxmlFileType]));
const families = Object.keys(MAIN_PART) as OfficeFormat[];
const oleSignature = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const compound = (bytes: Buffer) => (require('cfb') as typeof import('cfb')).read(bytes, { type: 'buffer' });
const parsePackageXml = (bytes: Buffer) => {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  return parseOfficeXml(new TextDecoder(encoding, { fatal:true }).decode(bytes));
};
export const isOoxmlFileType = (format: unknown): format is OoxmlFileType => typeof format === 'string' && Object.hasOwn(OOXML_MAIN_TYPES, format);
export const supportsVba = (format: OoxmlFileType): boolean => format.endsWith('m');

const rootOfficeStream = (file: ReturnType<typeof compound>, name: string) => {
  const index = file.FullPaths.indexOf(file.FullPaths[0] + name);
  const content = file.FileIndex[index]?.content;
  return content ? Buffer.from(content) : undefined;
};

function inspectPowerPointRecords(bytes: Buffer, allow: (type: number, offset: number, length: number) => boolean): boolean {
  const containers = [bytes.length];
  let offset = 0;
  while (containers.length) {
    const limit = containers.at(-1)!;
    if (offset === limit) { containers.pop(); continue; }
    if (offset + 8 > limit) return false;
    const start = offset + 8;
    const length = bytes.readUInt32LE(offset + 4);
    const end = start + length;
    if (end > limit || !allow(bytes.readUInt16LE(offset + 2), start, length)) return false;
    if ((bytes[offset]! & 0x0f) === 0x0f) { containers.push(end); offset = start; } else offset = end;
  }
  return true;
}

export const legacyVbaFormat = (format: OfficeFileType) =>
  format === 'doc' ? 'docm' : format === 'xls' || format === 'xlsb' ? 'xlsm' : format === 'ppt' ? 'pptm' : undefined;

export function legacyOfficeHasVba(bytes: Buffer, format: OfficeFileType): boolean {
  if (format === 'xlsb') {
    const archive = openOfficeArchive(bytes);
    const entry = archive.zip.getEntry('xl/_rels/workbook.bin.rels');
    if (!entry) return false;
    const relationships = parsePackageXml(archive.read(entry));
    return Array.from(relationships.getElementsByTagName('*')).some(node => node.localName === 'Relationship'
      && /\/vbaProject$/i.test(node.getAttribute('Type') ?? '') && node.getAttribute('TargetMode') !== 'External');
  }
  if (format !== 'doc' && format !== 'xls' && format !== 'ppt') return false;
  const file = compound(bytes);
  if (format === 'ppt') {
    const presentation = rootOfficeStream(file, 'PowerPoint Document');
    if (!presentation) return false;
    let hasVba = false;
    inspectPowerPointRecords(presentation, (type, offset, length) => {
      if (type === 0x0400 && length === 12) hasVba = presentation.readUInt32LE(offset + 4) === 1; // VBAInfoAtom.fHasMacros
      return true;
    });
    return hasVba;
  }
  const storage = format === 'doc' ? 'macros/' : '_vba_project_cur/';
  const expectedPath = file.FullPaths[0]!.toLowerCase() + storage;
  return file.FullPaths.some((name, index) => file.FileIndex[index]?.type === 1 && name.toLowerCase() === expectedPath);
}

export function isVbaProject(bytes: Buffer): boolean {
  if (!bytes.subarray(0, 8).equals(oleSignature)) return false;
  try {
    const { FileIndex, FullPaths } = compound(bytes);
    const root = FullPaths[0]!.toLowerCase();
    const streams = new Set(FullPaths.filter((_, index) => FileIndex[index]?.type === 2 && FileIndex[index]!.size > 0)
      .map(name => name.toLowerCase()));
    return streams.has(root + 'project') && streams.has(root + 'vba/dir');
  } catch {
    return false;
  }
}

export function identifyOfficeArchive(archive: ReturnType<typeof openOfficeArchive>, requireMainContentType = false): OoxmlFileType | 'xlsb' | 'odt' | 'ods' | 'odp' | undefined {
  if (archive.zip.getEntry('xl/workbook.bin')) return 'xlsb';
  const format = families.find(family => archive.zip.getEntry(MAIN_PART[family]));
  if (format) {
    const contentTypes = archive.zip.getEntry('[Content_Types].xml');
    if (!contentTypes) return requireMainContentType ? undefined : format;
    const types = parsePackageXml(archive.read(contentTypes));
    const main = Array.from(types.getElementsByTagName('*')).find(node =>
      node.localName === 'Override' && node.getAttribute('PartName') === '/' + MAIN_PART[format]);
    const variant = mainTypes.get((main?.getAttribute('ContentType') ?? '').toLowerCase());
    return variant && OFFICE_FAMILIES[variant] === format ? variant : requireMainContentType ? undefined : format;
  }
  const mime = archive.zip.getEntry('mimetype');
  if (!mime) return undefined;
  const value = archive.read(mime).toString('utf8').trim();
  return (['odt', 'ods', 'odp'] as const).find(format => OFFICE_FILE_TYPES[format] === value);
}

export function identifyOfficeFile(bytes: Buffer): OfficeFileType | 'encrypted-office' | undefined {
  if (bytes.subarray(0, 5).toString('ascii') === '{\\rtf') return 'rtf';
  if (bytes.subarray(0, 8).equals(oleSignature)) {
    const names = new Set(compound(bytes).FileIndex.filter(entry => entry.type === 2).map(entry => entry.name));
    if (names.has('EncryptionInfo') && names.has('EncryptedPackage')) return 'encrypted-office';
    if (names.has('WordDocument')) return 'doc';
    if (names.has('Workbook') || names.has('Book')) return 'xls';
    if (names.has('PowerPoint Document')) return 'ppt';
    return undefined;
  }
  return bytes[0] === 0x50 && bytes[1] === 0x4b ? identifyOfficeArchive(openOfficeArchive(bytes)) : undefined;
}

export function sniffOfficeMime(bytes: Buffer): string | undefined {
  try {
    const format = identifyOfficeFile(bytes);
    return format && format !== 'encrypted-office' ? OFFICE_FILE_TYPES[format] : undefined;
  } catch {
    // A metadata probe must still let the ordinary file owner return an opaque binary file.
    return undefined;
  }
}

export function hasLiveOfficeConnections(archive: ReturnType<typeof openOfficeArchive>): boolean {
  return archive.zip.getEntries().some(entry => {
    if (/\/(?:macrosheets|externalLinks|queryTables|connections\.xml)(?:\/|$)/i.test(entry.entryName)) return true;
    if (!entry.entryName.endsWith('.rels')) return false;
    const xml = parsePackageXml(archive.read(entry));
    return Array.from(xml.getElementsByTagName('*')).some(node => {
      if (node.localName !== 'Relationship') return false;
      const type = node.getAttribute('Type') ?? '';
      return /\/(?:xl(?:Intl)?Macrosheet|control|activeXControl)$/i.test(type)
        || node.getAttribute('TargetMode') === 'External' && !type.endsWith('/hyperlink');
    });
  });
}

/** Office AutomationSecurity excludes Excel 4 macro sheets. Inspect legacy inputs
 * before admitting them to a live desktop; cases with active links go to the isolated engine. */
export function nativeLegacyOfficeEligible(bytes: Buffer, format: OfficeFileType): boolean {
  if (format === 'rtf') return !/\\(?:fldinst|template|object)\b/i.test(bytes.toString('latin1'));
  if (format !== 'xls' && format !== 'ppt' && format !== 'doc') return false;
  const file = compound(bytes);
  const stream = (name: string) => rootOfficeStream(file, name);
  if (format === 'xls') {
    const data = stream('Workbook') ?? stream('Book');
    if (!data || data.length < 8 || data.readUInt16LE(0) !== 0x0809 || data.readUInt16LE(4) !== 0x0600) return false;
    let offset = 0;
    while (offset + 4 <= data.length) {
      const kind = data.readUInt16LE(offset), size = data.readUInt16LE(offset + 2), body = offset + 4;
      offset = body + size;
      if (offset > data.length || kind === 0x002f || kind === 0x01ad || kind === 0x0803) return false;
      if (kind === 0x085 && (size < 6 || data[body + 5] === 1)) return false;
      if (kind === 0x0809 && (size < 4 || data.readUInt16LE(body + 2) === 0x0040)) return false;
      if (kind === 0x01ae && (size < 4 || data.readUInt16LE(body + 2) !== 0x0401)) return false;
      if (kind === 0 && size === 0) return data.subarray(body).every(byte => byte === 0);
    }
    return offset === data.length;
  }
  if (format === 'ppt') {
    const data = stream('PowerPoint Document');
    if (!data || !stream('Current User') || stream('EncryptedSummary')) return false;
    const linked = new Set([0x0fce, 0x0fd1, 0x1005, 0x1006, 0x1007, 0x100d, 0x100e, 0x1010, 0x2f14]);
    return inspectPowerPointRecords(data, type => !linked.has(type));
  }
  const document = stream('WordDocument');
  if (!document || document.length < 34 || document.readUInt16LE(0) !== 0xa5ec) return false;
  const flags = document.readUInt16LE(10);
  if (flags & 0x8100) return false; // Encryption or obfuscation.
  const table = stream(flags & 0x0200 ? '1Table' : '0Table');
  if (!table) return false;
  const fibLongs = 34 + 2 * document.readUInt16LE(32);
  if (fibLongs + 2 > document.length) return false;
  const fibOffsets = fibLongs + 2 + 4 * document.readUInt16LE(fibLongs);
  const associatedStrings = fibOffsets + 2 + 32 * 8;
  if (associatedStrings + 8 > document.length || document.readUInt16LE(fibOffsets) <= 32) return false;
  const start = document.readUInt32LE(associatedStrings), size = document.readUInt32LE(associatedStrings + 4);
  if (size < 10 || start + size > table.length || table.readUInt16LE(start) !== 0xffff || table.readUInt16LE(start + 4) !== 0) return false;
  const chars = table.readUInt16LE(start + 6), template = start + 8 + (chars === 0xffff ? 0 : chars * 2);
  if (template + 2 > start + size) return false;
  return [0, 0xffff].includes(table.readUInt16LE(template)); // Default local template only.
}
