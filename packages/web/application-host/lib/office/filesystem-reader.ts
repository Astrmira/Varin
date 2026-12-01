/** Shared read-only Office package and rendering boundary for admitted files. */
import path from 'node:path';
import { createHash } from 'node:crypto';
import { OFFICE_FAMILIES, type OfficeFileType, type OfficeFormat, type OfficeReadRequest } from '@varin/protocol';
import { identifyOfficeFile, isOoxmlFileType } from './formats.js';
export type OfficeFilesystemInput = Omit<OfficeReadRequest, 'path' | 'snapshotId'> & { expectedRevision?: string };
export type OfficeFilesystemRenderer = (bytes: Buffer, format: OfficeFileType, signal: AbortSignal, output?: 'pdf' | OfficeFormat) =>
  Promise<{bytes:Buffer;engine:{name:string;version:string}}>;
export async function readOfficeFilesystem(bytes: Buffer, filename: string, input: OfficeFilesystemInput | {view:'preview';expectedRevision?:string}, render?: OfficeFilesystemRenderer, signal?:AbortSignal): Promise<Response> {
  const { OfficePackage } = await import('./package.js');
  signal?.throwIfAborted();
  const type = identifyOfficeFile(bytes);
  if (!type || type === 'encrypted-office') return Response.json({
    error: type === 'encrypted-office' ? 'The Office file requires a password' : 'The file is not a recognized Office document',
  }, { status: 422 });
  const revision = 'sha256-' + createHash('sha256').update(bytes).digest('hex');
  if (input.expectedRevision !== undefined && input.expectedRevision !== revision) return Response.json({error:'The Office file changed. Refresh to read its current revision.',revision},{status:409});
  if (input.view === 'preview') {
    if (!render) return Response.json({error:'Office rendering is unavailable on this Host'},{status:503});
    const result = await render(bytes,type,signal ?? new AbortController().signal);
    signal?.throwIfAborted();
    return new Response(new Uint8Array(result.bytes),{headers:{'Content-Type':'application/pdf','X-Varin-Document-Revision':revision,'X-Varin-Render-Engine':`${result.engine.name} ${result.engine.version}`}});
  }
  if (input.view !== undefined && !['overview','content','find'].includes(input.view)) return Response.json({error:'Unsupported Office view'},{status:400});
  for (const key of ['offset','limit'] as const) if(input[key]!==undefined&&(!Number.isSafeInteger(input[key])||Number(input[key])<(key==='limit'?1:0)))return Response.json({error:`Invalid ${key}`},{status:400});
  // Only the admitted bytes select the file. Transport callers cannot smuggle
  // another path or snapshot into OfficePackage's read request.
  const request: OfficeReadRequest = {};
  for (const key of ['view','section','objectId','range','query','offset','limit'] as const) {
    if(input[key]!==undefined)Object.assign(request,{[key]:input[key]});
  }
  const converted = isOoxmlFileType(type) ? undefined : await render?.(bytes, type, signal ?? new AbortController().signal, OFFICE_FAMILIES[type]);
  if (!converted && !isOoxmlFileType(type)) return Response.json({error:'Install an Office engine to read this format'},{status:503});
  const file = new OfficePackage(converted?.bytes ?? bytes);
  return Response.json({...file.read(request), revision, title:path.basename(filename),
    ...(converted ? { conversion: { format:type, engine:converted.engine.name, version:converted.engine.version } } : {}) });
}
