import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { assertRequiredResults, changedPaths, classifyChanges, requiredJobs, surfaces } from './ci-scope.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(new URL('../packages/web/package.json', import.meta.url));
const { parse } = require('yaml');
const workflow = parse(fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const all = classifyChanges([], { full: true });

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'varin-ci-surface-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=CI fixture', '-c', 'user.email=ci@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
  const write = (file, content = 'fixture\n') => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  };
  const commit = file => {
    if (file) write(file);
    git('add', '-A'); git('commit', '--quiet', '-m', `Fixture ${file ?? 'change'}`);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet');
  fs.appendFileSync(path.join(cwd, '.git/info/exclude'), '\n/event.json\n/output\n');
  const base = commit('README.md');
  const detect = (eventName, { before = base, pullRequestBase = base, full = false, called = false, qualification = 'all' } = {}) => {
    const eventPath = path.join(cwd, 'event.json');
    const outputPath = path.join(cwd, 'output');
    fs.writeFileSync(eventPath, JSON.stringify({ before, pull_request: { base: { sha: pullRequestBase } } }));
    fs.writeFileSync(outputPath, '');
    execFileSync(process.execPath, [path.join(root, 'scripts/ci-scope.mjs')], {
      cwd, env: { ...process.env, GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventPath,
        GITHUB_OUTPUT: outputPath, GITHUB_STEP_SUMMARY: '', CI_FULL: String(full), CI_CALLED: String(called), CI_QUALIFICATION: qualification },
    });
    return Object.fromEntries(fs.readFileSync(outputPath, 'utf8').trim().split('\n').map(line => {
      const [name, value] = line.split('='); return [name, value === 'true'];
    }));
  };
  return { cwd, git, write, commit, base, detect };
}

test('manual/scheduled qualification covers every owner even without a changed diff', t => {
  const f = fixture(t);
  for (const event of ['workflow_dispatch', 'schedule']) assert.deepEqual(f.detect(event, { before: '' }), all);
  assert.ok(Object.hasOwn(workflow.on, 'workflow_dispatch'));
  assert.ok(workflow.on.schedule.length > 0);
});

test('reusable release quality uses exact source and cannot recurse into container validation', t => {
  const f = fixture(t);
  const scope = f.detect('push', { full: true, called: true });
  assert.equal(scope.container, false);
  assert.equal(scope.toolbelt, false);
  for (const name of surfaces) assert.equal(scope[name], !['browser', 'package_tests', 'container', 'toolbelt'].includes(name), name);
  assert.equal(workflow.on.workflow_call.inputs.source_sha.required, true);
  assert.equal(workflow.jobs.changes.outputs.full, '${{ steps.surface.outputs.full }}');
});

test('container qualification requires Linux source, Rust and production evidence while desktop qualification stays complete', t => {
  const f = fixture(t);
  const scope = f.detect('workflow_dispatch', { full: true, called: true, qualification: 'container' });
  for (const name of ['code', 'native', 'rust', 'production', 'frontend', 'security', 'full']) assert.equal(scope[name], true, name);
  for (const name of ['windows', 'macos', 'android', 'container', 'toolbelt']) assert.equal(scope[name], false, name);
  const required = requiredJobs(scope);
  for (const job of ['portable-source', 'production-preflight', 'native-build', 'linux-native', 'rust-workspace', 'production-build']) assert.equal(required[job], true, job);
  for (const job of ['windows-runtime', 'windows-native-build', 'windows-native', 'windows-workspace', 'macos-storage', 'android-build']) {
    assert.equal(required[job], false, job); assert.equal(requiredJobs(all)[job], true, job);
  }
  assert.throws(() => classifyChanges([], { full: true, qualification: 'container' }));
  assert.throws(() => classifyChanges([], { full: true, called: true, qualification: 'unknown' }));
  const policy = workflow.jobs.changes.steps.find(step => step.with?.path === '.ci-tooling');
  assert.equal(policy.with.ref, '${{ github.sha }}');
  assert.equal(workflow.jobs['source-quality'].steps[0].with.ref, '${{ github.sha }}');
});

test('prose and known renderer edits avoid unrelated native/platform products', t => {
  const f = fixture(t);
  f.commit('docs/guide.md'); f.commit('packages/docs/page.mdx');
  assert.equal(f.detect('pull_request').code, false);
  f.commit('packages/ui/src/components/titlebar.tsx');
  const scope = f.detect('push');
  assert.equal(scope.code, true); assert.equal(scope.frontend, true); assert.equal(scope.browser, true);
  for (const name of ['native', 'rust', 'windows', 'macos', 'production', 'container', 'full']) assert.equal(scope[name], false, name);
});

test('owner/dependency/build input decisions include the actual downstream boundaries', () => {
  const cases = [
    ...['ui-auth.ts', 'ui-passkeys.ts'].map(owner =>
      [`packages/web/application-host/lib/ui-auth/${owner}`, ['native', 'production', 'windows', 'macos'], ['rust', 'container', 'android']]),
    ...['connections/ssh-manager.ts', 'tunnels/executable-search.ts', 'relay/host-lock.ts'].map(owner =>
      [`packages/web/application-host/lib/${owner}`, ['native', 'production', 'windows', 'macos'], []]),
    ...['storage/service.ts', 'kernel/source-launch.ts', 'recovery/journal-engine.ts', 'credentials/service.ts',
      'structure/grammar-store.ts', 'language-support/runtime.ts', 'projects/project-config.ts'].map(owner =>
      [`packages/web/application-host/lib/${owner}`, ['native', 'production', 'windows', 'macos'], []]),
    ['packages/web/cli/lib/cli-startup.ts', ['native', 'production', 'windows', 'macos'], []],
    ...['configuration-watch.ts', 'package-manager.ts', 'cloudflare-tunnel.ts'].map(helper =>
      [`packages/web/application-host/lib/${helper}`, ['native', 'production', 'windows', 'macos'], ['rust', 'android']]),
    ['packages/web/application-host/lib/mcp/sources.ts', ['native', 'production', 'windows', 'macos'], []],
    ...['memory/thread-remember.ts', 'extensions/invocation-principal.ts'].map(owner =>
      [`packages/web/application-host/lib/${owner}`, ['native', 'production', 'windows', 'macos'], ['rust', 'container', 'full']]),
    ...['application-host/lib/memory/thread-remember.test.ts', 'application-host/lib/extensions/invocation-principal.test.ts',
      'application-host/lib/deadline.test.ts', 'cli/cli.test.ts'].map(owner =>
      [`packages/web/${owner}`, ['code', 'windows', 'macos'], ['native', 'rust', 'production', 'container', 'full']]),
    ['packages/web/application-host/lib/research/experiments.test.ts', ['code'], ['native', 'production', 'windows', 'macos']],
    ...['kernel/kernel-process.native.test.ts', 'knowledge/store.smoke.test.ts', 'kernel/kernel-client.test.ts',
      'kernel/process.test-helper.ts', 'kernel/process.fixture.ts'].map(owner =>
      [`packages/web/application-host/lib/${owner}`, ['native', 'production', 'windows', 'macos'], ['rust', 'container']]),
    ['kernel/crates/varin-runtime/tests/host_job_review.rs', ['code', 'native', 'rust'], ['production', 'container', 'windows', 'macos', 'full']],
    ...['varin-runtime/tests/fixtures/input_admission.rs', 'varin-computer-windows/tests/transport.rs'].map(owner =>
      [`kernel/crates/${owner}`, ['native', 'rust', 'windows', 'macos', 'production', 'container'], []]),
    ['kernel/crates/varin-runtime/src/catalog.rs', ['native', 'rust', 'windows', 'macos', 'production', 'container'], []],
    ['packages/workspace-driver/macos/Volume.swift', ['rust', 'native', 'macos', 'container'], []],
    ['packages/mobile/android/app/build.gradle', ['frontend', 'android'], ['native', 'container']],
    ['.github/actions/android-setup/action.yml', ['android'], ['native']],
    ['packages/electron/main.ts', ['windows', 'macos', 'frontend'], ['native', 'container']],
    ['Dockerfile.base', ['container', 'toolbelt'], ['windows', 'rust']],
    ...['container-check', 'container-images', 'docker-commit'].map(name =>
      [`.github/workflows/${name}.yml`, ['container', 'toolbelt'], ['windows']]),
    ['scripts/build-container-images.mjs', ['container', 'toolbelt'], ['windows', 'rust']],
    ...['smoke-container-budget.mjs', 'smoke-container-stop.mjs'].map(helper =>
      [`scripts/${helper}`, ['container', 'toolbelt'], ['frontend', 'native', 'rust', 'production', 'windows', 'macos', 'android', 'full']]),
    ['packages/web/application-host/lib/research/resources-system.ts', ['native', 'production', 'container'], ['frontend', 'rust', 'windows', 'macos', 'toolbelt', 'android', 'full']],
    ['packages/web/package.json', surfaces, []],
    ['bun.lock', surfaces, []],
    ['scripts/build-products.mjs', surfaces, []],
    ['scripts/build-cache.mjs', surfaces, []],
    ['scripts/kernel-binary-identity.cjs', surfaces, []],
    ['tsconfig.base.json', surfaces, []],
    ['new-unclassified-owner/code.ts', surfaces, []],
    ['.github/dependabot.yml', ['code'], ['native', 'windows', 'container']],
    ['THIRD_PARTY_NOTICES.md', ['production', 'container'], []],
  ];
  for (const [file, yes, no] of cases) {
    const scope = classifyChanges([file]);
    for (const name of yes) assert.equal(scope[name], true, `${file} requires ${name}`);
    for (const name of no) assert.equal(scope[name], false, `${file} does not affect ${name}`);
  }
});

test('missing/unavailable bases and mixed unknown diffs require full qualification', t => {
  const f = fixture(t);
  f.commit('packages/ui/src/feature.ts');
  assert.deepEqual(f.detect('push', { before: '0'.repeat(40) }), all);
  assert.deepEqual(f.detect('push', { before: '' }), all);
  assert.deepEqual(classifyChanges(['docs/guide.md', 'new-package/README.runtime-template.md']), all);
});

test('deletions and cross-owner moves still qualify the original input', t => {
  const f = fixture(t);
  const original = process.platform === 'win32' ? 'kernel/crates/old owner 中文.rs' : 'kernel/crates/old owner\n.rs';
  const portable = 'packages/web/application-host/lib/memory/thread-remember.test.ts';
  const before = f.commit(original);
  fs.mkdirSync(path.dirname(path.join(f.cwd, portable)), { recursive: true });
  f.git('mv', original, portable);
  const moved = f.commit();
  assert.deepEqual(new Set(changedPaths({ cwd: f.cwd, eventName: 'push', event: { before } })), new Set([original, portable]));
  assert.equal(f.detect('push', { before }).rust, true);
  f.git('rm', portable); f.commit();
  const deleted = f.detect('push', { before: moved });
  assert.equal(deleted.windows, true); assert.equal(deleted.native, false);
  for (const files of [[portable, original], [original, portable]]) assert.equal(classifyChanges(files).rust, true);
});

test('the qualification gate rejects every missing/failed/cancelled/unexpectedly skipped requirement', () => {
  const expectedJobs = Object.keys(requiredJobs(all));
  assert.deepEqual(new Set(workflow.jobs['source-quality'].needs), new Set(['changes', ...expectedJobs]));
  for (const scope of [all, ...['docs/guide.md', 'packages/ui/src/file.ts',
    'packages/web/application-host/lib/memory/thread-remember.ts', 'bun.lock',
    'packages/web/application-host/lib/memory/thread-remember.test.ts',
    'kernel/crates/varin-runtime/tests/host_job_review.rs'].map(file => classifyChanges([file]))]) {
    const needs = { changes: { result: 'success' }, ...Object.fromEntries(Object.entries(requiredJobs(scope))
      .map(([job, required]) => [job, { result: required ? 'success' : 'skipped' }])) };
    assert.doesNotThrow(() => assertRequiredResults(scope, needs));
    for (const job of ['changes', ...expectedJobs]) for (const result of ['failure', 'cancelled', 'missing', 'skipped', 'success']) {
      if (result === needs[job].result) continue;
      assert.throws(() => assertRequiredResults(scope, { ...needs, [job]: { result } }), undefined, `${job} ${result}`);
    }
    for (const job of ['changes', ...expectedJobs]) {
      const incomplete = { ...needs }; delete incomplete[job];
      assert.throws(() => assertRequiredResults(scope, incomplete));
    }
  }
  assert.throws(() => requiredJobs({ ...all, native: undefined }));
  const bad = spawnSync(process.execPath, ['scripts/ci-scope.mjs', 'gate'], { cwd: root,
    env: { ...process.env, CI_NEEDS: JSON.stringify({ changes: { result: 'success', outputs: {} } }) }, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
});

test('Host-only changes exercise native contracts without scheduling the Rust workspace', () => {
  const host = requiredJobs(classifyChanges(['packages/web/application-host/lib/memory/thread-remember.ts']));
  const rust = requiredJobs(classifyChanges(['kernel/crates/varin-runtime/src/catalog.rs']));
  assert.ok(host['linux-native'] && !host['rust-workspace']);
  assert.ok(rust['linux-native'] && rust['rust-workspace'] && rust['native-build']);
});

test('native jobs consume the published kernel for their platform, not another build', () => {
  for (const [producer, consumers] of [
    ['native-build', ['linux-native', 'rust-workspace', 'browser-tests', 'production-build']],
    ['windows-native-build', ['windows-native']],
  ]) {
    const artifact = workflow.jobs[producer].steps.find(step => step.uses?.startsWith('actions/upload-artifact@')).with.name;
    for (const id of consumers) {
      const job = workflow.jobs[id], download = job.steps.find(step => step.uses?.startsWith('actions/download-artifact@') && step.with.name === artifact);
      assert.ok(job.needs.includes(producer) && download, id);
      assert.equal(job.env.VARIN_KERNEL_ARTIFACT, '${{ github.workspace }}/' + download.with.path);
    }
  }
  // Retrying a native Windows check should not rerun the source or Rust workspace suite.
  assert.deepEqual(new Set(workflow.jobs['windows-native'].needs), new Set(['changes', 'windows-native-build']));
});

test('UI and Host tests have one primary runner and platform checks collect their OS-sensitive owners', () => {
  function discover(owner, config) {
    const cwd = path.join(root, 'packages', owner);
    const entries = JSON.parse(execFileSync(process.execPath,
      [path.join(root, 'node_modules/vitest/vitest.mjs'), 'list', '--filesOnly', '--json', '--config', config], { cwd, encoding: 'utf8' }));
    return new Set(entries.map(entry => path.relative(root, path.resolve(cwd, typeof entry === 'string' ? entry : entry.file)).replaceAll('\\', '/')));
  }
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', 'packages/web', 'packages/ui'],
    { cwd: root, encoding: 'utf8' }).split('\0').filter(file => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file) && fs.existsSync(path.join(root, file)));
  const ui = discover('ui', 'vitest.config.ts'), host = discover('web', 'vitest.config.ts');
  const native = discover('web', 'vitest.kernel.config.ts'), platform = discover('web', 'vitest.platform.config.ts');
  const platformNative = discover('web', 'vitest.kernel.platform.config.ts');
  for (const file of files) {
    const node = file === 'packages/web/application-host/lib/kernel/kernel-client.test.ts'
      || (file.startsWith('packages/web/application-host/') && file.endsWith('.smoke.test.ts'));
    assert.equal([ui, host, native].filter(lane => lane.has(file)).length + Number(node), 1, file + ': expected exactly one primary runner');
    if (host.has(file) && /^packages\/web\/(?:application-host|cli)\//.test(file) && classifyChanges([file]).windows) assert.ok(platform.has(file), file);
  }
  for (const file of platform) assert.ok(host.has(file), file);
  for (const file of platformNative) assert.ok(native.has(file), file);
  for (const suffix of ['terminal/shell-integration.live.native.test.ts', 'kernel/kernel-process.native.test.ts',
    'kernel/storage-adapter.native.test.ts', 'recovery/kernel-durable-engine.native.test.ts', 'documents/watch.native.test.ts']) {
    assert.ok(platformNative.has('packages/web/application-host/lib/' + suffix), suffix);
  }
});

test('release automation can build an older source without borrowing its tool setup', () => {
  const release = parse(fs.readFileSync(new URL('../.github/workflows/desktop-release.yml', import.meta.url), 'utf8'));
  const steps = release.jobs.android.steps;
  const source = steps.find(step => step.uses?.startsWith('actions/checkout@') && !step.with.path);
  assert.equal(source.with.ref, '${{ needs.prepare.outputs.sha }}');
  const setup = steps.find(step => step.uses?.endsWith('/.github/actions/android-setup'));
  const checkout = steps.find(step => step.uses?.startsWith('actions/checkout@') && step.with.path
    && setup.uses.startsWith(`./${step.with.path}/`));
  assert.equal(checkout.with.ref, '${{ github.sha }}');
  const setupPath = setup.uses.slice(`./${checkout.with.path}/`.length);
  assert.ok(checkout.with['sparse-checkout'].trim().split('\n').some(directory =>
    setupPath === directory || setupPath.startsWith(`${directory}/`)));
  assert.ok(steps.indexOf(checkout) < steps.indexOf(setup));
  const build = release.jobs['native-build'];
  const glibcCheck = build.steps.find(step => step.run?.includes('check-linux-glibc.mjs'));
  const tooling = build.steps.find(step => step.with?.path === '.release-automation');
  assert.equal(tooling.with.ref, '${{ github.sha }}');
  assert.ok(glibcCheck.run.includes('.release-automation/scripts/check-linux-glibc.mjs'));
  assert.ok(build.steps.indexOf(tooling) < build.steps.indexOf(glibcCheck));
  const native = release.jobs['native-quality'];
  assert.ok(native.steps.some(step => step.run?.includes('bun run test:rust --no-fail-fast')));
  assert.ok(release.jobs.assemble.needs.includes('native-quality'));
});

test('automatic Dependabot PRs run only lock preflight and a separate, superseding report', () => {
  const preflight = workflow.jobs['dependabot-preflight'];
  assert.equal(preflight.if, "github.event_name == 'pull_request' && github.event.pull_request.user.login == 'dependabot[bot]' && inputs.source_sha == ''");
  assert.equal(workflow.jobs.changes.if, "github.event_name != 'pull_request' || github.event.pull_request.user.login != 'dependabot[bot]' || inputs.source_sha != ''");
  for (const builder of ['build-cloud-runtime', 'build-resource-node']) {
    assert.ok(preflight.steps.some(step => step.run?.includes(`node scripts/${builder}.mjs --check-lock`)))
  };
  assert.ok(preflight.steps.some(step => step.run === 'bun install --lockfile-only --frozen-lockfile --ignore-scripts'));
  const report = parse(fs.readFileSync(new URL('../.github/workflows/dependency-report.yml', import.meta.url), 'utf8'));
  assert.deepEqual(report.on.pull_request_target.types, ['opened', 'reopened', 'synchronize']);
  assert.equal(report.concurrency['cancel-in-progress'], true);
  assert.equal(report.jobs.report.concurrency, undefined);
});
