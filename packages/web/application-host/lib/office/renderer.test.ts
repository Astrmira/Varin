import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as commands from '../process/run-command.js';
import { createOfficeFile } from './create.js';
import { OfficePackage } from './package.js';
import { createOfficeRenderer, type OfficeRenderer } from './renderer.js';
import { createOfficePageComparison } from './page-comparison.js';
import { makePdf } from '../materials/pdf-test-fixture.js';

it('uses the discovered UNO interpreter for a structural edit and reuses the executable version', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'varin-office-render-test-'));
  const document = await createOfficeFile({ format:'xlsx', sheets:[{ name:'Before', rows:[[1]] }] }, async () => Buffer.alloc(0));
  const template = new OfficePackage(document).edit([], { output:'xltm' }).bytes;
  const candidate = new OfficePackage(document).edit([], { output:'xlsm' }).bytes;
  const plan = [{ action:'rename_sheet' as const, sheet:'Before', name:'After' }];
  vi.stubEnv('VARIN_LIBREOFFICE_PYTHON', process.execPath);
  const run = vi.spyOn(commands, 'runOwnedCommand').mockImplementation(async (_spawn, binary, args) => {
    expect(binary).toBe(process.execPath);
    if (args[0] === '--version') return { stdout:'LibreOffice fixture 1', stderr:'' };
    if (args[0] === '-c') { expect(args[1]).toBe('import uno'); return { stdout:'', stderr:'' }; }
    expect(path.basename(args[0]!)).toBe('office_candidate.py');
    expect(path.extname(args[3]!)).toBe('.xltm');
    expect(path.extname(args[4]!)).toBe('.xlsm');
    expect(await readFile(path.join(args[2]!, 'user', 'registrymodifications.xcu'), 'utf8')).toContain(
      '<item oor:path="/org.openoffice.Office.Calc/Filter/Import/VBA"><prop oor:name="Save" oor:op="fuse"><value>true</value></prop><prop oor:name="Executable" oor:op="fuse"><value>false</value></prop>',
    );
    expect(JSON.parse(await readFile(args[5]!, 'utf8'))).toEqual(plan);
    await writeFile(args[4]!, candidate);
    return { stdout:'', stderr:'' };
  });
  try {
    const renderer = createOfficeRenderer({ temporaryRoot:root, command:() => process.execPath, preferredEngine:() => 'libreoffice',
      spawn:async () => { throw new Error('Use the managed command fixture'); } });
    expect(await renderer.conversionVersion('xls')).toContain('LibreOffice fixture 1');
    expect(await renderer.convert(template, 'xltm', 'xlsm', undefined, plan)).toMatchObject({ bytes:candidate, recalculated:true });
    expect(run.mock.calls.map(call => path.basename(call[2][0]!))).toEqual(['--version', '-c', 'office_candidate.py']);
  } finally {
    run.mockRestore(); vi.unstubAllEnvs();
    await rm(root, { recursive:true, force:true });
  }
});

it('reuses rendered comparison pages until the conversion engine version changes', async () => {
  const document = async (text: string) => createOfficeFile({ format:'docx', blocks:[{ kind:'paragraph', text }] }, async () => Buffer.alloc(0));
  const current = await document('Current'), target = await document('Target');
  let version = '1';
  const convert = vi.fn(async (bytes: Buffer) => ({ bytes:makePdf(bytes.equals(current) ? 0 : 90), format:'pdf', engine:{ name:'Fixture', version }, recalculated:false }));
  const compare = createOfficePageComparison({ convert, conversionVersion:async () => version } as unknown as OfficeRenderer);
  expect(await compare(current, target, 0)).toEqual({ changed:[1] });
  expect(await compare(current, target, 1)).toMatchObject({ changed:[1], image:{ page:1, current:expect.any(String), target:expect.any(String) } });
  expect(convert).toHaveBeenCalledTimes(2);
  version = '2';
  expect(await compare(current, target, 0)).toEqual({ changed:[1] });
  expect(convert).toHaveBeenCalledTimes(4);
});
