import { createRequire } from 'node:module';
import AdmZip from 'adm-zip';
import { expect, it, vi } from 'vitest';
import type { HostCapabilityHandler } from '@varin/extension-host';
import type { JsonValue } from '@varin/extension-contract';
import { createOfficeRuntime } from './office-runtime.js';
import { createBrowserRuntime } from './browser-runtime.js';
import { writeSourceBinary } from './binary-file-owner.js';
import { withToolInvocation, type ToolInvocationAuthority } from './tool-invocation.js';
import type { ToolExecutionReceipt } from './tool-bridge.js';

const owner = { extensionId: 'varin.builtin.office', extensionVersion: '1', entrypointId: 'host', instanceKey: 'file-output', generation: 1 };
const attachment = { ref: 'attachment:original', filename: 'report.pdf', mimeType: 'application/pdf', byteLength: 3 };
const source = { mode: 'live_root', workspace_id: 'workspace' };
const settings = async () => ({ global: {}, project: {}, globalRevision: '1', projectRevision: '1', projectTrusted: false });
const runtime = { run: async () => ({ thread_id: 'thread' }), familyList: async () => ({ rootThreadId: 'thread' }) };

/** Native receipts are a controlled port; these tests exercise the real binary
 * result adapter, domain capability and invocation-owned typed output channel. */
function files() {
  const client = { fileOperationReconcile: vi.fn(async () => ({ status: 'reconciled', result: { status: 'applied', attachment,
    stateJson: JSON.stringify({ kind: 'regular-file', objectHash: 'sha256-original', byteLength: 3 }) } })) };
  return { client, write: async (authority: ToolInvocationAuthority, input: { path: string; bytes: Uint8Array; expectedRevision: string | null }) =>
    writeSourceBinary({ ...input, client, rootId: 'root', source, operationId: authority.operationId, tool: authority.toolName, journal: {} } as unknown as Parameters<typeof writeSourceBinary>[0]) };
}
async function invoke(capability: HostCapabilityHandler, method: string, toolName: string, args: JsonValue) {
  const signal = new AbortController().signal;
  let result: ToolExecutionReceipt | undefined;
  await withToolInvocation({ owner, signal, onEffectReceipt: receipt => { result = receipt; }, authority: {
    invocationId: 'invocation', runId: 'run', threadId: 'thread', callId: 'file', operationId: 'request:tool:file',
    origin: { kind: 'model_step', request_id: 'request' }, executorOwner: { kind: 'kernel' }, source: null,
    toolName, operation: 'effect', completion: 'result', configurationIdentity: JSON.stringify({ version: 1, disabled: [] }), arguments: args,
  } }, async invocation => capability(method, args, { owner, signal, invocation }));
  expect(result).toMatchObject({ executor_stopped: true, completion: { kind: 'result', outcome: 'succeeded', effect: 'confirmed',
    content: { data: { attachment }, parts: [{ kind: 'attachment', attachment }] } } });
  return result;
}

it('Office writes and exports expose the fixed native attachment in the actual tool receipt', async () => {
  const writer = files();
  const office = createOfficeRuntime({ runtime, files: writer, settings, sources: { tool: () => ({}) },
    reader: { load: async () => ({ bytes: Buffer.from('office'), package: { format: 'docx' } }) },
    renderer: { convert: async () => ({ bytes: Buffer.from('pdf'), format: 'pdf', engine: 'fixture', recalculated: false }) },
  } as unknown as Parameters<typeof createOfficeRuntime>[0]);
  await invoke(office.capability, 'write', 'office_write', { action: 'create', path: 'report.docx', content: { format: 'docx', blocks: [{ kind: 'paragraph', text: 'Report' }] } });
  await invoke(office.capability, 'export', 'office_export', { sourcePath: 'report.docx', path: 'report.pdf', format: 'pdf' });
  expect(writer.client.fileOperationReconcile).toHaveBeenCalledTimes(2);
});

it('checks the actual Office format and VBA project before committing a structural edit', async () => {
  const { createOfficeFile } = await import('../office/create.js');
  const { OfficePackage } = await import('../office/package.js');
  const { utils, write: writeCompound } = createRequire(import.meta.url)('cfb') as typeof import('cfb');
  const project = utils.cfb_new();
  utils.cfb_add(project, 'PROJECT', Buffer.from('Name="Fixture"\r\n'));
  utils.cfb_add(project, 'VBA/dir', Buffer.from([1, 2, 3]));
  const vba = writeCompound(project, { type: 'buffer' }) as Buffer;
  const workbook = (name: string) => createOfficeFile({ format:'xlsx', sheets:[{ name, rows:[[1]] }] }, async () => Buffer.alloc(0));
  const before = await workbook('Before'), after = await workbook('After');
  const candidate = (bytes: Buffer, format: 'xltm' | 'xlsm' | 'xlsx', macros: 'linked' | 'absent' | 'orphan' | 'invalid') => {
    const zip = new AdmZip(new OfficePackage(bytes).edit([], { output:format }).bytes);
    if (macros !== 'absent') {
      zip.addFile('xl/vbaProject.bin', macros === 'invalid' ? Buffer.from('not a VBA project') : vba);
      if (macros !== 'orphan') {
        const rels = 'xl/_rels/workbook.xml.rels';
        zip.updateFile(rels, Buffer.from(zip.readAsText(rels).replace('</Relationships>',
          '<Relationship Id="rIdVba" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/></Relationships>')));
      }
      const types = '[Content_Types].xml';
      zip.updateFile(types, Buffer.from(zip.readAsText(types).replace('</Types>',
        '<Override PartName="/xl/vbaProject.bin" ContentType="application/vnd.ms-office.vbaProject"/></Types>')));
    }
    return zip.toBuffer();
  };
  const original = candidate(before, 'xltm', 'linked');
  const template = new OfficePackage(original);
  const edits = [{ action:'rename_sheet', sheet:'Before', name:'After' }] satisfies JsonValue;
  const write = vi.fn(async (_authority: ToolInvocationAuthority, _input: { path: string; bytes: Uint8Array; expectedRevision: string | null }) =>
    ({ status:'applied', executorStopped:true, fileJournal:true, operationId:'request:tool:structural' }));
  const convert = vi.fn();
  const office = createOfficeRuntime({ runtime, settings, files:{ write }, renderer:{ convert },
    reader:{ loadBase:async () => ({ bytes:original, package:new OfficePackage(original) }) },
    sources:{ tool:() => ({ readPath:async () => ({ source:original }) }) },
  } as unknown as Parameters<typeof createOfficeRuntime>[0]);

  const cases = [
    { path:'report.xltm', target:'xltm', actual:'xltm', macros:'linked' },
    { path:'report.xlsm', target:'xlsm', actual:'xlsm', macros:'linked' },
    { path:'report.xlsx', target:'xlsx', actual:'xlsx', macros:'absent', removedMacros:true },
    { path:'report.xlsm', target:'xlsm', actual:'xlsx', macros:'absent', error:'asked to save .xlsm and returned .xlsx' },
    { path:'report.xlsm', target:'xlsm', actual:'xlsm', macros:'absent', error:'did not preserve a VBA project' },
    { path:'report.xlsm', target:'xlsm', actual:'xlsm', macros:'orphan', error:'did not preserve a VBA project' },
    { path:'report.xlsm', target:'xlsm', actual:'xlsm', macros:'invalid', error:'did not preserve a VBA project' },
    { path:'report.xlsx', target:'xlsx', actual:'xlsx', macros:'linked', error:'returned VBA parts for the macro-free .xlsx output' },
  ] as const;
  for (const scenario of cases) {
    write.mockClear();
    const bytes = candidate(after, scenario.actual, scenario.macros);
    convert.mockResolvedValueOnce({ bytes, format:scenario.target, engine:{ name:'Fixture', version:'1' }, recalculated:true });
    const args = scenario.target === 'xltm'
      ? { action:'edit', path:scenario.path, edits }
      : { action:'create', path:scenario.path, base:{ path:'report.xltm' }, edits };
    const signal = new AbortController().signal;
    let result: ToolExecutionReceipt | undefined;
    await withToolInvocation({ owner, signal, onEffectReceipt:value => { result = value; }, authority:{
      invocationId:'structural', runId:'run', threadId:'thread', operationId:'request:tool:structural', callId:'structural',
      origin:{ kind:'model_step', request_id:'request' }, executorOwner:{ kind:'kernel' }, source:null,
      toolName:'office_write', operation:'effect', completion:'result', configurationIdentity:JSON.stringify({ version:1, disabled:[] }),
      arguments:args,
    } }, async invocation => office.capability('write', args, { owner, signal, invocation }));
    expect(convert).toHaveBeenLastCalledWith(original, 'xltm', scenario.target, signal, edits);
    if ('error' in scenario) {
      expect(result).toMatchObject({ completion:{ outcome:'failed', effect:'none', content:{ data:{ message:expect.stringContaining(scenario.error) } } } });
      expect(write).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ completion:{ outcome:'succeeded', effect:'confirmed', content:{ data:{
        format:scenario.target, engine:{ name:'Fixture', version:'1' }, ...('removedMacros' in scenario ? { removedMacros:true } : {}),
      } } } });
      expect(write).toHaveBeenCalledOnce();
      expect(write.mock.calls[0]![1]).toEqual({ path:scenario.path, bytes, expectedRevision:scenario.target === 'xltm' ? template.revision : null });
    }
  }
});

it('browser saved downloads keep the fixed attachment even if download-cache cleanup fails', async () => {
  const writer = files(), releaseDownload = vi.fn(async () => { throw new Error('cache is busy'); });
  const browser = createBrowserRuntime({ runtime, files: writer, settings,
    browser: { retainForThread() {}, readDownload: async () => ({ bytes: Buffer.from('pdf') }), releaseDownload },
  } as unknown as Parameters<typeof createBrowserRuntime>[0]);
  const result = await invoke(browser.capability, 'files', 'browser_files', { action: 'save', pageId: 'page', downloadId: 'download', path: 'report.pdf' });
  expect(result).toMatchObject({ completion: { content: { data: { cleanupPending: true } } } });
  expect(releaseDownload).toHaveBeenCalledOnce();
});

it('browser upload reads an observed file through its pinned attachment owner instead of reopening the raw path', async () => {
  const readRef=vi.fn(async () => ({source:Buffer.from('observed bytes'),title:'original.pdf'}));
  const readPath=vi.fn(async () => {throw new Error('must not reopen mutable source');});
  const upload=vi.fn(async () => ({accepted:true}));
  const browser=createBrowserRuntime({runtime,settings,sources:{tool:()=>({readRef,readPath})},browser:{retainForThread(){},upload},
  } as unknown as Parameters<typeof createBrowserRuntime>[0]);
  const signal=new AbortController().signal;
  const args={pageId:'page',action:'upload',ref:'element:2',files:[{path:'file:17'}]};
  let receipt:ToolExecutionReceipt|undefined;
  await withToolInvocation({owner,signal,onEffectReceipt:value=>{receipt=value;},authority:{
    invocationId:'upload',runId:'run',threadId:'thread',callId:'upload',operationId:'request:tool:upload',origin:{kind:'model_step',request_id:'request'},executorOwner:{kind:'kernel'},source:null,
    toolName:'browser_files',operation:'effect',completion:'result',configurationIdentity:JSON.stringify({version:1,disabled:[]}),arguments:args,
  }},async invocation=>browser.capability('files',args,{owner,signal,invocation}));
  expect(readRef).toHaveBeenCalledWith('file:17',signal);expect(readPath).not.toHaveBeenCalled();
  expect(upload).toHaveBeenCalledWith('page','element:2',[{name:'original.pdf',bytes:Buffer.from('observed bytes')}],signal);
  expect(receipt).toMatchObject({completion:{kind:'result',outcome:'succeeded',effect:'confirmed'}});
});

it('Office replacement inherits the observed version and rejects conflicting revisions before writing', async()=>{
  const {createOfficeFile}=await import('../office/create.js');
  const {OfficePackage}=await import('../office/package.js');
  const bytes=await createOfficeFile({format:'docx',blocks:[{kind:'paragraph',text:'Original'}]},async()=>{throw new Error('No image');},new AbortController().signal);
  const revision=new OfficePackage(bytes).revision;
  const readRef=vi.fn(async()=>({source:bytes,title:'report.docx'})),write=vi.fn(async(_authority:ToolInvocationAuthority,_input:{path:string;bytes:Uint8Array;expectedRevision:string|null})=>({status:'applied',executorStopped:true,fileJournal:true,operationId:'request:tool:replace'}));
  const office=createOfficeRuntime({runtime,settings,sources:{tool:()=>({readRef})},files:{write}} as unknown as Parameters<typeof createOfficeRuntime>[0]);
  for(const expectedRevision of [undefined,'different-revision']){
    const original={action:'replace',path:'file:31',content:{format:'docx',blocks:[{kind:'paragraph',text:'Replacement'}]},...(expectedRevision?{expectedRevision}:{})};
    const resolved={...original,path:'report.docx'};const signal=new AbortController().signal;
    let result:ToolExecutionReceipt|undefined;
    await withToolInvocation({owner,signal,onEffectReceipt:value=>{result=value;},authority:{
      invocationId:'replace',runId:'run',threadId:'thread',operationId:'request:tool:replace',callId:'replace',origin:{kind:'model_step',request_id:'request'},executorOwner:{kind:'kernel'},source:null,
      toolName:'office_write',operation:'effect',completion:'result',configurationIdentity:JSON.stringify({version:1,disabled:[]}),arguments:original,resolvedArguments:resolved,
    }},async invocation=>office.capability('write',resolved,{owner,signal,invocation}));
    expect(result).toMatchObject({completion:{kind:'result',outcome:expectedRevision?'failed':'succeeded'}});
  }
  expect(write).toHaveBeenCalledOnce();expect(write.mock.calls[0]![1]).toMatchObject({path:'report.docx',expectedRevision:revision});
});

it('retains changes beyond the first chat page with the spreadsheet write receipt', async () => {
  const { createOfficeFile } = await import('../office/create.js');
  const signal = new AbortController().signal;
  const rows = Array.from({ length: 35 }, (_, index) => [index, { formula: `A${index + 1}*2` }]);
  const bytes = await createOfficeFile({ format: 'xlsx', sheets: [{ name: 'Totals', rows }] }, async () => { throw new Error('No image'); }, signal);
  const office = createOfficeRuntime({ runtime, settings, files: files(), sources: { tool: () => ({ readPath: async () => ({ source: bytes }) }) },
    renderer: { recalculationAvailable: async () => false },
  } as unknown as Parameters<typeof createOfficeRuntime>[0]);
  const result = await invoke(office.capability, 'write', 'office_write', {
    action: 'edit', path: 'report.xlsx', edits: [{ action: 'set_cells', sheet: 'Totals', start: 'A1', values: rows.map(([value]) => [Number(value) + 100]) }],
  });
  expect(result).toMatchObject({ completion: { content: { data: { changeCount: 35, requiresRecalculation: true, recalculationAvailable: false } } } });
  if (result?.completion.kind !== 'result') throw new Error('Missing Office write result');
  expect(result.completion.content.data).toHaveProperty('changes.34.after', expect.stringContaining('134'));
});
