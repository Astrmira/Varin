import { EventEmitter } from 'node:events';
import type { AutoUpdater } from 'electron';
import { expect, test, vi } from 'vitest';
import { prepareMacUpdate } from './updater-install.js';

test('waits for native package validation and allows a retry after rejection', async () => {
  const native = Object.assign(new EventEmitter(), { checkForUpdates: vi.fn() });
  const start = () => prepareMacUpdate(native as unknown as AutoUpdater);
  const invalid = start();
  native.emit('error', new Error('Invalid signature'));
  await expect(invalid).rejects.toThrow('Invalid signature');

  const ready = vi.fn();
  const retried = start().then(ready);
  await Promise.resolve();
  expect(ready).not.toHaveBeenCalled();
  native.emit('update-downloaded');
  await retried;
  expect(ready).toHaveBeenCalledOnce();
  expect(native.listenerCount('error')).toBe(0);
});
