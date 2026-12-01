import type { DocumentReadRequest, OfficeObject } from '@varin/protocol';
import type { OfficePackage } from './package.js';
import { coordinates, formulaPattern } from './worksheet-address.js';

const oneLine = (value: unknown) => String(value ?? '').replace(/\r?\n/g, ' ↵ ').replace(/\t/g, ' ');
const anchor = (object: OfficeObject) => object.anchor ?? object.id;
const columns = (address: string) => address.replace(/\d+$/, '');
const sectionKey = (id: string) => id.split('/').at(-1)!.replace(/\.xml$/, '');
const pageBytes = 16 * 1024;

function worksheetOverview(sample: OfficeObject[]) {
  const byColumn = new Map<string, Set<string>>();
  for (const object of sample) {
    if (!object.address || coordinates(object.address).row === 1 || (!object.formula && (object.value === null || object.value === undefined))) continue;
    const column = columns(object.address);
    const types = byColumn.get(column) ?? new Set<string>();
    const type = object.style?.dateFormat || object.style?.type === 'd' ? 'date/time' : object.formula ? 'formula'
      : typeof object.value === 'string' ? 'text' : typeof object.value;
    types.add(type);
    byColumn.set(column, types);
  }
  return [...grid(sample), ...(byColumn.size ? ['Sampled column types · ' + [...byColumn].map(([column, types]) => `${column} ${[...types].join('/')}`).join(' · ')] : [])];
}

function slideReadingOrder(objects: OfficeObject[]) {
  const priority = (object: OfficeObject) => object.kind === 'notes' ? 2
    : ['title', 'ctrTitle'].includes(String(object.style?.placeholder ?? '')) ? 0 : 1;
  const coordinate = (object: OfficeObject, axis: 'x' | 'y') => object.geometry?.space === 'slide' ? object.geometry[axis] : Infinity;
  return [...objects].sort((a, b) => priority(a) - priority(b) || coordinate(a, 'y') - coordinate(b, 'y') || coordinate(a, 'x') - coordinate(b, 'x'));
}

function grid(objects: OfficeObject[]): string[] {
  const rows = new Map<number, string[]>();
  const formulas = new Map<string, { first: string; last: string; expression: string }>();
  const groups: { first: string; last: string; expression: string }[] = [];
  for (const object of objects) {
    if (!object.address) continue;
    const { row } = coordinates(object.address);
    const column = columns(object.address);
    const values = rows.get(row) ?? [];
    if (object.displayValue || object.formula) {
      values.push(column + '=' + oneLine(object.displayValue || (object.formula ? '(recalculate)' : '')));
      rows.set(row, values);
    }
    const formula = object.formula;
    if (!formula || !formula.text) continue;
    const pattern = formulaPattern(formula.text, object.address);
    const key = JSON.stringify([column, pattern]);
    const previous = formulas.get(key);
    if (previous && coordinates(previous.last).row + 1 === row) previous.last = object.address;
    else {
      const run = { first: object.address, last: object.address, expression: formula.text };
      formulas.set(key, run);
      groups.push(run);
    }
  }
  return [...Array.from(rows, ([row, cells]) => row + ' | ' + cells.join(' | ')),
    ...groups.map(run => `${run.first}${run.first === run.last ? '' : ':' + run.last}: =${run.expression}${run.first === run.last ? '' : ' (relative fill)'}`)];
}

function readable(object: OfficeObject, comments: ReadonlyMap<string, string>): string {
  const tag = '[' + anchor(object) + '] ';
  if (object.kind === 'table' && object.rows) return tag + 'Table\n' + object.rows.map((row, i) =>
    `${i + 1} | ${row.cells.map(cell => `${cell.objectIds.length ? '[' + cell.objectIds.join(', ') + '] ' : ''}${oneLine(cell.text)}`).join(' | ')}`).join('\n');
  if (object.chart) return tag + (object.chart.type ?? 'Chart') + '\n' + object.chart.series.map(series =>
    oneLine(series.name) + ' | ' + series.categories.map((category, i) => `${oneLine(category)}=${series.values[i] ?? ''}`).join(' | ')).join('\n');
  const style = object.style ?? {};
  const heading = /^Heading\s*([1-9])/i.exec(String(style.style))?.[1];
  const name = object.kind === 'picture' ? [style.name, style.alt].filter(Boolean).join(' — ') : '';
  const revisions = Array.isArray(style.revisions) ? style.revisions.map(change =>
    ` [${change.kind === 'ins' ? '+' : change.kind === 'del' ? '-' : oneLine(change.kind)} ${oneLine(change.text)} · ${oneLine(change.author)}]`).join('') : '';
  const notes = Array.isArray(style.comments) ? style.comments.map(id => comments.get(id)).filter(Boolean).map(text => ' [Comment: ' + oneLine(text) + ']').join('') : '';
  return tag + (heading ? '#'.repeat(Number(heading)) + ' ' : '') + (style.numberLabel ? style.numberLabel + ' ' : '')
    + (object.kind === 'notes' ? 'Notes: ' : '') + oneLine(object.text || name) + revisions + notes;
}

function page(body: string, offset: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > body.length) throw new Error('The continuation is outside this document view');
  let end = offset, bytes = 0, lineEnd = offset;
  for (const character of body.slice(offset)) {
    bytes += Buffer.byteLength(character);
    if (bytes > pageBytes) break;
    end += character.length;
    if (character === '\n') lineEnd = end;
  }
  if (end < body.length && lineEnd > offset + pageBytes / 4) end = lineEnd;
  return { body: body.slice(offset, end), ...(end < body.length ? { nextOffset: end } : {}) };
}

export function projectOffice(document: OfficePackage, request: DocumentReadRequest) {
  const { position, find, view = 'text' } = request;
  const format = document.fileType;
  const features = document.features();
  const sections = document.sections();
  let selected = sections;
  let range: string | undefined;
  if (position?.kind === 'section') selected = sections.filter(section => [section.id, section.name, sectionKey(section.id)].some(title => title.toLocaleLowerCase() === position.title.toLocaleLowerCase()));
  if (position?.kind === 'range') {
    const separator = position.range.lastIndexOf('!');
    if (separator < 1) throw new Error('Use a worksheet-qualified range such as Summary!A1:F200');
    const sheet = position.range.slice(0, separator).replace(/^'(.*)'$/, '$1').replace(/''/g, "'");
    selected = sections.filter(section => section.kind === 'worksheet' && section.name.toLocaleLowerCase() === sheet.toLocaleLowerCase());
    range = position.range.slice(separator + 1);
  }
  if (position?.kind === 'page' && document.format === 'pptx') selected = sections.slice(position.page - 1, position.page);
  if (position?.kind === 'object') {
    const hint = position.id.includes('#') ? position.id.split('#')[0] : position.id.split(':')[0];
    const matching = sections.filter(section => section.id === hint || sectionKey(section.id) === hint);
    if (matching.length) selected = matching;
  }
  if (position && ['element', 'appendix', 'page'].includes(position.kind)
    && !(position.kind === 'page' && document.format === 'pptx')) throw new Error('Choose a section, lines, worksheet range or object for Office text');
  if (!selected.length) throw new Error('The selected Office section does not exist');
  const comments = new Map<string, string>();
  if (format.startsWith('do')) {
    const commentSection = sections.find(section => section.kind === 'comments');
    if (commentSection) for (const comment of document.read({ section: commentSection.id, limit: Number.MAX_SAFE_INTEGER }).objects ?? [])
      comments.set(String(comment.style?.commentId ?? ''), comment.text ?? '');
  }
  const output: string[] = [];
  for (const section of selected) {
    const facts = document.sectionDetails(section);
    const count = section.kind === 'worksheet'
      ? [facts.usedRange, typeof facts.rows === 'number' ? facts.rows + ' rows' : ''].filter(Boolean).join(', ')
      : section.kind === 'slide' ? String(facts.layout ?? '') : `${facts.paragraphs} paragraphs, ${facts.tables} tables`;
    const body = view === 'overview' ? [] : document.read({ view: 'content', section: section.id, ...(range ? { range } : {}),
      ...(find ? { query: find } : {}), limit: Number.MAX_SAFE_INTEGER }).objects ?? [];
    const objects = position?.kind === 'object' ? body.filter(object => [object.id, object.anchor].includes(position.id)) : body;
    if (!objects.length && position?.kind === 'object' && selected.length === 1)
      objects.push(...document.read({ section: section.id, objectId: position.id }).objects ?? []);
    if ((find || position?.kind === 'object') && !objects.length) continue;
    output.push(`## ${section.name} · ${sectionKey(section.id)}${count ? ' — ' + count : ''}`);
    if (view === 'overview' && section.kind === 'worksheet') {
      const sample = document.read({ section: section.id, range: 'A1:AZ3', limit: Number.MAX_SAFE_INTEGER }).objects ?? [];
      output.push(...worksheetOverview(sample));
      continue;
    }
    if (view === 'overview') continue;
    if (section.kind === 'worksheet' && position?.kind !== 'object' && view === 'text') output.push(...grid(objects));
    else if (view === 'structure') {
      output.push(JSON.stringify(facts));
      output.push(...objects.map(({ id: _id, ...object }) => JSON.stringify(object)));
    } else output.push(...(section.kind === 'slide' ? slideReadingOrder(objects) : objects).map(object => readable(object, comments)));
    if (view === 'text' && section.kind === 'worksheet') {
      for (const [label, value] of Object.entries(facts)) if (value && (!Array.isArray(value) || value.length) && !['usedRange', 'rows'].includes(label))
        output.push(label + ': ' + JSON.stringify(value));
    }
  }
  const header = `${format.toUpperCase()} · ${sections.length} ${document.format === 'pptx' ? 'slides' : document.format === 'xlsx' ? 'worksheets' : 'sections'}`
    + (features.length ? ' · ' + features.join(', ') : '');
  const body = position?.kind === 'lines' ? output.join('\n').split('\n').slice(position.startLine - 1, position.endLine).join('\n') : output.join('\n');
  const paged = page(body, request.offset ?? 0);
  return { text: header + '\n' + paged.body, ...(paged.nextOffset !== undefined ? { nextOffset: paged.nextOffset } : {}) };
}

export function officeComparison(document: OfficePackage) {
  const lines = new Map<string, { section: string; text: string }>();
  const sections = document.sections();
  for (const section of sections) {
    const sectionState = document.sectionDetails(section);
    lines.set(sectionKey(section.id), { section:section.name, text:section.name + ' ' + JSON.stringify(sectionState) });
    const objects = document.read({ section: section.id, view: 'content', limit: Number.MAX_SAFE_INTEGER }).objects ?? [];
    for (const object of objects) {
      const id = anchor(object);
      const runs = Array.isArray(object.style?.runs) ? object.style.runs.flatMap(run =>
        run.bold || run.italic || run.color || run.highlight || run.font || run.sizePoints ? [{
          text:run.text, bold:run.bold, italic:run.italic, color:run.color, highlight:run.highlight, font:run.font, size:run.sizePoints,
        }] : []) : [];
      const images = object.references?.filter(ref => ref.kind === 'image' && !ref.external).map(ref => document.mediaFingerprint(ref.target));
      const relevant = { style: object.style?.style ?? object.style?.numberFormat, ...(object.geometry ? { geometry: object.geometry } : {}),
        ...(runs.length ? { runs } : {}), ...(images?.length ? { images } : {}) };
      const details = Object.values(relevant).some(value => value !== undefined) ? ' ' + JSON.stringify(relevant) : '';
      const text = object.kind === 'cell'
        ? `[${id}] ${object.formula ? '=' + object.formula.text + ' → ' : ''}${object.displayValue}${details}`
        : readable(object, new Map()) + details;
      lines.set(id, { section: section.name, text });
    }
  }
  return lines;
}

export function officeChanges(before: ReturnType<typeof officeComparison>, after: ReturnType<typeof officeComparison>) {
  return [...new Set([...before.keys(), ...after.keys()])].flatMap(id => {
    const old = before.get(id), current = after.get(id);
    if (old?.text === current?.text && old?.section === current?.section) return [];
    return [{ id, section: (current ?? old)!.section, ...(old ? { before:old.text } : {}), ...(current ? { after:current.text } : {}) }];
  });
}

export function officeChangeSummary(before: ReturnType<typeof officeComparison>, after: OfficePackage) {
  const snippet = (line: string) => line.length > 500 ? line.slice(0, 500).replace(/[\uD800-\uDBFF]$/, '') + '…' : line;
  const changes = officeChanges(before, officeComparison(after)).map(({ id, section, before, after }) => ({
    id, section, ...(before === undefined ? {} : { before: snippet(before) }),
    ...(after === undefined ? {} : { after: snippet(after) }),
  }));
  // The existing output reader pages the retained changes by JSON pointer.
  return { changes, changeCount: changes.length };
}
