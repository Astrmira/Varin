import { lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Lock files are evidence from the source machine. A missing marker makes no assertion. */
export async function observeOfficeOpenFile(sourceUrl: string) {
  if (!sourceUrl.startsWith('file://')) return undefined;
  const original = fileURLToPath(sourceUrl);
  const name = path.basename(original);
  const probes = [
    { name: '.~lock.' + name + '#', application: 'LibreOffice' },
    { name: '~$' + name, application: 'Microsoft Office' },
    { name: '~$' + name.slice(2), application: 'Microsoft Office' },
  ];
  for (const probe of probes) {
    let file;
    let identity;
    const marker = path.join(path.dirname(original), probe.name);
    try {
      identity = await lstat(marker);
      if (!identity.isFile()) continue;
      file = await open(marker, process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EACCES') return { application:probe.application, marker:probe.name };
      continue;
    }
    try {
      const current = await file.stat();
      if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) continue;
      const buffer = Buffer.alloc(512);
      const { bytesRead } = await file.read(buffer);
      const bytes = buffer.subarray(0, bytesRead);
      const length = bytes[0] ?? 0;
      const owner = (probe.application === 'LibreOffice'
        ? bytes.toString('utf8').split(',').find(value => value.trim() !== '')
        : length > 0 && length < bytes.length ? bytes.subarray(1, length + 1).toString('utf8') : undefined)?.trim();
      return { application:probe.application, marker:probe.name,
        ...(owner && !Array.from(owner).some(character => character.charCodeAt(0) < 32 || character === '\u007f' || character === '\ufffd') ? { owner } : {}) };
    } catch { return { application:probe.application, marker:probe.name }; }
    finally { await file.close().catch(() => undefined); }
  }
  return undefined;
}
