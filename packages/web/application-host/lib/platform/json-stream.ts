import { once } from 'node:events';
import type { Response } from 'express';

export async function writeJsonLine(response: Response, value: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!response.headersSent) {
    response.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
  }
  if (!response.write(JSON.stringify(value) + '\n')) await once(response, 'drain', { signal });
}
