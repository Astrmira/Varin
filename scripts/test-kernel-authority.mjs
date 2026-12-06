import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { transportTestFiles } from './test-node-files.mjs';
import { requireVitestExecution } from './test-execution-report.mjs';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--build' && arg !== '--build-only' && arg !== '--platform' && !arg.startsWith('--vitest-file=') && !arg.startsWith('--vitest-test-name=') && !arg.startsWith('--shard='))) {
  throw new Error('Usage: node scripts/test-kernel-authority.mjs [--build | --build-only] [--platform] [--vitest-file=<path>] [--vitest-test-name=<pattern>] [--shard=<index>/<count>]');
}
const vitestFiles = args.filter((arg) => arg.startsWith('--vitest-file=')).map((arg) => arg.slice('--vitest-file='.length));
const vitestTestNames = args.filter((arg) => arg.startsWith('--vitest-test-name=')).map((arg) => arg.slice('--vitest-test-name='.length));
const shards = args.filter(arg => arg.startsWith('--shard='));
const [shardIndex, shardCount] = shards[0]?.slice('--shard='.length).split('/').map(Number) ?? [1, 1];
if (shards.length > 1 || shards[0] && (!/^--shard=[1-9]\d*\/[1-9]\d*$/.test(shards[0]) || shardIndex > shardCount)) {
  throw new Error('A native test shard must be a 1-based index within its shard count.');
}
if (vitestFiles.some(file => !file.trim())) throw new Error('A native test file filter cannot be empty.');
if (vitestTestNames.length > 1 || vitestTestNames.some(name => !name.trim()) || vitestTestNames.length && !vitestFiles.length) {
  throw new Error('A named native check requires one non-empty test pattern and an explicit test file.');
}
const buildOnly = args.includes('--build-only');
const env = { ...process.env, VARIN_REQUIRE_RELEASE_KERNEL: '1' };

function run(command, arguments_, { collectFailure = false } = {}) {
  const result = spawnSync(command, arguments_, {
    cwd: root, env, stdio: 'inherit', windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.signal || result.status !== 0) {
    const error = new Error(`${command} failed (${result.signal ?? result.status ?? 'unknown exit'})`);
    // A terminated runner is not an ordinary test failure: keep interruption
    // fail-fast rather than starting another suite after cancellation.
    if (result.signal || !collectFailure) throw error;
    console.error(error);
    process.exitCode = 1;
  }
}

if (args.includes('--build') || buildOnly) {
  const toolchain = fs.readFileSync(path.join(root, 'kernel/rust-toolchain.toml'), 'utf8');
  const channel = /^channel\s*=\s*"([^"]+)"/m.exec(toolchain)?.[1];
  if (!channel) throw new Error('kernel/rust-toolchain.toml has no pinned channel');
  env.RUSTUP_TOOLCHAIN = channel;
  run('rustup', ['toolchain', 'install', channel, '--profile', 'minimal', '--component', 'rustfmt']);
  run(process.execPath, ['scripts/build-kernel.mjs']);
}
if (buildOnly) process.exit(0);

const defaultBinary = path.join(root, 'kernel/target/release', process.platform === 'win32' ? 'varin-kernel.exe' : 'varin-kernel');
const binary = env.VARIN_TEST_KERNEL_PATH?.trim() || env.VARIN_KERNEL_PATH?.trim() || defaultBinary;
if (!fs.existsSync(binary)) {
  throw new Error('Native kernel acceptance cannot skip a missing binary. Run bun run kernel:build or pass --build.');
}
// Every native acceptance fixture must use the binary that this invocation
// verified.  Some fixtures run through a shared process/PTY helper while
// others construct KernelClient directly; keep both explicit so a stale
// developer binary (or a target-triple build) cannot be selected implicitly.
env.VARIN_TEST_KERNEL_PATH = binary;
env.VARIN_KERNEL_PATH = binary;
run(process.execPath, ['scripts/generate-kernel-protocol.mjs', '--check']);
// Prerequisites above fail fast; independent test runners both report failures.
// A default invocation covers both runners. A targeted Vitest invocation must
// not silently run the unrelated full node:test transport suite first.
if (vitestFiles.length === 0 && shardIndex === 1) {
  run(process.execPath, ['--import', 'tsx', '--test', ...transportTestFiles], { collectFailure: true });
}
// The kernel Vitest config collects *.native.test.ts: every file that starts real kernels, durable
// stores or OS process trees runs here and nowhere else. These tests start real
// native resources, so serialize files on every runner; concurrency within
// each test remains exercised without coupling teardown to another fixture.
const config = args.includes('--platform') ? 'packages/web/vitest.kernel.platform.config.ts' : 'packages/web/vitest.kernel.config.ts';
const migrationSuite = path.join(root, 'packages/web/application-host/lib/knowledge/database.native.test.ts');
if (!env.VARIN_TDB_MIGRATOR_PATH && (!vitestFiles.length || vitestFiles.some(file => migrationSuite.includes(path.normalize(file))))) {
  const { prepareTriviumMigrator } = await import('./prepare-trivium-migrator.mjs');
  env.VARIN_TDB_MIGRATOR_PATH = prepareTriviumMigrator();
}
const vitestArgs = ['node_modules/vitest/vitest.mjs', 'run', '--config', config,
  ...shards,
  ...vitestFiles,
  ...vitestTestNames.flatMap(name => ['--testNamePattern', name]),
  '--no-file-parallelism',
];
if (vitestFiles.length) {
  requireVitestExecution(vitestArgs, args => run(process.execPath, args));
} else {
  run(process.execPath, vitestArgs, { collectFailure: true });
}
