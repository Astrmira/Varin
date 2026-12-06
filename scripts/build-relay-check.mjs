import { copyFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const outdir = resolve(process.argv[2] ?? join(root, 'artifacts', 'relay-check'));
const result = await Bun.build({
  entrypoints: [join(root, 'packages/web/tests/relay/verify.mjs')], outdir,
  target: 'node', format: 'cjs', naming: 'varin-relay-check.cjs',
  external: ['bufferutil', 'utf-8-validate'],
});
if (!result.success) throw new AggregateError(result.logs, 'Could not build the relay protocol checker');
await copyFile(join(root, 'LICENSE'), join(outdir, 'LICENSE'));
