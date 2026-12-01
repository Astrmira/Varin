import type { FileRecoveryPreview } from '@varin/extension-contract';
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
    const configuration = await renderer.environment();
    const identity = JSON.stringify([configuration.rendering, configuration.engines, configuration.preference]);
    const key = JSON.stringify([hash(current), hash(target), identity]);
    let pair = previous?.key === key ? previous.pair : undefined;
    if (!pair) {
      const convert = async (bytes?: Buffer) => {
        if (!bytes) return undefined;
        const format = identifyOfficeFile(bytes);
        if (!format || format === 'encrypted-office') throw new Error('The original Office bytes cannot be rendered');
        return (await renderer.convert(bytes, format, 'pdf', signal)).bytes;
      };
      const left = await convert(current), right = await convert(target);
      pair = { ...(left ? { current:left } : {}), ...(right ? { target:right } : {}) };
      const installed = await renderer.environment();
      previous = { key:JSON.stringify([hash(current), hash(target), JSON.stringify([installed.rendering, installed.engines, installed.preference])]), pair };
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
