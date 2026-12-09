import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('opening an old knowledge store preserves checkpoint and acknowledged WAL data', async () => {
  const module = new URL('../../../server/lib/knowledge/database.js', import.meta.url).href;
  const { openKnowledgeDatabase } = await import(module) as typeof import('./database.js');
  const fixture = new URL('./fixtures/trivium-0.8.10-checkpoint-wal.json', import.meta.url);
  const files = JSON.parse(await fs.readFile(fixture, 'utf8')) as Record<string, string>;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'varin-knowledge-upgrade-'));
  const file = path.join(root, 'knowledge.tdb');
  const options = { dim: 8, syncMode: 'full' as const, autoBuildQuiver: false, loadTextIndex: false, payloadCacheMb: 0 };
  try {
    for (const [name, contents] of Object.entries(files)) await fs.writeFile(path.join(root, name), Buffer.from(contents, 'base64'));
    const writer = openKnowledgeDatabase(file, options);
    writer.close();
    const reader = openKnowledgeDatabase(file, { ...options, accessMode: 'readOnly' });
    try {
      assert.deepEqual(reader.getPayload(1), { type: 'knowledge', content: 'checkpoint' });
      assert.deepEqual(reader.getPayload(2), { type: 'knowledge', content: 'pending WAL' });
      assert(reader.get(1)?.edges.some(edge => edge.targetId === 2 && edge.label === 'related'));
    } finally { reader.close(); }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
