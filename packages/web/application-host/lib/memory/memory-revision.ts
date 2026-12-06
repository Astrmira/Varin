import type { Knowledge } from '../knowledge/store-contract.js';
import { sourceRevision } from './memory-sources.js';

export const memoryVersion = (row: Knowledge): string => sourceRevision(JSON.stringify([row.content, row.trigger, row.createdAt]));
export const memoryExpected = (row: Knowledge) => ({ content: row.content, trigger: row.trigger, status: row.status, invalidAt: row.invalidAt ?? null, restoredAt: row.memory?.restoredAt ?? null });
