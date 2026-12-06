import { test, expect } from './fixtures.mjs';

const password = 'fixture-desktop-password';
const origin = 'varin-ui://app';
const externalAccess = '/api/varin/external-access';

test.use({ uiPassword: password });

test('the password-authenticated local desktop can manage access to its Host', async ({ product, request }) => {
  // The packaged desktop uses the issued bearer for cross-origin requests.
  // fetch here leaves the password login's browser session cookie out of the requests.
  async function login(clientKind) {
    const response = await fetch(product.url + '/auth/session', {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, clientKind, issueClientToken: true }),
    });
    expect(response.status).toBe(200);
    const { client, clientToken } = await response.json();
    expect(client.capabilities).toEqual(['ui:access']);
    return { Origin: origin, Authorization: `Bearer ${clientToken}` };
  }

  const desktop = await login('desktop-local');
  const read = await fetch(product.url + externalAccess, { headers: desktop });
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({ hostName: expect.any(String), entry: null });

  const configuration = {
    name: 'Existing proxy',
    provider: 'reverse-proxy',
    publicOrigin: 'https://varin.example.test',
    backend: { host: '127.0.0.1', port: 3100 },
  };
  const save = await fetch(product.url + externalAccess, {
    method: 'PUT',
    headers: { ...desktop, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedRevision: null, configuration }),
  });
  expect(save.status).toBe(200);
  expect(await save.json()).toMatchObject({ entry: { enabled: false, configuration } });

  const relay = await fetch(product.url + '/api/varin/relay/status', { headers: desktop });
  expect(relay.status).toBe(200);

  const ordinary = await login('desktop');
  const denied = await fetch(product.url + externalAccess, { headers: ordinary });
  expect(denied.status).toBe(403);

  const nonLocal = await request.get(product.url + externalAccess, {
    headers: { ...desktop, Host: 'varin.example.test' },
  });
  expect(nonLocal.status()).toBe(403);
});
