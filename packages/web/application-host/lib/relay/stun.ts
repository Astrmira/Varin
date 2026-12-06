import { randomBytes } from 'node:crypto';
import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { once } from 'node:events';
import { isIPv4 } from 'node:net';

const COOKIE = 0x2112a442;
const HEADER = 20;

function addressBytes(input: string) {
  const mapped = input.startsWith('::ffff:') ? input.slice(7) : input;
  if (isIPv4(mapped)) return Buffer.from(mapped.split('.').map(Number));
  const canonical = new URL('http://[' + input.split('%')[0] + ']/').hostname.slice(1, -1);
  const [left, right] = canonical.split('::');
  const before = left ? left.split(':') : [];
  const after = right ? right.split(':') : [];
  const words = right === undefined ? before : [...before, ...Array<string>(8 - before.length - after.length).fill('0'), ...after];
  const bytes = Buffer.alloc(16);
  words.forEach((word, index) => bytes.writeUInt16BE(parseInt(word, 16), index * 2));
  return bytes;
}

function bindingResponse(request: Buffer, remote: RemoteInfo) {
  if (request.length < HEADER || request.readUInt16BE(0) !== 0x0001 || request.readUInt32BE(4) !== COOKIE
    || request.readUInt16BE(2) !== request.length - HEADER || (request.length - HEADER) % 4 !== 0) return;
  const address = addressBytes(remote.address);
  const response = Buffer.alloc(HEADER + 8 + address.length);
  response.writeUInt16BE(0x0101, 0);
  response.writeUInt16BE(response.length - HEADER, 2);
  request.copy(response, 4, 4, HEADER);
  response.writeUInt16BE(0x0020, HEADER);
  response.writeUInt16BE(4 + address.length, HEADER + 2);
  response[HEADER + 5] = address.length === 4 ? 1 : 2;
  response.writeUInt16BE(remote.port ^ (COOKIE >>> 16), HEADER + 6);
  for (let i = 0; i < address.length; i++) response[HEADER + 8 + i] = address[i]! ^ request[4 + i]!;
  return response;
}

export function relayStunUrl(value: unknown) {
  return typeof value === 'string' && /^stun:(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::[0-9]+)?$/i.test(value) ? value : undefined;
}

async function bindRelayStun(type: 'udp6' | 'udp4', port: number, onError: (error: Error) => void): Promise<Socket> {
  const socket = createSocket(type === 'udp6' ? { type, ipv6Only: false } : { type });
  socket.on('message', (packet, sender) => {
    const response = bindingResponse(packet, sender);
    if (response) socket.send(response, sender.port, sender.address, () => {});
  });
  try {
    await once(socket.bind(port), 'listening');
  } catch (error) {
    socket.close();
    throw error;
  }
  socket.on('error', onError);
  return socket;
}

export async function listenRelayStun(port: number, onError: (error: Error) => void = console.warn): Promise<Socket> {
  try {
    return await bindRelayStun('udp6', port, onError);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EAFNOSUPPORT' && code !== 'EPROTONOSUPPORT' && code !== 'EPFNOSUPPORT' && code !== 'EADDRNOTAVAIL') throw error;
    return bindRelayStun('udp4', port, onError);
  }
}

function probeAddress(target: LookupAddress, port: number, signal: AbortSignal): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    if (signal.aborted) return resolve(false);
    const socket = createSocket(target.family === 6 ? 'udp6' : 'udp4');
    const request = randomBytes(HEADER);
    request.writeUInt16BE(1, 0);
    request.writeUInt16BE(0, 2);
    request.writeUInt32BE(COOKIE, 4);
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      socket.close();
      resolve(ok);
    };
    const abort = () => finish(false);
    signal.addEventListener('abort', abort, { once: true });
    socket.on('error', abort);
    socket.on('message', reply => {
      if (reply.length >= HEADER && reply.readUInt16BE(0) === 0x0101
        && reply.readUInt16BE(2) === reply.length - HEADER
        && reply.subarray(4, HEADER).equals(request.subarray(4))) finish(true);
    });
    // Connected UDP filters replies by the resolved address and port.
    try {
      socket.connect(port, target.address, () => {
        if (!settled) socket.send(request, error => { if (error) finish(false); });
      });
    } catch { finish(false); }
  }).catch(() => false);
}

export async function probeRelayStun(stun: string, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return false;
  try {
    const { hostname, port } = new URL('udp://' + stun.slice(5));
    return await new Promise<boolean>(resolve => {
      const probes = new AbortController();
      const finish = (ok: boolean) => {
        if (probes.signal.aborted) return;
        signal.removeEventListener('abort', abort);
        probes.abort();
        resolve(ok);
      };
      const abort = () => finish(false);
      signal.addEventListener('abort', abort, { once: true });
      void lookup(hostname.replace(/^\[|\]$/g, ''), { all: true }).then(targets => {
        if (probes.signal.aborted) return;
        let remaining = targets.length;
        if (!remaining) finish(false);
        for (const target of targets) {
          void probeAddress(target, Number(port || 3478), probes.signal).then(ok => {
            if (ok || --remaining === 0) finish(ok);
          });
        }
      }).catch(abort);
    });
  } catch { return false; }
}
