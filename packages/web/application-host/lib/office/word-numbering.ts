import type { XmlDocument, XmlElement } from './xml.js';

const list = (node: XmlDocument | XmlElement, name: string) =>
  Array.from(node.getElementsByTagName('*')).filter(element => element.localName === name);
const attr = (node: XmlElement | undefined, name: string) => node?.getAttribute('w:' + name) || node?.getAttribute(name) || '';
const value = (node: XmlElement, name: string) => attr(list(node, name)[0], 'val');

function label(value: number, format: string): string {
  if (format === 'decimalZero') return String(value).padStart(2, '0');
  if (format === 'lowerLetter' || format === 'upperLetter') {
    const letter = String.fromCharCode((format === 'lowerLetter' ? 97 : 65) + (value - 1) % 26);
    return letter.repeat(Math.ceil(value / 26));
  }
  if (['chineseCounting', 'chineseCountingThousand', 'ideographTraditional', 'ideographDigital'].includes(format) && value < 10000) {
    const digits = '〇一二三四五六七八九', units = ['', '十', '百', '千'];
    if (format === 'ideographDigital') return [...String(value)].map(digit => digits[Number(digit)]).join('');
    let result = '', zero = false;
    for (let i = 3; i >= 0; i--) {
      const digit = Math.floor(value / 10 ** i) % 10;
      if (!digit) { zero ||= !!result; continue; }
      if (zero) result += '零';
      if (digit !== 1 || i !== 1 || result) result += digits[digit];
      result += units[i]; zero = false;
    }
    return result || '零';
  }
  if (format === 'lowerRoman' || format === 'upperRoman') {
    let roman = '', remaining = value;
    if (remaining < 4000) for (const [size, token] of [[1000,'M'],[900,'CM'],[500,'D'],[400,'CD'],[100,'C'],[90,'XC'],[50,'L'],[40,'XL'],[10,'X'],[9,'IX'],[5,'V'],[4,'IV'],[1,'I']] as const) {
      while (remaining >= size) { roman += token; remaining -= size; }
    }
    if (roman) return format === 'lowerRoman' ? roman.toLowerCase() : roman;
  }
  return String(value);
}

export function wordNumberLabels(document?: XmlDocument) {
  const instances = new Map(document ? list(document, 'num').map(node => [attr(node, 'numId'), node]) : []);
  const definitions = new Map(document ? list(document, 'abstractNum').map(node => [attr(node, 'abstractNumId'), node]) : []);
  const counters = new Map<string, number[]>();
  return (paragraph: XmlElement): string => {
    const props = list(paragraph, 'numPr')[0];
    if (!props) return '';
    const id = value(props, 'numId'), instance = instances.get(id);
    const definition = instance && definitions.get(value(instance, 'abstractNumId'));
    if (!instance || !definition) return '';
    const level = Number(value(props, 'ilvl') || 0);
    if (!Number.isInteger(level) || level < 0 || level > 8) return '';
    const getLevel = (index: number) => {
      const override = list(instance, 'lvlOverride').find(node => attr(node, 'ilvl') === String(index));
      const level = (override && list(override, 'lvl')[0]) ?? list(definition, 'lvl').find(node => attr(node, 'ilvl') === String(index));
      const start = (override && value(override, 'startOverride')) || (level && value(level, 'start'));
      return { start: Number(start || 1), format: level ? value(level, 'numFmt') : '', template: level ? value(level, 'lvlText') : '' };
    };
    const current = getLevel(level);
    const numbers = counters.get(id) ?? [];
    numbers.length = level + 1;
    numbers[level] = (numbers[level] ?? current.start - 1) + 1;
    counters.set(id, numbers);
    return current.template.replace(/%([1-9])/g, (_, digit: string) => {
      const index = Number(digit) - 1, referenced = getLevel(index);
      return label(numbers[index] ?? referenced.start, referenced.format);
    });
  };
}
