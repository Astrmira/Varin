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

const propertyRevision = new Set(['rPrChange', 'pPrChange', 'tblPrChange', 'tblPrExChange', 'tblGridChange', 'trPrChange', 'tcPrChange', 'sectPrChange']);
const moveRevision = new Set(['moveFrom', 'moveTo']);
const cellRevision = new Set(['cellIns', 'cellDel', 'cellMerge']);
const revisionKind = (name: string) => name === 'ins' || name === 'del' || moveRevision.has(name) || cellRevision.has(name) || propertyRevision.has(name);
const wordAttribute = (node: XmlElement, name: string) => node.getAttributeNS(WORD_NS, name);
export const hasWordRevisions = (document: XmlDocument) => Array.from(document.getElementsByTagNameNS(WORD_NS, '*')).some(node => revisionKind(node.localName));
export const wordRevisionDetails = (element: XmlElement) => Array.from(element.getElementsByTagNameNS(WORD_NS, '*')).filter(node => revisionKind(node.localName)).map(revision => ({
  kind: revision.localName, author: wordAttribute(revision, 'author') ?? '',
  text: nodes(revision, revision.localName === 'del' || revision.localName === 'moveFrom' ? 'delText' : 't').map(node => node.textContent ?? '').join(''),
}));

function mergeParagraphMark(paragraph: XmlElement) {
  let sibling = paragraph.nextSibling;
  while (sibling && sibling.nodeType !== 1) sibling = sibling.nextSibling;
  if (sibling?.localName !== 'p') return;
  const next = sibling as XmlElement;
  const props = Array.from(next.childNodes).find(child => child.localName === 'pPr');
  const before = props?.nextSibling ?? (props ? null : next.firstChild);
  for (const child of Array.from(paragraph.childNodes)) if (child.localName !== 'pPr') next.insertBefore(child, before);
  paragraph.parentNode!.removeChild(paragraph);
}

export function resolveWordRevisions(target: XmlElement, decision: 'accept' | 'reject', author?: string) {
  const document = target.ownerDocument;
  const selected = Array.from(target.getElementsByTagNameNS(WORD_NS, '*'));
  const documentOrder = Array.from(document.getElementsByTagNameNS(WORD_NS, '*'));
  const revisions = new Set(selected.filter(node => revisionKind(node.localName) && (author === undefined || wordAttribute(node, 'author') === author)));
  const moves = new Map<string, XmlElement[]>();
  const ranges = new Map<string, { name: string; elements: XmlElement[] }>();
  for (const node of documentOrder) {
    const boundary = /^(moveFrom|moveTo)Range(Start|End)$/.exec(node.localName);
    if (boundary) {
      const key = `${boundary[1]}:${wordAttribute(node, 'id')}`;
      if (boundary[2] === 'Start') {
        const name = wordAttribute(node, 'name');
        if (!name) continue;
        const elements = [node];
        ranges.set(key, { name, elements });
      } else {
        const range = ranges.get(key);
        if (!range) continue;
        moves.set(range.name, [...(moves.get(range.name) ?? []), ...range.elements, node]);
        ranges.delete(key);
      }
    } else if (moveRevision.has(node.localName)) {
      for (const [key, range] of ranges) if (key.startsWith(`${node.localName}:`)) range.elements.push(node);
    }
  }
  const selectedMoveMarkers = new Set<XmlElement>();
  for (const pair of moves.values()) if (pair.some(node => revisions.has(node))) {
    for (const node of pair) (moveRevision.has(node.localName) ? revisions : selectedMoveMarkers).add(node);
  }
  // Resolve nested tracked runs before their enclosing structures or move ranges.
  for (const revision of documentOrder.reverse()) {
    if (!revisions.has(revision)) continue;
    const parent = revision.parentNode;
    if (!parent) continue;
    const name = revision.localName;
    if (propertyRevision.has(name)) {
      if (decision === 'reject') {
        const old = Array.from(revision.childNodes).find(node => node.localName === parent.localName);
        if (!old) throw new Error(`The tracked ${parent.localName} properties are missing their original value`);
        parent.parentNode!.replaceChild(old, parent);
      } else parent.removeChild(revision);
      continue;
    }
    if (name === 'cellMerge') {
      const previous = wordAttribute(revision, decision === 'reject' ? 'vMergeOrig' : 'vMerge');
      const current = nodes(parent, 'vMerge')[0];
      if (current) parent.removeChild(current);
      if (previous === 'cont' || previous === 'rest') {
        const merge = wordElement(document, 'vMerge');
        wordAttr(merge, 'val', previous === 'cont' ? 'continue' : 'restart');
        parent.insertBefore(merge, revision);
      }
      parent.removeChild(revision);
      continue;
    }
    const deletion = name === 'del' || name === 'moveFrom' || name === 'cellDel';
    const keep = decision === (deletion ? 'reject' : 'accept');
    if (parent.localName === 'trPr' || cellRevision.has(name)) {
      const container = parent.parentNode;
      if (!keep && container?.parentNode) container.parentNode.removeChild(container);
      else parent.removeChild(revision);
      continue;
    }
    if (parent.localName === 'rPr' && parent.parentNode?.localName === 'pPr' && parent.parentNode.parentNode?.localName === 'p') {
      parent.removeChild(revision);
      if (!keep) mergeParagraphMark(parent.parentNode.parentNode);
      continue;
    }
    if (keep) {
      if (deletion) for (const leaf of [...nodes(revision, 'delText'), ...nodes(revision, 'delInstrText')]) {
        const text = wordElement(document, leaf.localName === 'delText' ? 't' : 'instrText');
        text.setAttribute('xml:space', 'preserve'); text.textContent = leaf.textContent;
        leaf.parentNode!.replaceChild(text, leaf);
      }
      while (revision.firstChild) parent.insertBefore(revision.firstChild, revision);
    }
    parent.removeChild(revision);
  }
  for (const marker of selectedMoveMarkers) marker.parentNode?.removeChild(marker);
  return revisions.size;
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
