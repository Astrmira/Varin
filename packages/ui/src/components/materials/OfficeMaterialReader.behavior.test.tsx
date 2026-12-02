import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { expect, it, vi } from 'vitest';
import type { OfficeObject, OfficeReadResult } from '@varin/protocol';
import { formatOfficeMaterialCitationUrl } from '@/lib/materials/pdfMaterialCitation';
import { OfficeMaterialReader, type OfficeQuote } from './OfficeMaterialReader';
import type { PdfMaterialReaderPort } from './PdfMaterialReader';

vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('./PdfMaterialReader', () => ({ PdfMaterialReader: () => null }));

it('quotes a dragged worksheet rectangle, including data read from the retained revision', async () => {
  const { document, window } = parseHTML('<!doctype html><html><body></body></html>');
  for (const [name, value] of Object.entries({ document, window, HTMLElement:window.HTMLElement,
    Element:window.Element, Node:window.Node, IS_REACT_ACT_ENVIRONMENT:true })) vi.stubGlobal(name, value);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const section = { id:'xl/worksheets/sheet1.xml', name:'Data', kind:'worksheet' as const };
  const cell = (address: string, value: number): OfficeObject => ({ kind:'cell', id:`sheet1:${address}`, address, value });
  const visible = [cell('A1', 10), cell('B1', 20), cell('B2', 30), cell('C2', 40)];
  const read = vi.fn<PdfMaterialReaderPort['read']>(async ({ office }) => {
    const response: OfficeReadResult = { status:'ok', format:'xlsx', revision:'rev', sections:[section],
      ...(office?.view === 'overview' ? {} : { objects: office?.range ? visible.slice(0, 3) : visible }) };
    return { status:'ok', office:response, snapshot:{ snapshotId:'pinned' } } as Awaited<ReturnType<PdfMaterialReaderPort['read']>>;
  });
  const reader: PdfMaterialReaderPort = { key:'fixture', read, isCurrent:() => true };
  const onQuote = vi.fn<(quote: OfficeQuote) => void>();
  const pointer = (type: string, address: string) => {
    const target = container.querySelector(`[data-cell-address="${address}"]`)!;
    target.dispatchEvent(Object.assign(new window.Event(type, { bubbles:true, cancelable:true }), {
      pointerId:1, pointerType:'mouse', button:0, clientX:0, clientY:0,
    }));
  };
  try {
    await act(async () => root.render(<OfficeMaterialReader reader={reader} title="Report" snapshotId="pinned" presentation="inline" onQuote={onQuote} />));
    await act(async () => { pointer('pointerdown', 'B2'); pointer('pointermove', 'A1'); pointer('pointerup', 'A1'); });
    expect(container.querySelector<HTMLInputElement>('[aria-label="office.reader.quoteRange"]')?.value).toBe('A1:B2');
    expect(Array.from(container.querySelectorAll('[aria-selected="true"][data-cell-address]'), cell => cell.getAttribute('data-cell-address')))
      .toEqual(['A1', 'B1', 'A2', 'B2']);
    const quote = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'office.reader.quoteSelection')!;
    await act(async () => { quote.dispatchEvent(new window.Event('click', { bubbles:true })); });
    expect(read).toHaveBeenLastCalledWith({ snapshotId:'pinned', view:'structure', office:{ view:'content', section:section.id, range:'A1:B2', offset:0, limit:1000 } }, expect.any(AbortSignal));
    expect(onQuote.mock.calls[0]?.[0]).toMatchObject({ snapshotId:'pinned', section:section.id, range:'A1:B2', text:'A1:B2\nA1: 10\tB1: 20\nB2: 30' });
    const link = new URL(formatOfficeMaterialCitationUrl(onQuote.mock.calls[0]![0]));
    expect(link.searchParams.get('range')).toBe('A1:B2');
    await act(async () => root.render(<OfficeMaterialReader reader={reader} title="Report" snapshotId="pinned" presentation="inline"
      initialSection={section.id} initialRange={link.searchParams.get('range')!} onQuote={onQuote} />));
    expect(read).toHaveBeenLastCalledWith({ snapshotId:'pinned', view:'structure',
      office:{ view:'content', section:section.id, range:'A1:B2', offset:0, limit:100 } }, expect.any(AbortSignal));
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
