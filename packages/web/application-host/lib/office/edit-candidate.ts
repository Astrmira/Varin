import { isOfficeEngineEdit, OFFICE_FAMILIES, type OfficeEdit, type OfficeEngineEdit } from '@varin/protocol';
import { OfficePackage } from './package.js';
import { supportsVba, type OoxmlFileType } from './formats.js';
import type { OfficeRenderer } from './renderer.js';

export async function editOfficeCandidate(document: OfficePackage, original: Buffer, edits: (OfficeEdit | OfficeEngineEdit)[],
  renderer: OfficeRenderer, options: { revisionVerified: boolean; images: ReadonlyMap<string, Buffer>; output?: OoxmlFileType; author?: string },
  signal?: AbortSignal) {
  let current = document, bytes = original;
  let engine: { name: string; version: string } | undefined;
  let invalidatedFormulas = 0, requiresRecalculation = false, removedMacros = false;
  const changedParts = new Set<string>();
  const insertedAnchors: string[] = [];
  const { output: destination, ...directOptions } = options;
  const target = destination ?? document.fileType;
  if (OFFICE_FAMILIES[target] !== document.format) throw new Error('Output and source must belong to the same Office format family');
  const direct = (group: OfficeEdit[], output?: OoxmlFileType) => {
    const result = current.edit(group, { ...directOptions, ...(output ? { output } : {}) });
    bytes = result.bytes;
    if (output && output !== current.fileType) current = new OfficePackage(bytes, undefined, output);
    result.changedParts.forEach(part => changedParts.add(part));
    insertedAnchors.push(...result.insertedAnchors);
    invalidatedFormulas += result.invalidatedFormulas;
    requiresRecalculation ||= result.requiresRecalculation;
    removedMacros ||= result.removedMacros;
  };
  for (let index = 0; index < edits.length;) {
    signal?.throwIfAborted();
    const first = edits[index]!;
    if (isOfficeEngineEdit(first)) {
      const group = [first];
      index++;
      while (index < edits.length && isOfficeEngineEdit(edits[index]!)) group.push(edits[index++] as OfficeEngineEdit);
      const hadVba = current.vbaProjectState() !== 'absent';
      const converted = await renderer.convert(bytes, current.fileType, target, signal, group);
      signal?.throwIfAborted();
      const candidate = new OfficePackage(converted.bytes, undefined, target);
      const vba = candidate.vbaProjectState();
      if (supportsVba(target) && vba !== 'linked' && (hadVba || vba === 'unlinked'))
        throw new Error(`${converted.engine.name} did not preserve a VBA project linked to the .${target} document`);
      if (!supportsVba(target) && vba !== 'absent')
        throw new Error(`${converted.engine.name} returned VBA parts for the macro-free .${target} output`);
      removedMacros ||= hadVba && vba === 'absent';
      engine = converted.engine;
      bytes = converted.bytes;
      current = candidate;
      if (converted.recalculated) { requiresRecalculation = false; invalidatedFormulas = 0; }
    } else {
      const group = [first];
      index++;
      while (index < edits.length && !isOfficeEngineEdit(edits[index]!)) group.push(edits[index++] as OfficeEdit);
      direct(group, index === edits.length ? destination : undefined);
    }
  }
  if (destination && edits.length === 0) direct([], destination);
  return { document:current, bytes, changedParts:[...changedParts], insertedAnchors, requiresRecalculation, invalidatedFormulas, removedMacros, engine };
}
