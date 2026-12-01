import { getHostSessionResource } from '@varin/application-client';

const uploadOwner = Symbol('Draft attachment uploads');

/** An upload key is idempotent within its original conversation and Host. */
export function prepareDraftUpload<T>(
  scope: string, key: string, upload: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal,
): Promise<T> {
  const { pending, signal: owner } = getHostSessionResource(uploadOwner, signal => ({
    pending: new Map<string, Promise<unknown>>(), signal,
  }));
  const identity = JSON.stringify([scope, key]);
  const existing = pending.get(identity);
  if (existing) return existing as Promise<T>;
  const signal = caller ? AbortSignal.any([owner, caller]) : owner;
  const work = Promise.resolve().then(async () => {
    signal.throwIfAborted();
    const result = await upload(signal);
    signal.throwIfAborted();
    return result;
  });
  pending.set(identity, work);
  const release = () => { if (pending.get(identity) === work) pending.delete(identity); };
  void work.then(release, release);
  return work;
}
