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
export const isOoxmlFileType = (format: OfficeFileType): format is OoxmlFileType => Object.hasOwn(OOXML_MAIN_TYPES, format);

export function identifyOfficeArchive(archive: ReturnType<typeof openOfficeArchive>): OoxmlFileType | 'xlsb' | 'odt' | 'ods' | 'odp' | undefined {
  if (archive.zip.getEntry('xl/workbook.bin')) return 'xlsb';
  const format = families.find(family => archive.zip.getEntry(MAIN_PART[family]));
  if (format) {
    const contentTypes = archive.zip.getEntry('[Content_Types].xml');
    if (!contentTypes) return format;
    const types = parseOfficeXml(archive.read(contentTypes).toString('utf8'));
    const main = Array.from(types.getElementsByTagName('*')).find(node =>
      node.localName === 'Override' && node.getAttribute('PartName') === '/' + MAIN_PART[format]);
    const variant = mainTypes.get((main?.getAttribute('ContentType') ?? '').toLowerCase());
    return variant && OFFICE_FAMILIES[variant] === format ? variant : format;
  }
  const mime = archive.zip.getEntry('mimetype');
  if (!mime) return undefined;
  const value = archive.read(mime).toString('utf8').trim();
  return (['odt', 'ods', 'odp'] as const).find(format => OFFICE_FILE_TYPES[format] === value);
}

export function identifyOfficeFile(bytes: Buffer): OfficeFileType | 'encrypted-office' | undefined {
  if (bytes.subarray(0, 5).toString('ascii') === '{\\rtf') return 'rtf';
  if (bytes.subarray(0, 8).equals(oleSignature)) {
    const { read: readCompound } = require('cfb') as typeof import('cfb');
    const names = new Set(readCompound(bytes, { type: 'buffer' }).FileIndex.filter(entry => entry.type === 2).map(entry => entry.name));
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
    const bytes = archive.read(entry);
    const decoder = new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8', { fatal:true });
    const xml = parseOfficeXml(decoder.decode(bytes));
    return Array.from(xml.getElementsByTagName('*')).some(node => node.localName === 'Relationship'
      && node.getAttribute('TargetMode') === 'External' && !node.getAttribute('Type')?.endsWith('/hyperlink'));
  });
}
