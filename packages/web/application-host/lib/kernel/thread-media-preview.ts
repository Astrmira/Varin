const unavailable = () => Object.assign(new Error('No raster image preview is available'), { code: 'media-preview-unavailable' });

export async function createThreadImagePreview(stream: AsyncIterable<Uint8Array>, signal: AbortSignal, pixels: number): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  for await (const part of stream) parts.push(part);
  signal.throwIfAborted();
  const bytes = Buffer.concat(parts);
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const gif = /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6));
  const webp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!png && !jpeg && !gif && !webp) throw unavailable();
  try {
    const { createCanvas, loadImage } = await import('@napi-rs/canvas');
    const image = await loadImage(bytes);
    signal.throwIfAborted();
    const scale = Math.min(1, pixels / Math.max(image.width, image.height));
    const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return await canvas.encode('webp', 82);
  } catch {
    signal.throwIfAborted();
    throw unavailable();
  }
}
