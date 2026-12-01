import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { identifyOfficeFile, nativeLegacyOfficeEligible } from './formats.js';

const { utils, write } = createRequire(import.meta.url)('cfb') as typeof import('cfb');
const compoundFile = (streams: Record<string, Buffer>) => {
  const file = utils.cfb_new();
  for (const [name, bytes] of Object.entries(streams)) utils.cfb_add(file, name, bytes);
  return write(file, { type:'buffer' }) as Buffer;
};

it('recognizes ordinary legacy XLS and excludes XLM and external BIFF workbook links from desktop conversion', () => {
  const record = (kind: number, body: Buffer) => {
    const header = Buffer.alloc(4);
    header.writeUInt16LE(kind); header.writeUInt16LE(body.length, 2);
    return Buffer.concat([header, body]);
  };
  const bof = record(0x0809, Buffer.from([0, 6, 5, 0]));
  const workbook = (body: Buffer) => compoundFile({ Workbook: Buffer.concat([bof, body, record(0x0a, Buffer.alloc(0))]) });
  const safe = workbook(record(0x0085, Buffer.alloc(6)));
  expect(identifyOfficeFile(safe)).toBe('xls');
  expect(nativeLegacyOfficeEligible(safe, 'xls')).toBe(true);
  expect(nativeLegacyOfficeEligible(workbook(record(0x0085, Buffer.from([0,0,0,0,0,1]))), 'xls')).toBe(false);
  expect(nativeLegacyOfficeEligible(workbook(record(0x01ae, Buffer.from([1,0,3,0]))), 'xls')).toBe(false);
  expect(nativeLegacyOfficeEligible(workbook(record(0x002f, Buffer.alloc(2))), 'xls')).toBe(false);
});

it('admits legacy DOC and PPT candidates with local data and identifies their linked variants', () => {
  const doc = Buffer.alloc(512);
  doc.writeUInt16LE(0xa5ec);
  doc.writeUInt16LE(14, 32); // FibRgW word count.
  doc.writeUInt16LE(22, 62); // FibRgLw double-word count.
  doc.writeUInt16LE(93, 152); // Number of fc/lcb pairs.
  const table = Buffer.alloc(18);
  table.writeUInt16LE(0xffff); table.writeUInt16LE(18, 2);
  doc.writeUInt32LE(table.length, 154 + 32 * 8 + 4);
  expect(nativeLegacyOfficeEligible(compoundFile({ WordDocument:doc, '0Table':table }), 'doc')).toBe(true);
  table.writeUInt16LE(4, 8);
  expect(nativeLegacyOfficeEligible(compoundFile({ WordDocument:doc, '0Table':table }), 'doc')).toBe(false);

  const ppt = Buffer.alloc(8);
  const presentation = () => compoundFile({ 'PowerPoint Document':ppt, 'Current User':Buffer.alloc(24) });
  ppt.writeUInt16LE(0x03e8, 2);
  expect(nativeLegacyOfficeEligible(presentation(), 'ppt')).toBe(true);
  ppt.writeUInt16LE(0x0fce, 2);
  expect(nativeLegacyOfficeEligible(presentation(), 'ppt')).toBe(false);
});
