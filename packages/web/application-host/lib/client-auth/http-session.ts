import type { IncomingHttpHeaders } from 'node:http';

type RequestPeer = {
  socket?: { remoteAddress?: string | undefined } | undefined;
  connection?: { remoteAddress?: string | undefined } | undefined;
};

// Pre-authentication limits use the actual peer, including behind a proxy.
export function getAuthenticationPeer(req: RequestPeer): string | null {
  const ip = req.socket?.remoteAddress || req.connection?.remoteAddress;
  return ip?.replace(/^::ffff:/, '') || null;
}

export function isSecureRequest(req: { secure?: boolean | undefined; headers: IncomingHttpHeaders }): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  return typeof proto === 'string' && proto.split(',', 1)[0]?.trim().toLowerCase() === 'https';
}

export function parseSessionCookies(header: unknown): Record<string, string | undefined> {
  const cookies: Record<string, string | undefined> = Object.create(null);
  if (typeof header !== 'string') return cookies;
  for (const segment of header.split(';')) {
    const separator = segment.indexOf('=');
    const name = (separator < 0 ? segment : segment.slice(0, separator)).trim();
    if (!name) continue;
    const value = separator < 0 ? '' : segment.slice(separator + 1).trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

export function buildSessionCookie({ name, value, maxAge, secure, sameSite }: {
  name: string;
  value: string;
  maxAge: number;
  secure: boolean;
  sameSite: 'Strict' | 'Lax';
}): string {
  const age = Math.max(0, Math.floor(maxAge));
  const expires = new Date(age === 0 ? 0 : Date.now() + age * 1000).toUTCString();
  const cookie = `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${age}; Expires=${expires}`;
  return secure ? `${cookie}; Secure` : cookie;
}
