import { OFFICE_FAMILIES, type SourceResourceOwner } from '@varin/protocol';
import { isOoxmlFileType } from './formats.js';
import type { ManagedRemoteTargetRegistry } from '../resource-nodes/managed-remote-client.js';
import type { OfficeRenderer } from './renderer.js';

/** Conversion has no workspace writes. Its only input is the exact document already read
 * by the Host's material owner, and export commits through its existing file owner. */
export function createManagedOfficeRenderer(
  targets: Pick<ManagedRemoteTargetRegistry, 'withSourceUse' | 'forwardTarget' | 'clientFor'>,
  owner: Extract<SourceResourceOwner, { kind: 'managed_host' }>,
): OfficeRenderer {
  const environment: OfficeRenderer['environment'] = () => targets.withSourceUse(owner, async () => {
    const target = await targets.forwardTarget(owner);
    return targets.clientFor(target).request('/office/environment', { method: 'GET' });
  });
  return {
    environment,
    conversionVersion: (format, signal) => targets.withSourceUse(owner, async () => {
      const target = await targets.forwardTarget(owner, signal);
      const client = targets.clientFor(target);
      try {
        const result: { version?: string } = await client.request(`/office/conversion-version?source=${encodeURIComponent(format)}`, { method: 'GET', ...(signal ? {signal} : {}) });
        return result.version;
      } catch { signal?.throwIfAborted(); return undefined; }
    }, signal),
    recalculationAvailable: async () => (await environment()).formats.xlsx.recalculate,
    convert: (bytes, sourceFormat, format, signal, edits) => targets.withSourceUse(owner, async () => {
      const target = await targets.forwardTarget(owner, signal);
      const client = targets.clientFor(target);
      // A lost conversion response leaves only target-owned scratch. The Host
      // has no file operation to reconcile until it receives the output bytes.
      const plan = edits?.length ? Buffer.from(JSON.stringify(edits)) : undefined;
      const body = plan ? Buffer.concat([plan, bytes]) : bytes;
      const response = await client.response('/office/convert', { method: 'POST',
        headers: { 'content-type': plan ? 'application/vnd.varin.office-candidate' : 'application/octet-stream',
          'content-length': String(body.byteLength), 'x-varin-office-source': sourceFormat, 'x-varin-office-format': format,
          ...(plan ? { 'x-varin-office-plan-bytes': String(plan.byteLength) } : {}) },
        body: new Uint8Array(body), ...(signal ? { signal } : {}) });
      const output = Buffer.from(await response.arrayBuffer());
      if (response.headers.get('x-varin-office-format') !== format || !output.byteLength)
        throw new Error('The target returned an invalid Office result');
      if (plan && response.headers.get('x-varin-office-edits-applied') !== String(edits!.length))
        throw new Error('This Resource Node does not support structural Office edits. Upgrade it before saving the candidate.');
      const encodedVersion = response.headers.get('x-varin-office-version');
      const recalculated = response.headers.get('x-varin-office-recalculated');
      return { bytes: output, format, engine: { name: response.headers.get('x-varin-office-engine') ?? 'LibreOffice',
        version: encodedVersion ? Buffer.from(encodedVersion, 'base64url').toString('utf8') : '' },
        recalculated: recalculated === null ? OFFICE_FAMILIES[sourceFormat] === 'xlsx' && isOoxmlFileType(format) && OFFICE_FAMILIES[format] === 'xlsx' : recalculated === 'true' };
    }, signal),
  };
}
