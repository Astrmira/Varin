import { createServer } from "node:http";
import express from "express";
import { describe, expect, it } from "vitest";
import { registerManagedRemoteRoutes } from "./managed-remote-routes.js";
import type { ManagedRemoteExecutionService } from "./managed-remote-service.js";
import type { OfficeRenderer } from '../office/renderer.js';

describe("managed remote shell observation cancellation", () => {
  it.each(["exec", "read"])("releases a %s wait when its HTTP client disconnects", async (kind) => {
    let entered!: () => void;
    let cancelled!: () => void;
    const handlerEntered = new Promise<void>((resolve) => { entered = resolve; });
    const handlerCancelled = new Promise<void>((resolve) => { cancelled = resolve; });
    const observe = async (signal: AbortSignal): Promise<never> => {
      entered();
      if (!signal.aborted) {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      }
      cancelled();
      throw new Error("observation cancelled");
    };
    const service = {
      hostId: "remote-host",
      shellExec: async (_principal: string, _input: unknown, signal: AbortSignal) => observe(signal),
      shellRead: async (_principal: string, _coordinator: string, _process: string,
        _offset: number, _length: number, _waitMs: number, signal: AbortSignal) => observe(signal),
    } as unknown as ManagedRemoteExecutionService;
    const app = express();
    app.use(express.json());
    registerManagedRemoteRoutes(app, {
      service,
      resolveAuthContext: async () => ({
        type: "client", clientId: "test-principal",
        client: { capabilities: ["filesystem:read", "filesystem:write", "logs:read", "terminal:use", "process:control"] } as never,
      }),
    });
    const server = createServer(app);
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("server has no TCP address");
      const controller = new AbortController();
      const path = kind === "exec"
        ? "/api/harness/managed-execution/v1/shell/exec"
        : "/api/harness/managed-execution/v1/shell/coordinator/process-1?waitMs=60000";
      const request = fetch(`http://127.0.0.1:${address.port}${path}`, {
        ...(kind === "exec" ? { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ coordinatorHostId: "coordinator", toolCallId: "call-1", command: "echo test", waitMs: 60_000 }) } : {}),
        signal: controller.signal,
      });
      await handlerEntered;
      controller.abort();
      await expect(request).rejects.toThrow();
      await handlerCancelled;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('managed MCP draining control lane', () => {
  it('keeps the original parsed cleanup/ack contract while refusing new mixed-route execution', async () => {
    const calls: unknown[] = [];
    const app = express(); app.use(express.json());
    const service = { hostId: 'remote-host', sources: () => ({ service: async (_principal: unknown, input: unknown) => { calls.push(input); return { done: true }; } }) } as unknown as ManagedRemoteExecutionService;
    registerManagedRemoteRoutes(app, {
      service, isDraining: () => true,
      resolveAuthContext: async () => ({ type: 'client', clientId: 'test-principal', client: { capabilities: ['filesystem:read', 'filesystem:write', 'logs:read', 'terminal:use', 'process:control'] } as never }),
    });
    const server = createServer(app);
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/api/harness/managed-execution/v1/sources/service`;
      const post = (kind: string) => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ coordinatorHostId: 'original', operation: { kind: 'mcp', action: { kind } } }) });
      expect((await post('interaction_ack')).status).toBe(200);
      expect((await post('release')).status).toBe(200);
      expect((await post('task_cancel')).status).toBe(200);
      expect((await post('call')).status).toBe(503);
      expect(calls).toHaveLength(3);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});

it('carries a large Office edit plan in the body and keeps the exact template and output formats', async () => {
  const plan = Array.from({ length: 240 }, (_, index) => ({ action: 'rename_sheet', sheet: `Report ${index}`, name: `Monthly total ${index}` }));
  const original = Buffer.from('original workbook');
  const app = express(); app.use(express.json());
  const office = { convert: async (bytes, source, format, _signal, edits) => {
    expect(bytes).toEqual(original);
    expect(format).toBe('xlsm');
    expect(source).toBe(edits?.length ? 'xltm' : 'xls');
    expect(edits).toEqual(source === 'xltm' ? plan : []);
    return { bytes: Buffer.from('updated workbook'), format, engine: { name: 'Fixture', version: '1' }, recalculated: true };
  } } satisfies Pick<OfficeRenderer, 'convert'>;
  registerManagedRemoteRoutes(app, {
    service: { hostId: 'remote-host' } as ManagedRemoteExecutionService,
    office: office as OfficeRenderer,
    resolveAuthContext: async () => ({ type: 'client', clientId: 'test-principal', client: { capabilities: ['terminal:use', 'process:control'] } as never }),
  });
  const server = createServer(app);
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/api/harness/managed-execution/v1/office/convert`;
    const planBytes = Buffer.from(JSON.stringify(plan));
    expect(planBytes.byteLength).toBeGreaterThan(16_384);
    const result = await fetch(endpoint, { method: 'POST', body: new Uint8Array(Buffer.concat([planBytes, original])),
      headers: { 'content-type': 'application/vnd.varin.office-candidate', 'x-varin-office-plan-bytes': String(planBytes.byteLength),
        'x-varin-office-source': 'xltm', 'x-varin-office-format': 'xlsm' } });
    expect(result.status).toBe(200);
    expect(result.headers.get('x-varin-office-format')).toBe('xlsm');
    expect(result.headers.get('x-varin-office-edits-applied')).toBe(String(plan.length));
    expect(await result.text()).toBe('updated workbook');
    const convertLegacy = await fetch(endpoint, { method: 'POST', body: new Uint8Array(original),
      headers: { 'content-type':'application/octet-stream', 'x-varin-office-source':'xls', 'x-varin-office-format':'xlsm' } });
    expect(convertLegacy.status).toBe(200);
    expect(convertLegacy.headers.get('x-varin-office-format')).toBe('xlsm');
    expect(await convertLegacy.text()).toBe('updated workbook');
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
