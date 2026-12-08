import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ExternalItem } from '@varin/application-client';
import { attachmentMimeType } from '@varin/protocol';
import { record } from './transport.js';

type Image = NonNullable<ExternalItem['images']>[number];
export function observedImage(data: unknown, mimeType: unknown): Image | undefined {
  if (typeof data !== 'string' || !data || typeof mimeType !== 'string' || !/^image\/[a-z\d.+-]+$/i.test(mimeType)) return;
  return { data, mimeType };
}

export function observedDataImage(url: unknown): Image | undefined {
  if (typeof url !== 'string') return;
  const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(url);
  return match ? observedImage(match[2], match[1]) : undefined;
}

export function observedBlockImages(content: unknown): Image[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap(value => {
    const block = record(value);
    if (block.type !== 'image') return [];
    const source = record(block.source);
    const image = observedImage(source.data ?? block.data, source.media_type ?? block.mimeType);
    return image ? [image] : [];
  });
}

/** A native image path belongs to the original execution device. Apply that
 * device's path policy to the canonical file before reading its bytes. */
export async function readObservedImage(
  filename: string, canRead: (filename: string) => Promise<boolean>, signal?: AbortSignal,
): Promise<Image | undefined> {
  const mimeType = attachmentMimeType(filename);
  if (!path.isAbsolute(filename) || !mimeType.startsWith('image/')) return;
  try {
    const canonical = await realpath(filename);
    if (!await canRead(canonical) || !(await stat(canonical)).isFile()) return;
    const bytes = await readFile(canonical, { signal });
    return observedImage(bytes.toString('base64'), mimeType);
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
}
