import { expect, test, vi } from 'vitest';
import { createDesktopDeepLinks, parseConnectPairingDeepLinkPayload } from './deep-links.js';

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

test('a relay-only pairing link is eligible for the native confirmation', () => {
  const payload = Buffer.from(JSON.stringify({
    v: 2, pairingId: 'pair', secret: 'invite-secret', label: 'Home',
    candidates: [{ type: 'relay', relayUrl: 'wss://node.example.test/relay?hint=opaque', priority: 30 }],
  })).toString('base64url');
  expect(parseConnectPairingDeepLinkPayload(`varin://connect?v=2&p=${payload}`, () => null)).toMatchObject({
    label: 'Home', candidates: [{ type: 'relay', url: 'wss://node.example.test/relay' }],
  });
});
