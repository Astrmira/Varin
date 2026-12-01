import type { FileRecoveryPreview } from '@varin/extension-contract';
import type { OfficeFileType } from '@varin/protocol';
import { createHash } from 'node:crypto';
import { createPdfEngine } from '../materials/pdf-engine.js';
import { identifyOfficeFile } from './formats.js';
import type { OfficeRenderer } from './renderer.js';

export function createOfficePageComparison(renderer: OfficeRenderer) {
  let engine: ReturnType<typeof createPdfEngine> | undefined;
  const pdf = () => engine ??= createPdfEngine();
  type Pair = { current?: Buffer; target?: Buffer; changed?: number[] };
  let previous: { key: string; pair: Pair } | undefined;
  const hash = (buffer: Buffer | undefined) => buffer && createHash('sha256').update(buffer).digest('hex');
  const raster = (source: Buffer, page: number, signal?: AbortSignal) =>
    pdf().renderPage({ source, page, scale:1, ...(signal ? { signal } : {}) }).then(image => image.data);
  const probe = (source: Buffer | undefined, signal?: AbortSignal) => source
    ? pdf().probe({ source, ...(signal ? { signal } : {}) }).then(value => value.pageCount) : Promise.resolve(0);
  return async (current: Buffer | undefined, target: Buffer | undefined, page: number,
    signal?: AbortSignal): Promise<NonNullable<FileRecoveryPreview['pages']>> => {
    const format = (bytes?: Buffer): OfficeFileType | undefined => {
      if (!bytes) return undefined;
      const detected = identifyOfficeFile(bytes);
      if (!detected || detected === 'encrypted-office') throw new Error('The original Office bytes cannot be rendered');
      return detected;
    };
    const leftFormat = format(current), rightFormat = format(target);
    const versions = await Promise.all([...new Set([leftFormat, rightFormat])].filter((value): value is OfficeFileType => !!value)
      .map(value => renderer.conversionVersion(value, signal)));
    const key = versions.every(Boolean) ? JSON.stringify([hash(current), hash(target), versions]) : undefined;
    let pair = key !== undefined && previous?.key === key ? previous.pair : undefined;
    if (!pair) {
      const left = current && leftFormat ? (await renderer.convert(current, leftFormat, 'pdf', signal)).bytes : undefined;
      const right = target && rightFormat ? (await renderer.convert(target, rightFormat, 'pdf', signal)).bytes : undefined;
      pair = { ...(left ? { current:left } : {}), ...(right ? { target:right } : {}) };
      if (key !== undefined) previous = { key, pair };
    }
    const [leftCount, rightCount] = await Promise.all([probe(pair.current, signal), probe(pair.target, signal)]);
    async function images(page: number) {
      return Promise.all([
        pair!.current && page <= leftCount ? raster(pair!.current, page, signal) : undefined,
        pair!.target && page <= rightCount ? raster(pair!.target, page, signal) : undefined,
      ]);
    }
    if (!pair.changed) {
      const changed: number[] = [];
      for (let i = 1; i <= Math.max(leftCount, rightCount); i++) {
        signal?.throwIfAborted();
        const [left, right] = await images(i);
        if (!left || !right || !left.equals(right)) changed.push(i);
      }
      pair.changed = changed;
    }
    if (!page) return { changed:pair.changed };
    if (page > Math.max(leftCount, rightCount)) throw new Error('The selected comparison page is absent');
    const [left, right] = await images(page);
    return { changed:pair.changed, image:{ page, ...(left ? { current:left.toString('base64') } : {}), ...(right ? {target:right.toString('base64')} : {}) } };
  };
}
