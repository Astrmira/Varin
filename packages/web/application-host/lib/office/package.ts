/** Local edits keep every unmodified OOXML part, relationship and embedded object. */
import AdmZip from 'adm-zip';
import { parseOfficeXml, serializeOfficeXml, type XmlDocument as Document, type XmlElement as Element, type XmlNode as Node } from './xml.js';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';
import { OFFICE_FAMILIES, type OfficeEdit, type OfficeFormat, type OfficeObject, type OfficeReadRequest, type OfficeReadResult, type OfficeSection } from '@varin/protocol';
import { openOfficeArchive, type OfficeArchiveLimits } from './archive-budget.js';
import { identifyOfficeArchive, isOoxmlFileType, MAIN_PART, OOXML_MAIN_TYPES, type OoxmlFileType } from './formats.js';
import { wordNumberLabels } from './word-numbering.js';
import { addressOf, coordinates, translateFormula, worksheetRange } from './worksheet-address.js';
import { applyWordRevision, markWordComment, resolveWordRevisions, wordAttr, wordElement, wordRun, wordSelection } from './word-edit.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const W14 = 'http://schemas.microsoft.com/office/word/2010/wordml';
const S = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const builtinNumberFormats = createRequire(import.meta.url)('exceljs/lib/xlsx/defaultnumformats.js') as Record<string, { f?: string } & Record<string, string>>;
const { format: formatNumber } = createRequire(import.meta.url)('ssf') as typeof import('ssf');
const all = (node: Document | Element, name: string): Element[] => Array.from(node.getElementsByTagName('*')).filter(value => value.localName === name);
const children = (node: Node, name: string): Element[] => Array.from(node.childNodes).filter((value): value is Element => value.nodeType === 1 && (value as Element).localName === name);
const first = (node: Document | Element, name: string): Element | undefined => all(node, name)[0];
const attr = (node: Element | undefined, name: string): string => node?.getAttribute(name) || node?.getAttribute(`w:${name}`) || '';
const value = (node: Document | Element, name: string): string => attr(first(node, name), 'val');
const leaves = (node: Element): Element[] => all(node, 't').filter(value => {
  for (let parent = value.parentNode; parent && parent !== node; parent = parent.parentNode) if ((parent as Element).localName === 'del') return false;
  return true;
});
const text = (node: Element): string => leaves(node).map(value => value.textContent ?? '').join('');
const revision = (bytes: Uint8Array) => `sha256-${createHash('sha256').update(bytes).digest('hex')}`;

export class OfficePackage {
  readonly format: OfficeFormat;
  readonly fileType: OoxmlFileType;
  readonly revision: string;
  private readonly zip: AdmZip;
  private readonly archive: ReturnType<typeof openOfficeArchive>;
  private readonly documents = new Map<string, Document>();
  private readonly changed = new Set<string>();
  private readonly targets = new Map<string, { part: string; element: Element }>();
  private readonly notices = new Set<string>();
  private readonly anchors = new WeakMap<Element, string>();
  private readonly inserted: Element[] = [];

  constructor(bytes: Uint8Array, limits?: Partial<OfficeArchiveLimits>) {
    this.revision = revision(bytes);
    this.archive = openOfficeArchive(bytes, limits);
    this.zip = this.archive.zip;
    const fileType = identifyOfficeArchive(this.archive);
    if (!fileType || !isOoxmlFileType(fileType)) throw new Error('An editable OOXML document is required');
    this.fileType = fileType;
    this.format = OFFICE_FAMILIES[fileType];
  }
  private xml(part: string): Document {
    const saved = this.documents.get(part);
    if (saved) return saved;
    const entry = this.zip.getEntry(part);
    if (!entry) throw new Error(`The document is missing its ${part} part`);
    let error: string | undefined;
    const bytes = this.archive.read(entry);
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    const source = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    let document: Document;
    try {
      document = parseOfficeXml(source, { onError(level, message) { if (level !== 'warning') error = message; } });
    } catch (cause) {
      throw new Error(`Cannot parse document part ${part}: ${error ?? (cause instanceof Error ? cause.message : String(cause))}`, { cause });
    }
    if (error || !document.documentElement) throw new Error(`Cannot parse document part ${part}: ${error ?? 'missing document element'}`);
    this.documents.set(part, document);
    return document;
  }
  private relationships(part: string): { id: string; type: string; target: string; external: boolean }[] {
    const rels = `${path.posix.dirname(part)}/_rels/${path.posix.basename(part)}.rels`;
    if (!this.zip.getEntry(rels) && !this.documents.has(rels)) return [];
    return all(this.xml(rels), 'Relationship').map(element => {
      const external = element.getAttribute('TargetMode') === 'External';
      const raw = element.getAttribute('Target') ?? '';
      const target = external ? raw : raw.startsWith('/') ? raw.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(part), raw));
      if (!external && (target.startsWith('../') || target.includes('\\'))) throw new Error(`Invalid package relationship in ${rels}`);
      return { id: element.getAttribute('Id') ?? '', type: (element.getAttribute('Type') ?? '').split('/').at(-1) ?? '', target, external };
    });
  }
  sections(): OfficeSection[] {
    if (this.format === 'docx') return [
      { id: 'word/document.xml', name: 'Document', kind: 'document' },
      ...this.zip.getEntries().filter(entry => /^word\/(header\d+|footer\d+|comments|footnotes|endnotes)\.xml$/.test(entry.entryName)).map(entry => ({
        id: entry.entryName, name: path.posix.basename(entry.entryName, '.xml'),
        kind: entry.entryName.includes('/header') ? 'header' as const : entry.entryName.includes('/footer') ? 'footer' as const
          : path.posix.basename(entry.entryName, '.xml') as 'comments' | 'footnotes' | 'endnotes',
      })).filter(section => section.kind !== 'footnotes' && section.kind !== 'endnotes'
        || all(this.xml(section.id), section.kind.slice(0, -1)).some(note => !['separator', 'continuationSeparator'].includes(attr(note, 'type')))),
    ];
    const part = this.format === 'xlsx' ? 'xl/workbook.xml' : 'ppt/presentation.xml';
    const relationships = this.relationships(part);
    return all(this.xml(part), this.format === 'xlsx' ? 'sheet' : 'sldId').map((element, index) => {
      const id = element.getAttributeNS(R, 'id') || element.getAttribute('r:id');
      const target = relationships.find(rel => rel.id === id && !rel.external)?.target;
      if (!target) throw new Error(`The document is missing the relationship for ${id}`);
      return { id: target, name: this.format === 'xlsx' ? element.getAttribute('name') ?? `Sheet ${index + 1}` : `Slide ${index + 1}`,
        kind: this.format === 'xlsx' ? 'worksheet' : 'slide' };
    });
  }
  features(): string[] {
    const names = this.zip.getEntries().map(entry => entry.entryName);
    const features = new Set<string>();
    for (const [pattern, label] of [
      [/vbaProject\.bin$/i, 'macros'], [/(^|\/)_xmlsignatures\//i, 'digital signatures'], [/\/comments[^/]*\.xml$/i, 'comments'],
      [/\/externalLinks\//i, 'external links'], [/\/embeddings\//i, 'embedded objects'],
    ] as const) if (names.some(name => pattern.test(name))) features.add(label);
    const main = this.xml(MAIN_PART[this.format]);
    if (this.format === 'docx') {
      if (first(main, 'ins') || first(main, 'del')) features.add('tracked changes');
      if (this.zip.getEntry('word/settings.xml') && first(this.xml('word/settings.xml'), 'documentProtection')) features.add('protection');
    }
    if (this.format === 'xlsx') {
      if (first(main, 'workbookProtection') || this.sections().some(section => !!first(this.xml(section.id), 'sheetProtection'))) features.add('protection');
      if (all(main, 'sheet').some(sheet => ['hidden', 'veryHidden'].includes(attr(sheet, 'state')))) features.add('hidden sheets');
    }
    return [...features];
  }
  mediaFingerprint(part: string): string | undefined {
    const entry = this.zip.getEntry(part);
    return entry ? revision(this.archive.read(entry)).slice(7, 19) : undefined;
  }
  sectionDetails(section: OfficeSection): Record<string, unknown> {
    const doc = this.xml(section.id);
    if (section.kind === 'worksheet') {
      const pane = first(doc, 'pane');
      return { usedRange: attr(first(doc, 'dimension'), 'ref'), rows: all(doc, 'row').length,
        tables: this.relationships(section.id).filter(rel => rel.type === 'table' && !rel.external).map(rel => {
          const table = this.xml(rel.target).documentElement;
          return { name: attr(table, 'displayName'), range: attr(table, 'ref') };
        }),
        merged: all(doc, 'mergeCell').map(element => attr(element, 'ref')),
        hiddenRows: all(doc, 'row').filter(row => attr(row, 'hidden') === '1').map(row => attr(row, 'r')),
        hiddenColumns: all(doc, 'col').filter(col => attr(col, 'hidden') === '1').map(col => [attr(col, 'min'), attr(col, 'max')].join(':')),
        ...(pane ? { frozenAt: attr(pane, 'topLeftCell') } : {}) };
    }
    if (section.kind === 'slide') {
      const layout = this.relationships(section.id).find(rel => rel.type === 'slideLayout' && !rel.external);
      const layoutDoc = layout ? this.xml(layout.target) : undefined;
      return { layout: layoutDoc && (attr(first(layoutDoc, 'cSld'), 'name') || attr(layoutDoc.documentElement, 'type')) };
    }
    return { paragraphs: all(doc, 'p').length, tables: all(doc, 'tbl').length };
  }
  private register(part: string, kind: string, key: string | number, element: Element, stable?: string): string {
    const id = `${part}#${kind}:${key}`;
    const anchor = `${path.posix.basename(part, '.xml')}:${kind}${stable ? '~' + stable : ':' + key}`;
    const target = { part, element };
    this.targets.set(id, target);
    this.targets.set(anchor, target);
    this.anchors.set(element, anchor);
    return id;
  }
  private paragraphs(part: string): OfficeObject[] {
    const paragraphs = all(this.xml(part), 'p');
    const ids = paragraphs.map(element => element.getAttributeNS(W14, 'paraId') || '');
    const counts = new Map<string, number>();
    for (const id of ids) if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    const numbering = wordNumberLabels(this.zip.getEntry('word/numbering.xml') ? this.xml('word/numbering.xml') : undefined);
    return paragraphs.map((element, index) => ({
      id: this.register(part, 'p', index + 1, element, counts.get(ids[index]!) === 1 ? ids[index] : undefined),
      anchor: this.anchors.get(element)!, kind: 'paragraph', text: text(element),
      style: { style: value(element, 'pStyle'), numbering: value(element, 'numId'), level: value(element, 'ilvl'),
        numberLabel: numbering(element),
        revisions: ['ins', 'del'].flatMap(kind => all(element, kind).map(revision => ({
          kind, author: attr(revision, 'author'),
          text: all(revision, kind === 'del' ? 'delText' : 't').map(node => node.textContent ?? '').join(''),
        }))),
        comments: all(element, 'commentReference').map(comment => attr(comment, 'id')),
        runs: all(element, 'r').map(run => ({ text: text(run), bold: !!first(run, 'b') && !['0', 'false', 'off'].includes(value(run, 'b')),
          italic: !!first(run, 'i') && !['0', 'false', 'off'].includes(value(run, 'i')), font: attr(first(run, 'rFonts'), 'ascii'),
          ...(value(run, 'sz') ? { sizePoints: Number(value(run, 'sz')) / 2 } : {}), color: value(run, 'color'), highlight:value(run, 'highlight') })) },
    }));
  }
  private objects(part: string): OfficeObject[] {
    if (this.format === 'xlsx') return this.cells(part);
    if (this.format === 'docx') {
      const paragraphs = this.paragraphs(part);
      const byElement = new Map(paragraphs.map(object => [this.targets.get(object.id)!.element, object.anchor!]));
      const tables: OfficeObject[] = all(this.xml(part), 'tbl').map((element, index) => ({
        id: this.register(part, 'table', index + 1, element), kind: 'table',
        rows: children(element, 'tr').map(row => ({ cells: children(row, 'tc').map(cell => ({
          text: all(cell, 'p').map(text).join('\n'), objectIds: all(cell, 'p').map(p => byElement.get(p)!).filter(Boolean),
          ...(value(cell, 'gridSpan') ? { columnSpan: Number(value(cell, 'gridSpan')) } : {}),
          ...(first(cell, 'vMerge') ? { verticalMerge: value(cell, 'vMerge') || 'continue' } : {}),
        })) })),
      }));
      const comments: OfficeObject[] = all(this.xml(part), 'comment').map((element, index) => ({ id: this.register(part, 'comment', index + 1, element), kind: 'comment', text: text(element),
        style: { author: attr(element, 'author'), date: attr(element, 'date'), commentId: attr(element, 'id') } }));
      const pictures: OfficeObject[] = all(this.xml(part), 'drawing').flatMap((element, index) => {
        const properties = first(element, 'docPr'), id = attr(properties, 'id');
        const reference = first(element, 'blip')?.getAttributeNS(R, 'embed');
        const image = reference && this.relationships(part).find(rel => rel.id === reference && !rel.external && rel.type === 'image');
        return image ? [{ id: this.register(part, 'picture', index + 1, element, id || undefined),
          kind:'picture' as const, style:{ name: attr(properties, 'name'), alt: attr(properties, 'descr') },
          references:[{kind:'image',target:image.target}] }] : [];
      });
      const entries = new Map([...paragraphs, ...tables, ...comments, ...pictures].map(object => [this.targets.get(object.id)!.element, object]));
      return Array.from(this.xml(part).getElementsByTagName('*')).flatMap(element => {
        const entry = entries.get(element); if (!entry) return [];
        if (comments.length && entry.kind === 'paragraph') return [];
        for (let parent = element.parentNode; parent; parent = parent.parentNode) {
          if (parent.localName === 'tbl') return [];
          if (['footnote','endnote'].includes(parent.localName) && ['separator','continuationSeparator'].includes(attr(parent, 'type'))) return [];
        }
        return [entry];
      });
    }
    const relationships = this.relationships(part);
    const paragraphIds = new Map(all(this.xml(part), 'p').map((p, index) => [p, this.register(part, 'p', index + 1, p)]));
    const shapes = all(this.xml(part), 'spTree').flatMap(tree => Array.from(tree.childNodes).filter((node): node is Element => node.nodeType === 1 && ['sp', 'pic', 'graphicFrame', 'grpSp', 'cxnSp'].includes((node as Element).localName)));
    const ordered = [...new Set(shapes.flatMap(shape => [shape, ...all(shape, 'sp'), ...all(shape, 'pic'), ...all(shape, 'graphicFrame')]))];
    const shapeCounts = new Map<string, number>();
    for (const shape of ordered) {
      const id = attr(first(shape, 'cNvPr'), 'id');
      if (id) shapeCounts.set(id, (shapeCounts.get(id) ?? 0) + 1);
    }
    const objects: OfficeObject[] = ordered.map((element, index) => {
      const properties = first(element, 'cNvPr');
      const stable = attr(properties, 'id');
      const unique = shapeCounts.get(stable) === 1;
      const id = this.register(part, 'shape', unique ? stable : index + 1, element, unique ? stable : undefined);
      const transform = first(element, 'xfrm');
      const off = transform && first(transform, 'off'), ext = transform && first(transform, 'ext');
      const references = all(element, 'blip').map(ref => ref.getAttributeNS(R, 'embed') || ref.getAttribute('r:embed'))
        .concat(all(element, 'chart').map(ref => ref.getAttributeNS(R, 'id') || ref.getAttribute('r:id')))
        .map(id => relationships.find(rel => rel.id === id)).filter((rel): rel is NonNullable<typeof rel> => !!rel)
        .map(rel => ({ kind: rel.type, target: rel.target, ...(rel.external ? { external: true } : {}) }));
      const chartReference = references.find(reference => reference.kind === 'chart' && !reference.external);
      const table = first(element, 'tbl');
      let chart: OfficeObject['chart'];
      if (chartReference) try { chart = this.chart(chartReference.target); } catch (error) { this.notices.add(`Chart ${chartReference.target}: ${error instanceof Error ? error.message : String(error)}`); }
      return { id, anchor: this.anchors.get(element)!, kind: element.localName === 'pic' ? 'picture' : first(element, 'chart') ? 'chart' : first(element, 'tbl') ? 'table' : 'shape', text: all(element, 'p').map(text).join('\n'),
        style: { name: attr(properties, 'name'), alt: attr(properties, 'descr'), placeholder: attr(first(element, 'ph'), 'type'), paragraphs: all(element, 'p').map(p => ({ id: paragraphIds.get(p)!, text: text(p), level: attr(first(p, 'pPr'), 'lvl'),
          runs: all(p, 'r').map(run => ({ text: text(run), font: attr(first(run, 'latin'), 'typeface'), ...(attr(first(run, 'rPr'), 'sz') ? { sizePoints: Number(attr(first(run, 'rPr'), 'sz')) / 100 } : {}) })) })) },
        ...(off && ext ? { geometry: { x: Number(off.getAttribute('x')) / 914400, y: Number(off.getAttribute('y')) / 914400,
          width: Number(ext.getAttribute('cx')) / 914400, height: Number(ext.getAttribute('cy')) / 914400, unit: 'inch' as const, space: element.parentNode?.localName === 'grpSp' ? 'group' as const : 'slide' as const } } : {}),
        ...(chart ? { chart } : {}),
        ...(table ? { rows: children(table, 'tr').map(row => ({ cells: children(row, 'tc').map(cell => ({
          text: all(cell, 'p').map(text).join('\n'), objectIds: [],
        })) })) } : {}),
        ...(references.length ? { references } : {}),
      };
    });
    const notes = relationships.find(rel => rel.type === 'notesSlide' && !rel.external);
    if (notes) for (const [index, element] of all(this.xml(notes.target), 'sp').entries()) {
      const placeholder = first(element, 'ph');
      if (placeholder && placeholder.getAttribute('type') !== 'body') continue;
      objects.push({ id: this.register(notes.target, 'notes', index + 1, element, attr(first(element, 'cNvPr'), 'id') || undefined),
        kind: 'notes', text: all(element, 'p').map(text).join('\n') });
    }
    return objects;
  }
  private chart(part: string): NonNullable<OfficeObject['chart']> {
    const document = this.xml(part), plot = first(document, 'plotArea');
    const kind = plot && Array.from(plot.childNodes).find((node): node is Element => node.nodeType === 1 && (node as Element).localName.endsWith('Chart'))?.localName;
    const points = (node?: Element) => node ? all(node, 'pt').sort((a, b) => Number(a.getAttribute('idx')) - Number(b.getAttribute('idx'))).map(point => first(point, 'v')?.textContent ?? '') : [];
    return { ...(kind ? { type: kind } : {}), series: all(document, 'ser').map(series => ({
      name: first(first(series, 'tx') ?? series, 'v')?.textContent ?? '',
      categories: points(first(series, 'cat') ?? first(series, 'xVal')),
      values: points(first(series, 'val') ?? first(series, 'yVal')).map(value => value.trim() && Number.isFinite(Number(value)) ? Number(value) : null),
      formulas: all(series, 'f').map(formula => formula.textContent ?? ''),
    })) };
  }
  private cells(part: string): OfficeObject[] {
    const strings = this.zip.getEntry('xl/sharedStrings.xml') ? all(this.xml('xl/sharedStrings.xml'), 'si').map(text) : [];
    const styles = this.zip.getEntry('xl/styles.xml') ? this.xml('xl/styles.xml') : undefined;
    const xfs = styles && first(styles, 'cellXfs');
    const cellFormats = xfs ? children(xfs, 'xf') : [];
    const date1904 = ['1', 'true'].includes(attr(first(this.xml('xl/workbook.xml'), 'workbookPr'), 'date1904'));
    const formats = new Map(styles ? all(styles, 'numFmt').map(element => [element.getAttribute('numFmtId'), element.getAttribute('formatCode')]) : []);
    return all(this.xml(part), 'c').map(element => {
      const address = element.getAttribute('r') ?? '';
      const type = element.getAttribute('t') ?? '';
      const raw = first(element, 'v')?.textContent ?? '';
      const stored = type === 's' ? strings[Number(raw)] ?? '' : type === 'inlineStr' ? text(element) : type === 'b' ? raw === '1' : ['str', 'e', 'd'].includes(type) ? raw : raw === '' ? null : Number.isFinite(Number(raw)) ? Number(raw) : raw;
      const formula = first(element, 'f');
      const xf = cellFormats[Number(element.getAttribute('s') || 0)];
      const numberFormatId = xf?.getAttribute('numFmtId') ?? '0';
      const numberFormat = formats.get(numberFormatId) ?? builtinNumberFormats[numberFormatId]?.f;
      let displayValue = stored === null ? '' : String(stored);
      if (typeof stored === 'number' && numberFormat) {
        try { displayValue = formatNumber(numberFormat, stored, { date1904 }); } catch { /* Keep the raw value for unrecognized format codes. */ }
      }
      const id = this.register(part, 'cell', address, element, address);
      return { id, anchor: this.anchors.get(element)!, kind: 'cell', address, displayValue,
        ...(formula ? { formula: { text: formula.textContent ?? '', ...(formula.getAttribute('t') ? { kind: formula.getAttribute('t')! } : {}),
          ...(formula.getAttribute('si') ? { sharedIndex: formula.getAttribute('si')! } : {}), ...(formula.getAttribute('ref') ? { range: formula.getAttribute('ref')! } : {}) },
          cachedValue: stored, calculation: raw === '' ? 'needs-recalculation' as const : 'stored-unverified' as const } : { value: stored }),
        style: { numberFormatId, ...(numberFormat ? { numberFormat } : {}), index: Number(element.getAttribute('s') || 0), type: type || 'n' },
      };
    });
  }
  read(input: OfficeReadRequest = {}): OfficeReadResult {
    const sections = this.sections();
    const result: OfficeReadResult = { status: 'ok', format: this.format, revision: this.revision, sections };
    if (this.format === 'xlsx') result.metadata = {
      dateSystem: ['1', 'true'].includes(attr(first(this.xml('xl/workbook.xml'), 'workbookPr'), 'date1904')) ? '1904' : '1900',
      definedNames: all(this.xml('xl/workbook.xml'), 'definedName').map(element => ({ name: attr(element, 'name'), formula: element.textContent,
        ...(attr(element, 'localSheetId') ? { sheetIndex:attr(element, 'localSheetId') } : {}) })),
    };
    else if (this.format === 'pptx') {
      const size = first(this.xml('ppt/presentation.xml'), 'sldSz');
      result.metadata = { size: { width: Number(attr(size, 'cx')) / 914400, height: Number(attr(size, 'cy')) / 914400, unit: 'inch' },
        relatedParts: this.zip.getEntries().filter(entry => /^ppt\/(slideMasters|theme)\/[^/]+\.xml$/.test(entry.entryName)).map(entry => entry.entryName) };
    }
    if ((!input.view || input.view === 'overview') && !input.section && !input.objectId && !input.range && !input.query) return result;
    const selected = input.section ? sections.filter(section => section.id === input.section || section.name === input.section
      || path.posix.basename(section.id, '.xml') === input.section) : sections;
    if (!selected.length) throw new Error(`Unknown document section: ${input.section}`);
    let readableSections = 0;
    let objects = selected.flatMap(section => {
      try { const objects = this.objects(section.id); readableSections++; return objects; }
      catch (error) { if (selected.length === 1) throw error; this.notices.add(`${section.name}: ${error instanceof Error ? error.message : String(error)}`); return []; }
    });
    if (!readableSections) throw new Error(`No selected document section could be read. ${[...this.notices].join('; ')}`);
    if (this.format === 'xlsx' && selected.length === 1) result.metadata = { ...result.metadata,
      dimension: attr(first(this.xml(selected[0]!.id), 'dimension'), 'ref'),
      mergedRanges: all(this.xml(selected[0]!.id), 'mergeCell').map(element => attr(element, 'ref')), relationships: this.relationships(selected[0]!.id),
    };
    if (input.objectId) {
      objects = objects.filter(object => object.id === input.objectId || object.anchor === input.objectId || this.anchors.get(this.targets.get(object.id)!.element) === input.objectId);
      // Table cells retain their own paragraph targets even in the compact table view.
      if (!objects.length && this.format === 'docx') {
        const target = this.target(input.objectId);
        objects = this.paragraphs(target.part).filter(object => object.id === input.objectId || object.anchor === input.objectId);
      }
      if (!objects.length && this.format === 'pptx') {
        const target = this.target(input.objectId);
        if (target.element.localName === 'p') objects = [{ id: input.objectId, kind: 'paragraph', text: text(target.element) }];
      }
    }
    if (input.range) {
      const { from, to } = worksheetRange(input.range);
      objects = objects.filter(object => { if (!object.address) return false; const at = coordinates(object.address); return at.row >= from.row && at.row <= to.row && at.column >= from.column && at.column <= to.column; });
    }
    if (input.query) { const query = input.query.toLocaleLowerCase(); objects = objects.filter(object =>
      [object.text, object.value, object.formula?.text, object.address, object.rows?.flatMap(row => row.cells.map(cell => cell.text)).join(' '),
        object.chart?.series.map(series => `${series.name} ${series.categories.join(' ')}`).join(' ')].join(' ').toLocaleLowerCase().includes(query)); }
    const offset = input.offset ?? 0, limit = input.limit ?? 80;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit <= 0) throw new Error('Document pagination requires a nonnegative offset and a positive limit');
    return { ...result, objects: objects.slice(offset, offset + limit).map(object => ({
      ...object, anchor: this.anchors.get(this.targets.get(object.id)!.element) ?? object.id,
    })), offset, total: objects.length, ...(this.notices.size ? { warnings: [...this.notices] } : {}),
      ...(offset + limit < objects.length ? { nextOffset: offset + limit } : {}) };
  }
  private target(id: string): { part: string; element: Element } {
    if (!this.targets.has(id)) for (const section of this.sections()) this.objects(section.id);
    const target = this.targets.get(id);
    let root: Node | undefined = target?.element;
    while (root?.parentNode) root = root.parentNode;
    if (!target || root?.nodeType !== 9) throw new Error(`The document object is unavailable in this revision: ${id}`);
    return target;
  }
  private replace(target: Element, oldText: string | undefined, newText: string, everywhere = false): void {
    const parts = leaves(target);
    if (!parts.length) {
      if (oldText !== undefined) throw new Error('The text is absent from this object revision');
      if (this.format === 'docx' && target.localName === 'p') {
        target.appendChild(wordRun(target.ownerDocument, newText));
        return;
      }
      if (this.format === 'pptx') {
        const paragraph = target.localName === 'p' ? target : first(target, 'p');
        if (paragraph) {
          const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/main';
          const run = paragraph.ownerDocument.createElementNS(drawing, 'a:r');
          const text = paragraph.ownerDocument.createElementNS(drawing, 'a:t');
          text.textContent = newText; run.appendChild(text);
          paragraph.insertBefore(run, children(paragraph, 'endParaRPr')[0] ?? null);
          return;
        }
      }
      throw new Error('This object has no editable text; select a paragraph or a text shape');
    }
    const original = parts.map(part => part.textContent ?? '').join('');
    if (oldText === undefined) { parts[0]!.textContent = newText; for (const part of parts.slice(1)) part.textContent = ''; }
    else {
      if (!oldText) throw new Error('The text to replace must not be empty');
      const matches: number[] = [];
      for (let index = original.indexOf(oldText); index !== -1; index = original.indexOf(oldText, index + oldText.length)) matches.push(index);
      if (!matches.length || matches.length > 1 && !everywhere) throw new Error(matches.length ? 'The text occurs more than once in this object; select all or a narrower object' : 'The text is absent from this object revision');
      for (const start of matches.reverse()) {
        let offset = 0, inserted = false;
        for (const part of parts) {
          const current = part.textContent ?? '', end = offset + current.length;
          if (end > start && offset < start + oldText.length) {
            part.textContent = current.slice(0, Math.max(0, start - offset)) + (!inserted ? newText : '') + current.slice(Math.max(0, start + oldText.length - offset));
            inserted = true;
          }
          offset = end;
        }
      }
    }
    for (const part of parts) part.setAttribute('xml:space', 'preserve');
  }
  edit(edits: OfficeEdit[], options: { author?: string; date?: string; revisionVerified?: boolean; output?: OoxmlFileType; images?: ReadonlyMap<string, Buffer> } = {}) {
    let recalculate = false;
    const author = options.author || 'Varin', date = options.date ?? new Date().toISOString();
    if (options.revisionVerified === false) for (const edit of edits) {
      const id = 'afterId' in edit ? edit.afterId : 'objectId' in edit ? edit.objectId : undefined;
      if (id && !this.isStableAnchor(id)) throw new Error('A positional object requires expectedRevision from the read that produced it');
    }
    const stamp = (element: Element) => {
      const doc = element.ownerDocument;
      const next = Math.max(0, ...['ins', 'del', 'moveFrom', 'moveTo'].flatMap(kind => all(doc, kind).map(node => Number(attr(node, 'id')) || 0))) + 1;
      wordAttr(element, 'id', String(next)); wordAttr(element, 'author', author); wordAttr(element, 'date', date);
    };
    for (const edit of edits) {
      if (edit.action === 'set_cells') { this.setCells(edit); recalculate = true; continue; }
      if (edit.action === 'add_sheet') { this.addSheet(edit.name); continue; }
      if (edit.action === 'clear_cells' || edit.action === 'fill_formula') {
        this.editWorksheetRange(edit);
        recalculate = true; continue;
      }
      if (edit.action === 'append_table_rows') { this.appendTable(edit); recalculate = true; continue; }
      if (edit.action === 'edit_slide' || edit.action === 'add_slide') { this.editSlides(edit); continue; }
      if (edit.action === 'resolve_revisions') {
        if (this.format !== 'docx') throw new Error('Revision resolution applies to Word');
        if (edit.objectId) {
          const target = this.target(edit.objectId);
          if (resolveWordRevisions(target.element, edit.decision, edit.author)) this.changed.add(target.part);
        } else for (const section of this.sections()) if (resolveWordRevisions(this.xml(section.id).documentElement, edit.decision, edit.author))
          this.changed.add(section.id);
        continue;
      }
      let id = 'afterId' in edit ? edit.afterId : edit.objectId;
      if (edit.action === 'replace_text' && !id && edit.section) {
        const section = this.sections().find(section => [section.id, section.name, path.posix.basename(section.id, '.xml')].includes(edit.section!));
        if (!section || this.format !== 'docx') throw new Error('Section text targeting requires a Word section');
        const matches = this.paragraphs(section.id).filter(paragraph => paragraph.text?.includes(edit.oldText));
        if (matches.length !== 1) throw new Error(matches.length ? 'The original text occurs in more than one paragraph in this section' : 'The original text is absent from this section');
        id = matches[0]!.id;
      }
      if (!id) throw new Error('An object anchor or section with matching text is required');
      const target = this.target(id);
      if (edit.action === 'insert_paragraph') {
        if (this.format !== 'docx' || target.element.localName !== 'p') throw new Error('Paragraph insertion requires a DOCX paragraph');
        const doc = target.element.ownerDocument!, p = doc.createElementNS(W, 'w:p');
        p.setAttributeNS(W14, 'w14:paraId', randomBytes(4).toString('hex').toUpperCase().replace(/^[89A-F]/, '7'));
        const props = children(target.element, 'pPr')[0]?.cloneNode(true);
        if (props) p.appendChild(props);
        if (edit.style) { let pPr = first(p, 'pPr'); if (!pPr) { pPr = doc.createElementNS(W, 'w:pPr'); p.appendChild(pPr); } const style = first(pPr, 'pStyle') ?? doc.createElementNS(W, 'w:pStyle'); style.setAttributeNS(W, 'w:val', edit.style); if (!style.parentNode) pPr.appendChild(style); }
        const r = doc.createElementNS(W, 'w:r'), t = doc.createElementNS(W, 'w:t'); t.setAttribute('xml:space', 'preserve'); t.textContent = edit.text; r.appendChild(t); p.appendChild(r);
        target.element.parentNode!.insertBefore(p, edit.before ? target.element : target.element.nextSibling);
        this.inserted.push(p);
      } else if (edit.action === 'insert_table') {
        if (this.format !== 'docx' || !['p','tbl'].includes(target.element.localName)) throw new Error('Select a Word paragraph or table');
        this.insertWordTable(target.element, edit);
      } else if (edit.action === 'delete_object') {
        if (this.format !== 'docx' || !['p', 'tbl'].includes(target.element.localName)) throw new Error('Select a Word paragraph or table');
        const parent = target.element.parentNode!;
        parent.removeChild(target.element);
        if (parent.localName === 'tc' && !children(parent, 'p').length) parent.appendChild(wordElement(parent.ownerDocument, 'p'));
      } else if (edit.action === 'edit_table_row' || edit.action === 'set_table_cell') {
        this.editTable(target, edit);
      } else if (edit.action === 'add_comment') {
        this.addComment(target, edit.text, author, date, edit.selection);
      } else if (edit.action === 'replace_image') {
        const bytes = options.images?.get(edit.path);
        if (!bytes) throw new Error('The replacement image is unavailable');
        this.replaceImage(target, bytes);
      } else if (edit.action === 'update_chart') {
        this.updateChart(target, edit.series);
      } else if (edit.action === 'format_paragraph' || edit.action === 'format_text') {
        if (this.format !== 'docx' || target.element.localName !== 'p') throw new Error('Select a Word paragraph');
        const paragraph = target.element, doc = paragraph.ownerDocument;
        if (edit.action === 'format_paragraph') {
          const props = children(paragraph, 'pPr')[0] ?? wordElement(doc, 'pPr');
          const style = children(props, 'pStyle')[0] ?? wordElement(doc, 'pStyle');
          wordAttr(style, 'val', edit.style);
          if (!style.parentNode) props.insertBefore(style, props.firstChild);
          if (!props.parentNode) paragraph.insertBefore(props, paragraph.firstChild);
        } else for (const run of wordSelection(paragraph, edit.selection)[0] ?? []) {
          const props = children(run, 'rPr')[0] ?? wordElement(doc, 'rPr');
          for (const [key, setting] of [['b', edit.bold], ['i', edit.italic], ['color', edit.color], ['highlight', edit.highlight]] as const) {
            if (setting === undefined) continue;
            const item = children(props, key)[0] ?? wordElement(doc, key);
            wordAttr(item, 'val', typeof setting === 'boolean' ? setting ? '1' : '0' : setting);
            if (!item.parentNode) props.appendChild(item);
          }
          if (!props.parentNode) run.insertBefore(props, run.firstChild);
        }
      } else if (edit.action === 'move_shape') {
        if (this.format !== 'pptx') throw new Error('Shape geometry belongs to a presentation');
        const transform = first(target.element, 'xfrm'), off = transform && first(transform, 'off'), ext = transform && first(transform, 'ext');
        if (!off || !ext) throw new Error('This shape has no local editable geometry; use its group or the Office application');
        for (const [key, field, node] of [['x', 'x', off], ['y', 'y', off], ['width', 'cx', ext], ['height', 'cy', ext]] as const) {
          const value = edit[key]; if (value !== undefined) node.setAttribute(field, String(Math.round(value * 914400)));
        }
      } else {
        if (this.format === 'xlsx') throw new Error('Use set_cells to preserve worksheet value and formula types');
        const original = edit.action === 'replace_text' ? edit.oldText : undefined;
        const replacement = edit.action === 'replace_text' ? edit.newText : edit.text;
        const everywhere = edit.action === 'replace_text' && !!edit.all;
        if (edit.trackChanges) {
          if (this.format !== 'docx') throw new Error('Tracked text changes apply to Word');
          applyWordRevision(target.element, original, replacement, everywhere, stamp);
        } else this.replace(target.element, original, replacement, everywhere);
      }
      this.changed.add(target.part);
    }
    const invalidatedFormulas = recalculate ? this.invalidateFormulaCaches() : 0;
    const removedMacros = options.output ? this.changeFileType(options.output) : false;
    for (const part of this.changed) {
      const xml = serializeOfficeXml(this.xml(part)).replace(/^<\?xml[^?]*\?>/, '<?xml version="1.0" encoding="UTF-8"?>');
      this.zip.updateFile(part, Buffer.from(xml));
    }
    this.targets.clear();
    for (const section of this.sections()) if (this.inserted.some(element => element.ownerDocument === this.xml(section.id))) this.objects(section.id);
    return { bytes: this.zip.toBuffer(), changedParts: [...this.changed], requiresRecalculation: recalculate, invalidatedFormulas,
      removedMacros, insertedAnchors: this.inserted.map(element => this.anchors.get(element)).filter((anchor): anchor is string => !!anchor) };
  }
  isStableAnchor(id: string): boolean {
    const target = this.target(id);
    const anchor = this.anchors.get(target.element);
    return !!anchor?.includes('~') && (id === anchor || (target.element.localName !== 'p' && id === `${target.part}#cell:${attr(target.element, 'r')}`));
  }
  private relationshipPart(part: string) {
    return `${path.posix.dirname(part)}/_rels/${path.posix.basename(part)}.rels`;
  }
  private addXml(part: string, source: string): Document {
    this.zip.addFile(part, Buffer.from(source));
    return this.xml(part);
  }
  private addRelationship(part: string, target: string, type: string): string {
    const relPart = this.relationshipPart(part);
    const doc = this.zip.getEntry(relPart) ? this.xml(relPart) : this.addXml(relPart, `<Relationships xmlns="${REL}"/>`);
    const used = new Set(all(doc, 'Relationship').map(node => attr(node, 'Id')));
    let index = 1; while (used.has('rId' + index)) index++;
    const id = 'rId' + index, rel = doc.createElementNS(REL, 'Relationship');
    rel.setAttribute('Id', id); rel.setAttribute('Type', R + '/' + type);
    rel.setAttribute('Target', path.posix.relative(path.posix.dirname(part), target));
    doc.documentElement.appendChild(rel);
    this.changed.add(relPart);
    return id;
  }
  private contentOverride(part: string, type: string) {
    const name = '[Content_Types].xml';
    const doc = this.xml(name);
    const entry = all(doc, 'Override').find(node => attr(node, 'PartName') === '/' + part) ?? doc.createElementNS(CT, 'Override');
    entry.setAttribute('PartName', '/' + part); entry.setAttribute('ContentType', type);
    if (!entry.parentNode) doc.documentElement.appendChild(entry);
    this.changed.add(name);
  }
  private changeFileType(format: OoxmlFileType): boolean {
    if (OFFICE_FAMILIES[format] !== this.format) throw new Error('Output and source must belong to the same Office format family');
    if (format !== this.fileType) this.contentOverride(MAIN_PART[this.format], OOXML_MAIN_TYPES[format]);
    if (/m$/.test(format)) return false;
    const macros = this.zip.getEntries().filter(entry => /(?:vbaProject|vbaData|vbaProjectSignature)[^/]*\.(?:bin|xml)$/i.test(entry.entryName));
    if (!macros.length) return false;
    const removed = new Set(macros.map(entry => entry.entryName));
    for (const entry of macros) {
      this.zip.deleteFile(entry);
      this.zip.deleteFile(this.relationshipPart(entry.entryName));
    }
    for (const entry of this.zip.getEntries()) {
      if (!entry.entryName.endsWith('.rels')) continue;
      const doc = this.xml(entry.entryName);
      for (const rel of all(doc, 'Relationship')) if (/\/(?:vbaProject|vbaData|vbaProjectSignature)/i.test(attr(rel, 'Type'))) {
        rel.parentNode!.removeChild(rel); this.changed.add(entry.entryName);
      }
    }
    const types = this.xml('[Content_Types].xml');
    for (const entry of all(types, 'Override')) if (removed.has(attr(entry, 'PartName').slice(1))) entry.parentNode!.removeChild(entry);
    this.changed.add('[Content_Types].xml');
    return true;
  }
  private addComment(target: { part: string; element: Element }, content: string, author: string, date: string, selection?: string) {
    if (this.format !== 'docx' || target.part !== 'word/document.xml' || target.element.localName !== 'p')
      throw new Error('Select a paragraph in the main Word document');
    const existing = this.relationships(target.part).find(rel => rel.type === 'comments' && !rel.external);
    const part = existing?.target ?? 'word/comments.xml';
    if (!this.zip.getEntry(part)) {
      this.addXml(part, `<w:comments xmlns:w="${W}"/>`);
      this.addRelationship(target.part, part, 'comments');
      this.contentOverride(part, 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml');
    }
    const doc = this.xml(part);
    const highest = all(doc, 'comment').reduce((max, node) => Math.max(max, Number(attr(node, 'id')) || 0), -1);
    const id = String(highest + 1);
    markWordComment(target.element, id, selection);
    const comment = wordElement(doc, 'comment');
    wordAttr(comment, 'id', id); wordAttr(comment, 'author', author); wordAttr(comment, 'date', date);
    for (const line of content.split(/\r?\n/)) {
      const p = wordElement(doc, 'p'); p.appendChild(wordRun(doc, line)); comment.appendChild(p);
    }
    doc.documentElement.appendChild(comment);
    this.changed.add(part);
  }
  private insertWordTable(reference: Element, edit: Extract<OfficeEdit, { action: 'insert_table' }>) {
    const columns = edit.rows[0]?.length;
    if (!columns || edit.rows.some(row => row.length !== columns)) throw new Error('Provide rows with the same number of cells');
    const doc = reference.ownerDocument;
    const table = wordElement(doc, 'tbl'), grid = wordElement(doc, 'tblGrid');
    const parent = reference.parentNode!;
    const neighboring = reference.localName === 'tbl' ? reference : children(parent, 'tbl')[0];
    const props = neighboring && children(neighboring, 'tblPr')[0];
    if (props) table.appendChild(props.cloneNode(true));
    for (let i = 0; i < columns; i++) {
      const column = wordElement(doc, 'gridCol');
      wordAttr(column, 'w', String(Math.floor(9000 / columns)));
      grid.appendChild(column);
    }
    table.appendChild(grid);
    for (const row of edit.rows) {
      const tr = wordElement(doc, 'tr');
      for (const contents of row) {
        const cell = wordElement(doc, 'tc'), paragraph = wordElement(doc, 'p');
        paragraph.appendChild(wordRun(doc, contents));
        cell.appendChild(paragraph); tr.appendChild(cell);
      }
      table.appendChild(tr);
    }
    parent.insertBefore(table, edit.before ? reference : reference.nextSibling);
    this.inserted.push(table);
  }
  private editTable(target: { part: string; element: Element }, edit: Extract<OfficeEdit, { action: 'edit_table_row' | 'set_table_cell' }>) {
    const table = target.element.localName === 'tbl' ? target.element : first(target.element, 'tbl');
    if (!table || this.format === 'xlsx') throw new Error('Select a Word or PowerPoint table');
    const rows = children(table, 'tr');
    const row = rows[edit.row - 1];
    if (!row) throw new Error('The selected table row is absent');
    const word = this.format === 'docx';
    const setCell = (cell: Element, contents: string) => {
      const body = word ? cell : first(cell, 'txBody');
      if (!body) throw new Error('The selected table cell has no text body');
      const paragraphs = children(body, 'p');
      const prefix = word ? W : 'http://schemas.openxmlformats.org/drawingml/2006/main';
      const p = paragraphs[0] ?? cell.ownerDocument.createElementNS(prefix, word ? 'w:p' : 'a:p');
      const existing = leaves(p);
      if (!existing.length) {
        const run = word ? wordRun(cell.ownerDocument, contents) : cell.ownerDocument.createElementNS(prefix, 'a:r');
        if (!word) { const t = cell.ownerDocument.createElementNS(prefix, 'a:t'); t.textContent = contents; run.appendChild(t); }
        p.appendChild(run);
      } else this.replace(p, undefined, contents);
      for (const extra of paragraphs.slice(1)) body.removeChild(extra);
      if (!p.parentNode) body.appendChild(p);
    };
    if (edit.action === 'set_table_cell') {
      const cell = children(row, 'tc')[edit.column - 1];
      if (!cell) throw new Error('The selected table column is absent');
      setCell(cell, edit.text);
    } else {
      if (!word) throw new Error('Row insertion and removal apply to Word tables');
      if (edit.operation === 'delete') {
        if (rows.length === 1) throw new Error('Delete the table to remove its last row');
        table.removeChild(row); return;
      }
      const clone = row.cloneNode(true) as Element;
      const cells = children(clone, 'tc');
      if (edit.cells && edit.cells.length !== cells.length) throw new Error('Provide one value for each cell in the template row');
      for (const [index, cell] of cells.entries()) {
        if (first(cell, 'vMerge')) throw new Error('Insert rows from a template row without vertically merged cells');
        const props = children(cell, 'tcPr')[0];
        const existing = children(cell, 'p')[0];
        const fresh = wordElement(cell.ownerDocument, 'p');
        const pPr = existing && children(existing, 'pPr')[0];
        if (pPr) fresh.appendChild(pPr.cloneNode(true));
        fresh.setAttributeNS(W14, 'w14:paraId', randomBytes(4).toString('hex').toUpperCase().replace(/^[89A-F]/, '7'));
        const rPr = existing && first(existing, 'rPr');
        fresh.appendChild(wordRun(cell.ownerDocument, edit.cells?.[index] ?? '', rPr));
        for (const child of Array.from(cell.childNodes)) if (child !== props) cell.removeChild(child);
        cell.appendChild(fresh);
        this.inserted.push(fresh);
      }
      table.insertBefore(clone, row.nextSibling);
    }
  }
  private sheet(name: string): OfficeSection {
    if (this.format !== 'xlsx') throw new Error('Select an Excel worksheet');
    const sheet = this.sections().find(section => section.name.toLocaleLowerCase() === name.toLocaleLowerCase() || section.id === name);
    if (!sheet) throw new Error(`Unknown worksheet: ${name}`);
    return sheet;
  }
  private editWorksheetRange(edit: Extract<OfficeEdit, { action: 'clear_cells' | 'fill_formula' }>) {
    const section = this.sheet(edit.sheet);
    const doc = this.xml(section.id);
    const { from, to } = worksheetRange(edit.range);
    if (edit.action === 'clear_cells') {
      for (const cell of all(doc, 'c')) {
        const { row, column } = coordinates(attr(cell, 'r'));
        if (row < from.row || row > to.row || column < from.column || column > to.column) continue;
        for (const key of ['is', 'v', 'f']) for (const node of children(cell, key)) cell.removeChild(node);
        cell.removeAttribute('t');
        this.changed.add(section.id);
      }
      return;
    }
    const start = coordinates(edit.from);
    const cell = all(doc, 'c').find(cell => attr(cell, 'r') === addressOf(start.row, start.column));
    const formula = cell && first(cell, 'f');
    if (!formula?.textContent || attr(formula, 't') && attr(formula, 't') !== 'normal')
      throw new Error('Choose a cell with a standalone A1 formula');
    // Each generated cell needs at least its address, XML and a formula. Use the
    // existing archive part budget to reject a result the application could not reopen.
    const cells = (to.row - from.row + 1) * (to.column - from.column + 1);
    if (cells * 25 > this.archive.limits.maxEntryBytes) throw new Error('The fill would exceed the Office worksheet XML budget');
    const values = Array.from({ length: to.row - from.row + 1 }, (_, row) =>
      Array.from({ length: to.column - from.column + 1 }, (_, column) => ({
        formula: translateFormula(formula.textContent!, from.row + row - start.row, from.column + column - start.column),
      })));
    this.setCells({ action: 'set_cells', sheet: section.id, start: addressOf(from.row, from.column), values });
  }
  private appendTable(edit: Extract<OfficeEdit, { action: 'append_table_rows' }>) {
    const section = this.sheet(edit.sheet);
    const part = this.relationships(section.id).find(rel => rel.type === 'table' && !rel.external
      && [attr(this.xml(rel.target).documentElement, 'name'), attr(this.xml(rel.target).documentElement, 'displayName')].includes(edit.table))?.target;
    if (!part) throw new Error(`Unknown Excel table: ${edit.table}`);
    const table = this.xml(part).documentElement;
    if (Number(attr(table, 'totalsRowCount') || 0) > 0) throw new Error('Append rows to a table with totals through an Office engine');
    const { from, to } = worksheetRange(attr(table, 'ref'));
    const start = to.row + 1;
    const end = to.row + edit.values.length;
    const width = to.column - from.column + 1;
    const columns = all(table, 'tableColumn');
    if (edit.values.some(row => row.length > width)) throw new Error('The new row has more values than the table has columns');
    const doc = this.xml(section.id);
    if (all(doc, 'c').some(cell => {
      const { row, column } = coordinates(attr(cell, 'r'));
      return row >= start && row <= end && column >= from.column && column <= to.column && !!(first(cell, 'v') || first(cell, 'is') || first(cell, 'f'));
    })) throw new Error('Cells immediately below the table are occupied');
    const values = edit.values.map(row => Array.from({ length: width }, (_, i) => {
      const formula = columns[i] && first(columns[i]!, 'calculatedColumnFormula')?.textContent;
      return i < row.length ? row[i]! : formula ? { formula } : null;
    }));
    if (!values.length) return;
    this.setCells({ action:'set_cells', sheet: section.id, start: addressOf(start, from.column), values });
    const range = addressOf(from.row, from.column) + ':' + addressOf(end, to.column);
    table.setAttribute('ref', range);
    first(table, 'autoFilter')?.setAttribute('ref', range);
    this.changed.add(part);
  }
  private uniquePart(part: string): string {
    const extension = path.posix.extname(part);
    const stem = part.slice(0, part.length - extension.length).replace(/\d+$/, '');
    let index = 1;
    while (this.zip.getEntry(stem + index + extension)) index++;
    return stem + index + extension;
  }
  private copyPart(source: string, target: string) {
    const entry = this.zip.getEntry(source);
    if (!entry) throw new Error(`Missing document part: ${source}`);
    this.zip.addFile(target, this.documents.has(source)
      ? Buffer.from(serializeOfficeXml(this.xml(source))) : this.archive.read(entry));
    const type = all(this.xml('[Content_Types].xml'), 'Override').find(node => attr(node, 'PartName') === '/' + source);
    if (type) this.contentOverride(target, attr(type, 'ContentType'));
  }
  private copySlidePart(source: string, copied: Map<string, string>): string {
    const existing = copied.get(source);
    if (existing) return existing;
    const target = this.uniquePart(source);
    this.copyPart(source, target);
    copied.set(source, target);
    const relPart = this.relationshipPart(source);
    if (!this.zip.getEntry(relPart)) return target;
    const newRels = this.relationshipPart(target);
    this.copyPart(relPart, newRels);
    const rels = new Map(this.relationships(source).map(rel => [rel.id, rel]));
    for (const node of all(this.xml(newRels), 'Relationship')) {
      const rel = rels.get(attr(node, 'Id'));
      if (!rel || rel.external) continue;
      const destination = ['chart', 'chartEx', 'package', 'notesSlide'].includes(rel.type)
        ? this.copySlidePart(rel.target, copied) : copied.get(rel.target) ?? rel.target;
      node.setAttribute('Target', path.posix.relative(path.posix.dirname(target), destination));
    }
    this.changed.add(newRels);
    return target;
  }
  private slideNodes() {
    const doc = this.xml('ppt/presentation.xml');
    const list = first(doc, 'sldIdLst');
    if (!list) throw new Error('The presentation has no slide list');
    return { doc, list, nodes: children(list, 'sldId') };
  }
  private editSlides(edit: Extract<OfficeEdit, { action:'edit_slide' | 'add_slide' }>) {
    if (this.format !== 'pptx') throw new Error('Slide operations apply to PowerPoint');
    const part = 'ppt/presentation.xml';
    const { doc, list, nodes } = this.slideNodes();
    const current = edit.action === 'edit_slide' ? this.sections().findIndex(section =>
      [section.id, section.name, path.posix.basename(section.id, '.xml')].includes(edit.slide)) : -1;
    if (edit.action === 'edit_slide' && current < 0) throw new Error('The selected slide does not exist');
    const source = nodes[current];
    if (edit.action === 'edit_slide' && edit.operation === 'delete') {
      if (nodes.length === 1) throw new Error('Keep at least one slide in the presentation');
      list.removeChild(source!);
      const relation = source!.getAttributeNS(R, 'id');
      for (const node of all(doc, 'sld')) if (node.getAttributeNS(R, 'id') === relation) node.parentNode!.removeChild(node);
      // Office stores presentation section membership using the numeric slide ID.
      for (const node of all(doc, 'sldId')) if (node !== source && attr(node, 'id') === attr(source, 'id') && node.parentNode !== list)
        node.parentNode!.removeChild(node);
      this.changed.add(part);
      return;
    }
    const moving = edit.action === 'edit_slide' && edit.operation === 'move';
    const remaining = nodes.filter(node => !moving || node !== source);
    const index = edit.index ?? (moving ? remaining.length + 1 : edit.action === 'edit_slide' ? current + 2 : nodes.length + 1);
    if (index < 1 || index > remaining.length + 1) throw new Error('The slide position is outside the presentation');
    if (moving) list.insertBefore(source!, remaining[index - 1] ?? null);
    else {
      let slide: string;
      if (edit.action === 'edit_slide') slide = this.copySlidePart(this.sections()[current]!.id, new Map());
      else {
        const layouts = this.zip.getEntries().filter(entry => /^ppt\/slideLayouts\/slideLayout\d+\.xml$/.test(entry.entryName));
        const layout = layouts.find(entry => {
          const layoutDoc = this.xml(entry.entryName);
          return [entry.entryName, path.posix.basename(entry.entryName, '.xml'), attr(layoutDoc.documentElement, 'matchingName'),
            attr(first(layoutDoc, 'cSld'), 'name')].includes(edit.layout);
        });
        if (!layout) throw new Error(`Unknown slide layout: ${edit.layout}`);
        slide = this.uniquePart('ppt/slides/slide.xml');
        const slideDoc = this.addXml(slide, `<p:sld xmlns:p="${P}"><p:cSld/></p:sld>`);
        const tree = first(this.xml(layout.entryName), 'spTree');
        if (!tree) throw new Error('The layout has no shape tree');
        const result = tree.cloneNode(true) as Element;
        const used = new Set<string>();
        for (const shape of Array.from(result.childNodes).filter((child): child is Element =>
          child.nodeType === 1 && !['nvGrpSpPr', 'grpSpPr'].includes(child.localName ?? ''))) {
          const placeholder = first(shape, 'ph');
          if (!placeholder || shape.localName !== 'sp') { result.removeChild(shape); continue; }
          const keys = [attr(placeholder, 'idx') || '0', attr(placeholder, 'type') || 'body', attr(first(shape, 'cNvPr'), 'name')];
          const key = keys.find(key => Object.hasOwn(edit.placeholders, key));
          if (key) {
            if (used.has(key)) throw new Error(`Layout placeholder ${key} is ambiguous; specify its index`);
            this.replace(shape, undefined, edit.placeholders[key]!); used.add(key);
          } else if (first(shape, 'p')) this.replace(shape, undefined, '');
          // Formatting comes from the layout; instantiated placeholders keep their identity.
        }
        if (Object.keys(edit.placeholders).some(key => !used.has(key))) throw new Error('The chosen layout does not have all requested text placeholders');
        first(slideDoc, 'cSld')!.appendChild(result);
        this.addRelationship(slide, layout.entryName, 'slideLayout');
        this.contentOverride(slide, 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml');
        this.changed.add(slide);
      }
      const id = this.addRelationship(part, slide, 'slide');
      const node = doc.createElementNS(P, 'p:sldId');
      const max = nodes.reduce((value, node) => Math.max(value, Number(attr(node, 'id')) || 0), 255);
      node.setAttribute('id', String(max + 1)); node.setAttributeNS(R, 'r:id', id);
      list.insertBefore(node, remaining[index - 1] ?? null);
    }
    this.changed.add(part);
  }
  private replaceImage(target: { part: string; element: Element }, bytes: Buffer) {
    const [blip, ...more] = all(target.element, 'blip');
    if (!blip || more.length || this.format === 'xlsx') throw new Error('Select one embedded Word or PowerPoint picture');
    const existing = blip.getAttributeNS(R, 'embed');
    if (!existing || !this.relationships(target.part).some(rel => rel.id === existing && rel.type === 'image' && !rel.external))
      throw new Error('The selected object has no embedded picture');
    const extension = bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' ? 'png'
      : bytes.subarray(0, 3).toString('hex') === 'ffd8ff' ? 'jpeg'
      : ['GIF87a','GIF89a'].includes(bytes.subarray(0, 6).toString('ascii')) ? 'gif' : undefined;
    if (!extension) throw new Error('Select a PNG, JPEG or GIF replacement');
    const image = this.uniquePart(`${this.format === 'docx' ? 'word' : 'ppt'}/media/varinImage.${extension}`);
    this.zip.addFile(image, bytes);
    this.contentOverride(image, 'image/' + extension);
    const id = this.addRelationship(target.part, image, 'image');
    blip.setAttributeNS(R, 'r:embed', id);
  }
  private updateChart(target: { part: string; element: Element }, series: Extract<OfficeEdit, { action: 'update_chart' }>['series']) {
    const relation = first(target.element, 'chart')?.getAttributeNS(R, 'id');
    const part = this.relationships(target.part).find(rel => rel.id === relation && !rel.external && rel.type === 'chart')?.target;
    if (!part) throw new Error('Select a PowerPoint chart');
    const doc = this.xml(part), existing = all(doc, 'ser');
    if (existing.length !== series.length) throw new Error('Provide values for each existing chart series');
    const workbook = this.relationships(part).find(rel => rel.type === 'package' && !rel.external)?.target;
    const sheetEdits: OfficeEdit[] = [];
    const update = (parent: Element | undefined, values: string[] | number[]) => {
      if (!parent) throw new Error('The chart does not have the expected series data');
      const cache = first(parent, 'numCache') ?? first(parent, 'strCache') ?? first(parent, 'multiLvlStrCache') ?? first(parent, 'strLit') ?? first(parent, 'numLit');
      const single = first(parent, 'v');
      if (!cache) {
        if (single && values.length === 1) { single.textContent = String(values[0]); return; }
        throw new Error('The chart uses a data layout that needs an Office application');
      }
      const levels = children(cache, 'lvl');
      if (levels.length > 1) throw new Error('Multiple chart category levels require an Office application');
      const container = levels[0] ?? cache;
      for (const point of children(container, 'pt')) container.removeChild(point);
      const count = first(cache, 'ptCount');
      if (count) count.setAttribute('val', String(values.length));
      for (const [index, value] of values.entries()) {
        const point = doc.createElementNS(C, 'c:pt'), node = doc.createElementNS(C, 'c:v');
        point.setAttribute('idx', String(index)); node.textContent = String(value); point.appendChild(node);
        container.insertBefore(point, children(container, 'extLst')[0] ?? null);
      }
      const reference = first(parent, 'f');
      if (!reference?.textContent) return;
      if (!workbook) throw new Error('The chart uses an external workbook');
      const match = /^('(?:[^']|'')*'|[^!\[\]:]+)!([\$A-Z\d]+)(?::([\$A-Z\d]+))?$/i.exec(reference.textContent);
      if (!match) throw new Error('The chart data range requires an Office application');
      const start = coordinates(match[2]!);
      const end = match[3] ? coordinates(match[3]) : start;
      if (start.column !== end.column || values.length !== end.row - start.row + 1)
        throw new Error('Provide one value per existing chart data cell');
      sheetEdits.push({ action: 'set_cells', sheet: match[1]!.replace(/^'(.*)'$/, '$1').replace(/''/g, "'"),
        start: match[2]!, values: values.map(value => [value]) });
    };
    for (const [index, next] of series.entries()) {
      if (next.categories.length !== next.values.length) throw new Error('Each category needs a value');
      const old = existing[index]!;
      update(first(old, 'tx'), [next.name]);
      update(first(old, 'cat') ?? first(old, 'xVal'), next.categories);
      update(first(old, 'val') ?? first(old, 'yVal'), next.values);
    }
    if (workbook && sheetEdits.length) {
      const embedded = new OfficePackage(this.archive.read(this.zip.getEntry(workbook)!));
      this.zip.updateFile(workbook, embedded.edit(sheetEdits).bytes);
    }
    this.changed.add(part);
  }
  private setCells(edit: Extract<OfficeEdit, { action: 'set_cells' }>): void {
    const section = this.sheet(edit.sheet);
    const doc = this.xml(section.id), data = first(doc, 'sheetData');
    if (!data) throw new Error('The worksheet has no sheetData');
    const start = coordinates(edit.start);
    const styleSource = edit.copyStyleFrom ? all(doc, 'c').find(cell => cell.getAttribute('r') === edit.copyStyleFrom!.toUpperCase()) : undefined;
    if (edit.copyStyleFrom && !styleSource) throw new Error(`The style source cell is absent: ${edit.copyStyleFrom}`);
    const rows = children(data, 'row');
    const rowIndex = new Map(rows.map(row => [Number(attr(row, 'r')), row]));
    let nextRow = 0;
    for (const [rowOffset, values] of edit.values.entries()) {
      if (!values.length) continue;
      const rowNumber = start.row + rowOffset;
      let row = rowIndex.get(rowNumber);
      if (!row) {
        while (nextRow < rows.length && Number(attr(rows[nextRow], 'r')) < rowNumber) nextRow++;
        row = doc.createElementNS(S, 'row'); row.setAttribute('r', String(rowNumber));
        data.insertBefore(row, rows[nextRow] ?? null);
      }
      const cells = children(row, 'c');
      const cellIndex = new Map(cells.map(cell => [attr(cell, 'r'), cell]));
      let nextCell = 0;
      for (const [colOffset, value] of values.entries()) {
      const at = addressOf(start.row + rowOffset, start.column + colOffset);
      let cell = cellIndex.get(at);
      if (!cell) {
        while (nextCell < cells.length && coordinates(attr(cells[nextCell], 'r')).column < start.column + colOffset) nextCell++;
        cell = doc.createElementNS(S, 'c'); cell.setAttribute('r', at); row.insertBefore(cell, cells[nextCell] ?? null);
      }
      const formula = first(cell, 'f');
      if (formula && ['array', 'dataTable', 'shared'].includes(formula.getAttribute('t') ?? '')) throw new Error(`Cell ${at} participates in a ${formula.getAttribute('t')} formula; edit it through a calculation engine`);
      for (const child of Array.from(cell.childNodes)) if (child.nodeType === 1 && ['f', 'v', 'is'].includes((child as Element).localName)) cell.removeChild(child);
      cell.removeAttribute('t');
      if (styleSource?.hasAttribute('s')) cell.setAttribute('s', styleSource.getAttribute('s')!);
      if (value !== null) {
        if (typeof value === 'object') { if (!value.formula?.trim()) throw new Error('A formula must contain an expression'); const f = doc.createElementNS(S, 'f'); f.textContent = value.formula.replace(/^=/, ''); cell.appendChild(f); }
        else if (typeof value === 'string') { cell.setAttribute('t', 'inlineStr'); const inline = doc.createElementNS(S, 'is'), t = doc.createElementNS(S, 't'); t.setAttribute('xml:space', 'preserve'); t.textContent = value; inline.appendChild(t); cell.appendChild(inline); }
        else { if (typeof value === 'boolean') cell.setAttribute('t', 'b'); const v = doc.createElementNS(S, 'v'); v.textContent = typeof value === 'boolean' ? value ? '1' : '0' : String(value); cell.appendChild(v); }
      }
      if (edit.numberFormat) this.setNumberFormat(cell, edit.numberFormat);
      }
    }
    // A stale dimension can hide newly written cells from readers. Derive it from actual cells.
    const positions = all(doc, 'c').map(cell => coordinates(cell.getAttribute('r')!));
    const dimension = first(doc, 'dimension');
    if (dimension && positions.length) {
      const bounds = positions.reduce((range, point) => ({ minRow: Math.min(range.minRow, point.row), minColumn: Math.min(range.minColumn, point.column),
        maxRow: Math.max(range.maxRow, point.row), maxColumn: Math.max(range.maxColumn, point.column) }), { minRow: Infinity, minColumn: Infinity, maxRow: 0, maxColumn: 0 });
      dimension.setAttribute('ref', `${addressOf(bounds.minRow, bounds.minColumn)}:${addressOf(bounds.maxRow, bounds.maxColumn)}`);
    }
    this.changed.add(section.id);
  }
  private setNumberFormat(cell: Element, code: string): void {
    const part = 'xl/styles.xml', doc = this.xml(part);
    let formats = first(doc, 'numFmts');
    if (!formats) { formats = doc.createElementNS(S, 'numFmts'); doc.documentElement.insertBefore(formats, doc.documentElement.firstChild); }
    let format = children(formats, 'numFmt').find(format => format.getAttribute('formatCode') === code);
    if (!format) { const id = Math.max(163, ...children(formats, 'numFmt').map(format => Number(format.getAttribute('numFmtId')))) + 1; format = doc.createElementNS(S, 'numFmt'); format.setAttribute('numFmtId', String(id)); format.setAttribute('formatCode', code); formats.appendChild(format); formats.setAttribute('count', String(children(formats, 'numFmt').length)); }
    const xfs = first(doc, 'cellXfs'); if (!xfs) throw new Error('The workbook has no cell style table');
    const styles = children(xfs, 'xf'), original = styles[Number(cell.getAttribute('s') || 0)];
    if (!original) throw new Error('The cell style is absent from the workbook');
    const xf = original.cloneNode(true) as Element; xf.setAttribute('numFmtId', format.getAttribute('numFmtId')!); xf.setAttribute('applyNumberFormat', '1');
    const serialized = serializeOfficeXml(xf);
    let index = styles.findIndex(style => serializeOfficeXml(style) === serialized);
    if (index === -1) { index = styles.length; xfs.appendChild(xf); xfs.setAttribute('count', String(index + 1)); }
    cell.setAttribute('s', String(index)); this.changed.add(part);
  }
  private addSheet(name: string): void {
    if (this.format !== 'xlsx') throw new Error('Sheets belong to an XLSX workbook');
    if (!name || name.length > 31 || /[\\/*?:[\]]/.test(name) || this.sections().some(section => section.name.toLocaleLowerCase() === name.toLocaleLowerCase())) throw new Error('Excel sheet names must be unique, at most 31 characters, and exclude \\ / * ? : [ ]');
    const workbook = this.xml('xl/workbook.xml'), sheets = first(workbook, 'sheets'); if (!sheets) throw new Error('The workbook sheet list is missing');
    const relPart = 'xl/_rels/workbook.xml.rels', rels = this.xml(relPart);
    let id = Math.max(0, ...children(sheets, 'sheet').map(sheet => Number(sheet.getAttribute('sheetId')))) + 1;
    while (this.zip.getEntry(`xl/worksheets/sheet${id}.xml`)) id++;
    const part = `xl/worksheets/sheet${id}.xml`, relId = `varinSheet${id}`;
    if (all(rels, 'Relationship').some(rel => rel.getAttribute('Id') === relId)) throw new Error('The new sheet relationship already exists');
    const sheet = workbook.createElementNS(S, 'sheet'); sheet.setAttribute('name', name); sheet.setAttribute('sheetId', String(id)); sheet.setAttributeNS(R, 'r:id', relId); sheets.appendChild(sheet);
    const relationship = rels.createElementNS(REL, 'Relationship'); relationship.setAttribute('Id', relId); relationship.setAttribute('Type', `${R}/worksheet`); relationship.setAttribute('Target', `worksheets/sheet${id}.xml`); rels.documentElement.appendChild(relationship);
    const types = this.xml('[Content_Types].xml'), override = types.createElementNS(CT, 'Override'); override.setAttribute('PartName', `/${part}`); override.setAttribute('ContentType', 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'); types.documentElement.appendChild(override);
    this.zip.addFile(part, Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${S}"><sheetData/></worksheet>`));
    for (const changed of ['xl/workbook.xml', relPart, '[Content_Types].xml']) this.changed.add(changed);
  }
  private invalidateFormulaCaches(): number {
    let invalidated = 0;
    if (this.zip.getEntry('xl/calcChain.xml')) {
      this.zip.deleteFile('xl/calcChain.xml');
      const relPart = 'xl/_rels/workbook.xml.rels';
      for (const rel of all(this.xml(relPart), 'Relationship')) if ((rel.getAttribute('Type') ?? '').endsWith('/calcChain')) rel.parentNode!.removeChild(rel);
      for (const entry of all(this.xml('[Content_Types].xml'), 'Override')) if (entry.getAttribute('PartName') === '/xl/calcChain.xml') entry.parentNode!.removeChild(entry);
      this.changed.add(relPart); this.changed.add('[Content_Types].xml');
    }
    for (const section of this.sections()) {
      const doc = this.xml(section.id);
      let changed = false;
      for (const cell of all(doc, 'c')) if (first(cell, 'f')) for (const cache of children(cell, 'v')) { cell.removeChild(cache); changed = true; invalidated++; }
      if (changed) this.changed.add(section.id);
    }
    const doc = this.xml('xl/workbook.xml');
    let calc = first(doc, 'calcPr'); if (!calc) { calc = doc.createElementNS(S, 'calcPr'); doc.documentElement.appendChild(calc); }
    calc.setAttribute('fullCalcOnLoad', '1'); calc.setAttribute('forceFullCalc', '1'); calc.setAttribute('calcMode', 'auto');
    this.changed.add('xl/workbook.xml');
    return invalidated;
  }
}
