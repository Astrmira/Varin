import React from 'react';
import type { OfficeObject } from '@varin/protocol';
import { useI18n } from '@/lib/i18n';

const columnNumber = (name: string) => [...name].reduce((sum, char) => sum * 26 + char.charCodeAt(0) - 64, 0);
const directions: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
function point(address: string) {
  const cell = /^([A-Z]+)([1-9]\d*)$/.exec(address);
  return cell ? { address, column: cell[1]!, row: Number(cell[2]), x: columnNumber(cell[1]!) } : undefined;
}
function rectangle(first: string, last: string) {
  const a = point(first), b = point(last);
  if (!a || !b) return undefined;
  const left = a.x <= b.x ? a : b, right = a.x <= b.x ? b : a;
  const top = Math.min(a.row, b.row), bottom = Math.max(a.row, b.row);
  return { left: left.x, right: right.x, top, bottom,
    address: a.address === b.address ? a.address : `${left.column}${top}:${right.column}${bottom}` };
}

export function OfficeWorksheetGrid({ cells, changed, range, onRangeChange, onQuote }: {
  cells: OfficeObject[];
  changed: ReadonlySet<string>;
  range: string;
  onRangeChange?: (range: string) => void;
  onQuote?: (cell: OfficeObject) => void;
}) {
  const { t } = useI18n();
  const table = React.useRef<HTMLTableElement>(null);
  const drag = React.useRef<{ pointerId: number; anchor: string; last: string } | null>(null);
  const anchor = React.useRef<string | undefined>(undefined);
  const [active, setActive] = React.useState('');
  const { columns, rows, byAddress } = React.useMemo(() => {
    const spreadsheet = cells.flatMap(cell => {
      const location = point(cell.address ?? '');
      return location ? [{ ...location, cell }] : [];
    });
    return {
      columns: [...new Set(spreadsheet.map(cell => cell.column))].sort((a, b) => columnNumber(a) - columnNumber(b)),
      rows: [...new Set(spreadsheet.map(cell => cell.row))].sort((a, b) => a - b),
      byAddress: new Map(spreadsheet.map(cell => [cell.address, cell.cell])),
    };
  }, [cells]);
  const [first, last = first] = range.trim().toUpperCase().split(':');
  const selected = first && last ? rectangle(first, last) : undefined;
  const focus = (address: string) => table.current?.querySelector<HTMLElement>(`[data-cell-address="${address}"]`)?.focus({ preventScroll: true });
  const addressAt = (target: Element | null) => {
    const cell = target?.closest<HTMLElement>('[data-cell-address]');
    return cell && table.current?.contains(cell) ? cell.dataset.cellAddress : undefined;
  };
  const select = (from: string, to = from) => {
    const next = rectangle(from, to);
    if (next) onRangeChange?.(next.address);
  };
  const move = (event: React.KeyboardEvent<HTMLTableCellElement>, address: string, columnIndex: number, rowIndex: number) => {
    if (!onRangeChange || event.target !== event.currentTarget) return;
    if (event.key === 'Escape' && selected) { event.preventDefault(); anchor.current = undefined; onRangeChange(''); return; }
    const direction = directions[event.key];
    if (!direction) return;
    event.preventDefault();
    const column = columns[columnIndex + direction[0]], row = rows[rowIndex + direction[1]];
    if (column === undefined || row === undefined) return;
    const next = `${column}${row}`;
    const from = event.shiftKey && selected ? anchor.current ?? address : next;
    anchor.current = from;
    select(from, next);
    const target = table.current?.querySelector<HTMLElement>(`[data-cell-address="${next}"]`);
    target?.focus();
    target?.scrollIntoView?.({ block:'nearest', inline:'nearest' });
  };
  const activeCell = point(active);
  const focused = activeCell && columns.includes(activeCell.column) && rows.includes(activeCell.row) ? active : `${columns[0]}${rows[0]}`;
  return <table ref={table} role={onRangeChange ? 'grid' : undefined}
    className={`border-collapse text-sm ${onRangeChange ? 'select-none' : ''}`}
    onPointerDown={event => {
      if (!onRangeChange || event.button !== 0 || event.pointerType === 'touch' || (event.target as HTMLElement).closest('button')) return;
      const address = addressAt(event.target as Element);
      if (!address) return;
      event.preventDefault();
      const from = event.shiftKey && selected ? anchor.current ?? address : address;
      anchor.current = from;
      drag.current = { pointerId: event.pointerId, anchor: from, last: address };
      event.currentTarget.setPointerCapture?.(event.pointerId);
      focus(address);
      select(from, address);
    }}
    onPointerMove={event => {
      const selection = drag.current;
      if (!selection || selection.pointerId !== event.pointerId) return;
      const hit = event.currentTarget.ownerDocument.elementFromPoint?.(event.clientX, event.clientY) ?? event.target as Element;
      const address = addressAt(hit);
      if (!address || address === selection.last) return;
      selection.last = address;
      select(selection.anchor, address);
    }}
    onLostPointerCapture={() => { drag.current = null; }}
    onPointerUp={event => {
      const selection = drag.current;
      if (selection?.pointerId !== event.pointerId) return;
      drag.current = null;
      focus(selection.last);
    }}
    onPointerCancel={() => { drag.current = null; }}
    onClick={event => {
      if (!onRangeChange || !('pointerType' in event.nativeEvent) || event.nativeEvent.pointerType !== 'touch'
        || (event.target as HTMLElement).closest('button')) return;
      const address = addressAt(event.target as Element);
      if (address) { anchor.current = address; focus(address); select(address); }
    }}>
    <thead className="sticky top-0 z-10 bg-background"><tr><th className="border border-border/50 px-2 py-1" />
      {columns.map(column => <th key={column} scope="col" className="min-w-28 border border-border/50 px-3 py-1 text-left font-medium">{column}</th>)}
    </tr></thead>
    <tbody>{rows.map((row, rowIndex) => <tr key={row}>
      <th scope="row" className="sticky left-0 border border-border/50 bg-background px-2 py-2 font-normal text-muted-foreground">{row}</th>
      {columns.map((column, columnIndex) => {
        const address = `${column}${row}`, cell = byAddress.get(address), x = columnNumber(column);
        const inRange = Boolean(selected && row >= selected.top && row <= selected.bottom && x >= selected.left && x <= selected.right);
        return <td key={column} data-cell-address={address} data-office-anchor={cell?.anchor ?? cell?.id}
          tabIndex={onRangeChange ? focused === address ? 0 : -1 : undefined} aria-selected={onRangeChange ? inRange : undefined}
          onFocus={() => setActive(address)} onKeyDown={event => move(event, address, columnIndex, rowIndex)}
          className={`group relative min-w-28 max-w-72 whitespace-pre-wrap break-words border border-border/50 px-3 py-2 align-top focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${inRange ? 'bg-primary/15' : cell && changed.has(cell.anchor ?? cell.id) ? 'bg-accent/20' : ''}`}>
          {cell?.formula ? <><div className="font-mono text-xs text-muted-foreground">={cell.formula.text}</div>
            <div title={t(cell.calculation === 'needs-recalculation' ? 'office.reader.needsRecalculation' : 'office.reader.cachedValue')}>
              {cell.cachedValue === null ? <span className="text-xs text-muted-foreground">{t('office.reader.needsRecalculation')}</span> : cell.displayValue ?? String(cell.cachedValue ?? '')}
            </div></> : cell?.displayValue ?? String(cell?.value ?? '')}
          {cell && onQuote && <button type="button" aria-label={t('office.reader.quote')} onClick={() => onQuote(cell)}
            className="ml-2 text-xs text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100">↗</button>}
        </td>;
      })}
    </tr>)}</tbody>
  </table>;
}
