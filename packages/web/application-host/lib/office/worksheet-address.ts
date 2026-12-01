export function coordinates(address: string): { row: number; column: number } {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/i.exec(address);
  if (!match) throw new Error(`Invalid worksheet address: ${address}`);
  const position = { row: Number(match[2]), column: [...match[1]!.toUpperCase()].reduce((column, char) => column * 26 + char.charCodeAt(0) - 64, 0) };
  if (position.row > 1048576 || position.column > 16384) throw new Error(`Worksheet address outside Excel grid: ${address}`);
  return position;
}

export function addressOf(row: number, column: number): string {
  if (row < 1 || column < 1 || row > 1048576 || column > 16384) throw new Error('A relative reference would leave the Excel grid');
  let letters = '';
  for (let rest = column; rest > 0; rest = Math.floor((rest - 1) / 26)) letters = String.fromCharCode(65 + (rest - 1) % 26) + letters;
  return letters + row;
}

export function worksheetRange(range: string) {
  const [start, end = start, ...extra] = range.split(':');
  if (!start || !end || extra.length) throw new Error(`Invalid worksheet range: ${range}`);
  const from = coordinates(start), to = coordinates(end);
  if (to.row < from.row || to.column < from.column) throw new Error(`Invalid worksheet range: ${range}`);
  return { from, to };
}

function relativeFormula(formula: string, reference: (address: string) => string): string {
  const tokens = /"(?:[^"]|"")*"|'(?:[^']|'')*'(?=!)|[\p{L}_][\p{L}\p{N}_.]*(?=!)|\$?[A-Z]{1,3}\$?[1-9]\d{0,6}|[\p{L}\p{N}_.]+|[[\]]|./giu;
  let consumed = 0;
  const translated = formula.replace(tokens, (token, index: number) => {
    if (index !== consumed) throw new Error('The formula contains an unsupported line break');
    consumed += token.length;
    if (token === '[' || token === ']') throw new Error('Structured, R1C1 and external references need an Office engine');
    if (token.startsWith('"')) return token;
    if (token.startsWith("'") && /[\[\]:]/.test(token)) throw new Error('External and 3D references need an Office engine');
    if (token === ':' && /^[\p{L}_][\p{L}\p{N}_.]*!/u.test(formula.slice(consumed)))
      throw new Error('A 3D reference needs an Office engine');
    if (/^(?:\$?[A-Z]{1,3}|\$?[1-9]\d*)$/i.test(token)
      && (formula[consumed] === ':' || formula[index - 1] === ':'))
      throw new Error('Whole-row and whole-column references need an Office engine');
    if (/^\$?[A-Z]{1,3}\$?[1-9]\d{0,6}$/i.test(token) && !/[\p{L}\p{N}_.!(]/u.test(formula[consumed] ?? '')) {
      let isAddress = true;
      try { coordinates(token); } catch { isAddress = false; }
      if (isAddress) return reference(token);
    }
    return token;
  });
  if (consumed !== formula.length) throw new Error('The formula contains unsupported syntax');
  return translated;
}

export function translateFormula(formula: string, rowDelta: number, columnDelta: number): string {
  return relativeFormula(formula, address => {
    const position = coordinates(address);
    const fixedColumn = address.startsWith('$'), fixedRow = /\$\d+$/.test(address);
    const translated = addressOf(position.row + (fixedRow ? 0 : rowDelta), position.column + (fixedColumn ? 0 : columnDelta));
    return translated.replace(/^([A-Z]+)(\d+)$/, (_, column, row) => (fixedColumn ? '$' : '') + column + (fixedRow ? '$' : '') + row);
  });
}

export function formulaPattern(formula: string, address: string): string {
  const cell = coordinates(address);
  try {
    return relativeFormula(formula, ref => {
      const at = coordinates(ref);
      return `R${/\$\d+$/.test(ref) ? at.row : '[' + (at.row - cell.row) + ']'}C${ref.startsWith('$') ? at.column : '[' + (at.column - cell.column) + ']'}`;
    });
  } catch { return formula; }
}
