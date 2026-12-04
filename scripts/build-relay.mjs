import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const outdir = resolve(process.argv[2] ?? join(root, 'artifacts', 'relay-package'));
const sharedProtocol = join(root, 'packages/application-client/src/relay-directory.ts');
const web = JSON.parse(await readFile(join(root, 'packages/web/package.json'), 'utf8'));
await mkdir(outdir, { recursive: true });
const result = await Bun.build({
  entrypoints: ['serve', 'node'].map(entry => join(root, 'packages/web/application-host/lib/relay', entry + '.ts')),
  outdir,
  target: 'node',
  format: 'esm',
  external: ['ws'],
  plugins: [{
    name: 'relay-protocol',
    setup(build) {
      build.onResolve({ filter: /^@varin\/application-client\/relay-directory$/ },
        () => ({ path: sharedProtocol }));
    },
  }],
});
if (!result.success) throw new AggregateError(result.logs, 'Could not build the relay node');
await copyFile(join(root, 'LICENSE'), join(outdir, 'LICENSE'));
await chmod(join(outdir, 'serve.js'), 0o755);
await writeFile(join(outdir, 'package.json'), JSON.stringify({
  name: '@varin/relay', version: web.version, license: web.license, type: 'module',
  bin: { 'varin-relay': './serve.js' }, exports: './node.js', engines: web.engines,
  dependencies: { ws: web.dependencies.ws },
}, null, 2) + '\n');
