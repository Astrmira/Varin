import type { XmlDocument, XmlElement, XmlNode } from './xml.js';

export const WORD_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const nodes = (node: XmlDocument | XmlElement, name: string) =>
  Array.from(node.getElementsByTagName('*')).filter(element => element.localName === name);
export const wordElement = (document: XmlDocument, name: string) => document.createElementNS(WORD_NS, 'w:' + name);
export const wordAttr = (element: XmlElement, name: string, value: string) => element.setAttributeNS(WORD_NS, 'w:' + name, value);

export function wordRun(document: XmlDocument, value: string, properties?: XmlElement, deleted = false) {
  const run = wordElement(document, 'r');
  if (properties) run.appendChild(properties.cloneNode(true));
  const text = wordElement(document, deleted ? 'delText' : 't');
  text.setAttribute('xml:space', 'preserve');
  text.textContent = value;
  run.appendChild(text);
  return run;
}

/** Split original styled runs at a literal selection boundary. A run with fields,
 * drawings or breaks retains its contents and must be selected via the application. */
export function wordSelection(paragraph: XmlElement, selection?: string, all = false) {
  if (paragraph.localName !== 'p') throw new Error('Select a Word paragraph');
  const live = nodes(paragraph, 't').filter(leaf => {
    for (let current = leaf.parentNode; current && current !== paragraph; current = current.parentNode)
      if (current.localName === 'del') return false;
    return true;
  });
  const text = live.map(node => node.textContent ?? '').join('');
  const ranges: { start: number; end: number }[] = [];
  if (selection === undefined) ranges.push({ start: 0, end: text.length });
  else {
    if (!selection) throw new Error('Select nonempty text');
    for (let start = text.indexOf(selection); start !== -1; start = text.indexOf(selection, start + selection.length))
      ranges.push({ start, end: start + selection.length });
    if (!ranges.length || (!all && ranges.length > 1))
      throw new Error(ranges.length ? 'The text occurs more than once. Select a narrower passage.' : 'The selected text is absent from the paragraph');
  }
  // Inspect the entire selection before modifying any run.
  let cursor = 0;
  const parts = live.map(leaf => {
    const value = leaf.textContent ?? '', start = cursor;
    cursor += value.length;
    const run = leaf.parentNode as XmlElement;
    const overlap = ranges.filter(({ start: from, end }) => end > start && from < cursor);
    if (overlap.length && (run.localName !== 'r' || run.parentNode !== paragraph ||
      Array.from(run.childNodes).some(node => node.nodeType === 1 && node.localName !== 'rPr' && node !== leaf)))
      throw new Error('This selection crosses a field, hyperlink, tracked revision or non-text run; choose a plain text passage');
    return { run, value, start, overlap };
  });
  const document = paragraph.ownerDocument!;
  const selections = new Map<object, XmlElement[]>(ranges.map(range => [range, []]));
  for (const { run, value, start, overlap } of parts) {
    if (!overlap.length) continue;
    const properties = nodes(run, 'rPr')[0];
    let offset = 0;
    const split = (end: number) => {
      const piece = value.slice(offset, end);
      offset = end;
      if (!piece) return;
      const created = wordRun(document, piece, properties);
      paragraph.insertBefore(created, run);
      return created;
    };
    for (const range of overlap) {
      split(Math.max(0, range.start - start));
      const selected = split(Math.min(value.length, range.end - start));
      if (selected) selections.get(range)!.push(selected);
    }
    split(value.length);
    paragraph.removeChild(run);
  }
  return [...selections.values()];
}

export function applyWordRevision(paragraph: XmlElement, selection: string | undefined, replacement: string, all: boolean,
  revision: (node: XmlElement) => void) {
  const document = paragraph.ownerDocument!;
  for (const runs of wordSelection(paragraph, selection, all)) {
    const first = runs[0];
    if (first) {
      const deleted = wordElement(document, 'del');
      revision(deleted);
      paragraph.insertBefore(deleted, first);
      for (const run of runs) {
        const leaf = nodes(run, 't')[0]!;
        const old = wordElement(document, 'delText');
        old.setAttribute('xml:space', 'preserve');
        old.textContent = leaf.textContent;
        run.replaceChild(old, leaf);
        deleted.appendChild(run);
      }
      if (replacement) {
        const inserted = wordElement(document, 'ins');
        revision(inserted);
        inserted.appendChild(wordRun(document, replacement, nodes(first, 'rPr')[0]));
        paragraph.insertBefore(inserted, deleted.nextSibling);
      }
    } else if (replacement) {
      const inserted = wordElement(document, 'ins');
      revision(inserted);
      inserted.appendChild(wordRun(document, replacement));
      paragraph.appendChild(inserted);
    }
  }
}

export function resolveWordRevisions(target: XmlElement, decision: 'accept' | 'reject', author?: string) {
  const revisions = [...nodes(target, 'ins'), ...nodes(target, 'del')].reverse().filter(node =>
    author === undefined || node.getAttributeNS(WORD_NS, 'author') === author);
  for (const revision of revisions) {
    const parent = revision.parentNode;
    if (!parent) continue;
    const deletion = revision.localName === 'del';
    if (decision === (deletion ? 'reject' : 'accept')) {
      if (deletion) for (const old of nodes(revision, 'delText')) {
        const text = wordElement(revision.ownerDocument!, 't');
        text.setAttribute('xml:space', 'preserve'); text.textContent = old.textContent;
        old.parentNode!.replaceChild(text, old);
      }
      while (revision.firstChild) parent.insertBefore(revision.firstChild, revision);
    }
    parent.removeChild(revision);
  }
  return revisions.length;
}

export function markWordComment(paragraph: XmlElement, id: string, selection?: string) {
  const document = paragraph.ownerDocument!;
  const start = wordElement(document, 'commentRangeStart'), end = wordElement(document, 'commentRangeEnd');
  const marker = wordElement(document, 'commentReference'), run = wordElement(document, 'r');
  for (const node of [start, end, marker]) wordAttr(node, 'id', id);
  run.appendChild(marker);
  let first: XmlNode | null | undefined, after: XmlNode | null | undefined;
  if (selection !== undefined) {
    const [runs] = wordSelection(paragraph, selection);
    first = runs?.[0];
    after = runs?.at(-1)?.nextSibling;
  } else first = Array.from(paragraph.childNodes).find(node => node.localName !== 'pPr');
  paragraph.insertBefore(start, first ?? null);
  paragraph.insertBefore(end, after ?? null);
  paragraph.insertBefore(run, after ?? null);
}
