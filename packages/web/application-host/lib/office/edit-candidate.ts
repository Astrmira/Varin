import { isOfficeEngineEdit, type OfficeEdit, type OfficeEngineEdit } from '@varin/protocol';
import { OfficePackage } from './package.js';
import type { OoxmlFileType } from './formats.js';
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
  const direct = (group: OfficeEdit[], output?: OoxmlFileType) => {
    const result = current.edit(group, { ...directOptions, ...(output ? { output } : {}) });
    bytes = result.bytes;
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
      if (current.fileType !== current.format)
        throw new Error('Create a standard OOXML copy before using an engine to change references or layout fields');
      const converted = await renderer.convert(bytes, current.fileType, current.format, signal, group);
      engine = converted.engine;
      bytes = converted.bytes;
      current = new OfficePackage(bytes);
      if (converted.recalculated) { requiresRecalculation = false; invalidatedFormulas = 0; }
    } else {
      const group = [first];
      index++;
      while (index < edits.length && !isOfficeEngineEdit(edits[index]!)) group.push(edits[index++] as OfficeEdit);
      direct(group, index === edits.length ? destination : undefined);
    }
  }
  if (destination && (edits.length === 0 || isOfficeEngineEdit(edits.at(-1)!))) direct([], destination);
  return { document:current, bytes, changedParts:[...changedParts], insertedAnchors, requiresRecalculation, invalidatedFormulas, removedMacros, engine };
}
