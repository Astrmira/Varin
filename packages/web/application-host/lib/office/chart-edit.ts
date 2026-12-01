import type { OfficeEdit } from '@varin/protocol';
import type { XmlDocument, XmlElement } from './xml.js';
import { addressOf } from './worksheet-address.js';

type Series = Extract<OfficeEdit, { action: 'update_chart' }>['series'];
const namespace = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const children = (node: XmlElement, name: string) => Array.from(node.childNodes)
  .filter((child): child is XmlElement => child.nodeType === 1 && child.localName === name);
const first = (node: XmlElement, name: string) => children(node, name)[0];

export function chartDataSheets(doc: XmlDocument): string[] {
  return Array.from(doc.getElementsByTagNameNS(namespace, 'f')).flatMap(reference => {
    const match = /^('(?:[^']|'')*'|[^!]+)!/.exec(reference.textContent ?? '');
    return match ? [match[1]!.replace(/^'(.*)'$/, '$1').replace(/''/g, "'")] : [];
  });
}

export function replaceChartData(doc: XmlDocument, series: Series, sheet?: string): OfficeEdit[] {
  const plot = Array.from(doc.getElementsByTagNameNS(namespace, 'plotArea'))[0];
  const groups = plot ? Array.from(plot.childNodes).filter((node): node is XmlElement => node.nodeType === 1 && children(node as XmlElement, 'ser').length > 0) : [];
  const existing = groups.flatMap(group => children(group, 'ser'));
  if (!existing.length || !series.length) throw new Error('An editable chart needs at least one series');
  if (groups.length > 1 && existing.length !== series.length)
    throw new Error('For a combination chart, supply one series per existing plot position');
  const element = (name: string, text?: string) => {
    const node = doc.createElementNS(namespace, 'c:' + name);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const indexed = (name: string, value: number) => {
    const node = element(name);
    node.setAttribute('val', String(value));
    return node;
  };
  const seriesTemplate = existing.at(-1)!;
  const edits: OfficeEdit[] = [];
  for (const [index, update] of series.entries()) {
    if (update.categories.length !== update.values.length || !update.values.length)
      throw new Error('Each chart series needs at least one category and a value for every category');
    const item = existing[index] ?? seriesTemplate.cloneNode(true) as XmlElement;
    if (index >= existing.length) {
      const group = groups.at(-1)!;
      const following = children(group, 'ser').at(-1)!.nextSibling;
      group.insertBefore(item, following);
      for (const name of ['idx', 'order']) first(item, name)?.setAttribute('val', String(index));
    }
    const numericCategories = !!first(item, 'xVal');
    const categoryNode = first(item, numericCategories ? 'xVal' : 'cat');
    const valueNode = first(item, numericCategories ? 'yVal' : 'val');
    if (!categoryNode || !valueNode) throw new Error('The chart series must have category and value axes');
    const categories = numericCategories ? update.categories.map(label => {
      if (!label.trim() || !Number.isFinite(Number(label))) throw new Error('A scatter chart needs numeric X values');
      return Number(label);
    }) : update.categories;
    const categoryColumn = index * 2 + 1, valueColumn = categoryColumn + 1;
    const range = (row: number, column: number, count: number) => {
      const absolute = (at: number) => addressOf(at, column).replace(/^([A-Z]+)(\d+)$/, '$$$1$$$2');
      return `'${sheet!.replaceAll("'", "''")}'!${absolute(row)}${count > 1 ? ':' + absolute(row + count - 1) : ''}`;
    };
    const set = (node: XmlElement, rows: readonly (string | number)[], number: boolean, row: number, column: number) => {
      const kind = number ? 'num' : 'str';
      const oldCache = Array.from(node.getElementsByTagNameNS(namespace, 'numCache'))[0] ?? first(node, 'numLit');
      const code = oldCache && first(oldCache, 'formatCode')?.textContent;
      while (node.firstChild) node.removeChild(node.firstChild);
      if (node.localName === 'tx' && !sheet) { node.appendChild(element('v', String(rows[0]))); return; }
      const cache = element(kind + (sheet ? 'Cache' : 'Lit'));
      if (number) cache.appendChild(element('formatCode', code || 'General'));
      cache.appendChild(indexed('ptCount', rows.length));
      for (const [position, value] of rows.entries()) {
        const point = element('pt');
        point.setAttribute('idx', String(position));
        point.appendChild(element('v', String(value)));
        cache.appendChild(point);
      }
      if (sheet) {
        const reference = element(kind + 'Ref');
        reference.appendChild(element('f', range(row, column, rows.length)));
        reference.appendChild(cache);
        node.appendChild(reference);
        edits.push({ action: 'set_cells', sheet, start: addressOf(row, column), values: rows.map(value => [value]) });
      } else node.appendChild(cache);
    };
    const name = first(item, 'tx') ?? element('tx');
    if (!name.parentNode) item.insertBefore(name, first(item, 'order')?.nextSibling ?? item.firstChild);
    set(name, [update.name], false, 1, valueColumn);
    set(categoryNode, categories, numericCategories, 2, categoryColumn);
    set(valueNode, update.values, true, 2, valueColumn);
    for (const point of [...children(item, 'dPt'), ...children(first(item, 'dLbls') ?? item, 'dLbl')]) {
      if (Number(first(point, 'idx')?.getAttribute('val')) >= update.values.length) point.parentNode!.removeChild(point);
    }
  }
  for (const item of existing.slice(series.length)) item.parentNode!.removeChild(item);
  return edits;
}
