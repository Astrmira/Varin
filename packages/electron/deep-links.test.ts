import { expect, test, vi } from 'vitest';
import { createDesktopDeepLinks } from './deep-links.js';

test('desktop startup and notification links wait for the current navigation window', () => {
  let ready = false;
  const dispatch = vi.fn(() => { ready = false; });
  const links = createDesktopDeepLinks(() => ready, dispatch);

  links.receive(['https://example.test', 'varin://thread/first?branch=main']);
  links.queue({ type: 'thread', value: 'second', branchId: 'fork', runtimeConfig: { relayHostId: 'remote' } });
  links.flush();
  expect(dispatch).not.toHaveBeenCalled();

  ready = true;
  links.flush();
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'thread', value: 'first', branchId: 'main' }));

  ready = true;
  links.flush();
  links.flush();
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
    value: 'second', branchId: 'fork', runtimeConfig: { relayHostId: 'remote' },
  }));
});
