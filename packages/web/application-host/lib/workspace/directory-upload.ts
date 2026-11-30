import { normalizeWorkspaceRelativePath } from './path-safety.js';

interface DirectoryEntry { path: string; byteLength?: number }

/** A batch is a succession of paths and their original bytes. Keep only a
 * header and the current transport chunk while the file owner consumes it. */
export async function receiveDirectoryBatch(source: AsyncIterator<Uint8Array>, signal: AbortSignal,
  write: (entry: DirectoryEntry, bytes: AsyncIterable<Uint8Array>) => Promise<void>): Promise<void> {
  let chunk: Uint8Array = new Uint8Array();
  let offset = 0;
  const take = async (length: number): Promise<Uint8Array | null> => {
    signal.throwIfAborted();
    while (offset === chunk.byteLength) {
      const next = await source.next();
      if (next.done) return null;
      chunk = next.value;
      offset = 0;
    }
    const bytes = chunk.subarray(offset, offset + length);
    offset += bytes.byteLength;
    return bytes;
  };
  async function* body(length: number): AsyncGenerator<Uint8Array> {
    while (length) {
      const bytes = await take(length);
      if (!bytes) throw new Error('The directory upload ended before the current file was complete');
      length -= bytes.byteLength;
      yield bytes;
    }
  }
  const read = async (length: number) => {
    const bytes = Buffer.alloc(length);
    let index = 0;
    for await (const part of body(length)) { bytes.set(part, index); index += part.byteLength; }
    return bytes;
  };
  for (;;) {
    const first = await take(1);
    if (!first) return;
    const length = Buffer.concat([first, await read(3)]).readUInt32BE();
    // Covers a maximum Windows pathname even in UTF-8. Only framing metadata is buffered.
    if (!length || length > 256 * 1024) throw new Error('Invalid directory entry header length');
    const value: unknown = JSON.parse((await read(length)).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid directory entry');
    const entry = value as Partial<DirectoryEntry>;
    if (typeof entry.path !== 'string' || !entry.path || normalizeWorkspaceRelativePath(entry.path) !== entry.path
      || entry.byteLength !== undefined && (!Number.isSafeInteger(entry.byteLength) || entry.byteLength < 0)) {
      throw new Error('Invalid directory entry path or size');
    }
    try { await write(entry as DirectoryEntry, body(entry.byteLength ?? 0)); }
    catch (error) {
      signal.throwIfAborted();
      throw new Error(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
}
