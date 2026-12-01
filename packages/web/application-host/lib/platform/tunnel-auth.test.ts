import { describe, expect, it } from 'vitest';
import { createTunnelAuth } from './tunnel-auth.js';

describe('tunnel bootstrap rate limiting', () => {
  it('uses the socket peer instead of attacker-controlled forwarded addresses', () => {
    const auth = createTunnelAuth();
    const response = { setHeader() {} };

    for (let index = 0; index < 20; index += 1) {
      const result = auth.exchangeBootstrapToken({
        req: {
          connection: { remoteAddress: '203.0.113.20' },
          headers: { 'x-forwarded-for': `198.51.100.${index}` },
          socket: { remoteAddress: '203.0.113.20' },
        },
        res: response,
        token: 'invalid',
        sessionTtlMs: 60_000,
      });
      expect(result.reason).toBe('inactive');
    }

    expect(auth.exchangeBootstrapToken({
      req: {
        connection: { remoteAddress: '203.0.113.20' },
        headers: { 'x-forwarded-for': '192.0.2.200' },
        socket: { remoteAddress: '203.0.113.20' },
      },
      res: response,
      token: 'invalid',
      sessionTtlMs: 60_000,
    })).toMatchObject({ ok: false, reason: 'rate-limited' });
  });
});

it('keeps a valid tunnel session usable beside an unrelated malformed cookie', () => {
  const auth = createTunnelAuth();
  auth.setActiveTunnel({ tunnelId: 'tunnel', publicUrl: 'https://example.test' });
  const { token } = auth.issueBootstrapToken({ ttlMs: 60_000 });
  let header = '';
  const result = auth.exchangeBootstrapToken({
    req: { secure: true, headers: {} },
    res: { setHeader(_name, value) { header = value; } },
    token,
    sessionTtlMs: 60_000,
  });
  expect(result.ok).toBe(true);
  expect(header).toContain('HttpOnly; SameSite=Lax');
  expect(header).toContain('; Secure');
  const [sessionCookie] = header.split(';', 1);
  const req = { headers: { cookie: `unrelated=%bad; ${sessionCookie}` } };
  expect(auth.getTunnelSessionFromRequest(req)?.tunnelId).toBe('tunnel');
});
