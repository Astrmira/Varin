import type { KernelBlobReadSource, KernelScopedClient } from './kernel-client.js';

const attachments = new WeakMap<object, Buffer>();

/** Internal readers consume the transferred bytes directly. JSON callers keep the same public shape. */
export function attachKernelBytes(result: Record<string, unknown>, bytes: Buffer): void {
  if (result.bytesBase64 !== '') throw new Error('Invalid binary result metadata');
  attachments.set(result, bytes);
  Object.defineProperty(result, 'bytesBase64', {
    enumerable: true, configurable: true,
    get() { return bytes.toString('base64'); },
  });
}

export function kernelResultBytes(result: { bytesBase64: string }): Buffer {
  return attachments.get(result) ?? Buffer.from(result.bytesBase64, 'base64');
}

/** Read pages of a single retained object under its original source receipt. */
export async function readOwnedFileBytes(client: Pick<KernelScopedClient, 'getBlob'>,
  state: { objectHash: string; byteLength: number }, source: KernelBlobReadSource, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let offset = 0;
  for (;;) {
    signal?.throwIfAborted();
    const page = await client.getBlob(state.objectHash, source, { offset, length: 256 * 1024, signal });
    const bytes = kernelResultBytes(page);
    if (page.offset !== offset || page.hash !== state.objectHash || page.byteLength !== state.byteLength
      || page.nextOffset !== offset + bytes.byteLength || page.nextOffset > state.byteLength
      || page.eof !== (page.nextOffset === state.byteLength) || !page.eof && page.nextOffset <= offset)
      throw new Error('The retained document bytes are incomplete');
    chunks.push(bytes);
    if (page.eof) return Buffer.concat(chunks);
    offset = page.nextOffset;
  }
}
