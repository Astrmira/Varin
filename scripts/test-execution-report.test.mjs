import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { assertExecutedVitestTests, requireVitestExecution } from './test-execution-report.mjs';

const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));

test('targeted success is evidence only when Vitest actually executes a matching test', t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'varin-runner-contract-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(path.join(cwd, 'probe.test.js'), [
    'test("runs contract", () => expect(4).toBe(4));',
    'test.skip("skips contract", () => { throw new Error("must not run"); });',
  ].join('\n'));

  const execute = name => requireVitestExecution(
    ['run', '--globals', 'probe.test.js', '--testNamePattern', name],
    args => {
      const result = spawnSync(process.execPath, [vitest, ...args], { cwd, encoding: 'utf8', windowsHide: true });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr + result.stdout);
    },
  );
  execute('runs contract');
  assert.throws(() => execute('does not match'), /no executable tests/u);
  assert.throws(() => execute('skips contract'), /no executable tests/u);
});

test('a missing or invalid execution receipt is not accepted as a pass', () => {
  assert.throws(() => assertExecutedVitestTests({ numPassedTests: 0 }), /missing test counts/u);
  assert.throws(() => requireVitestExecution([], () => {}), /ENOENT/u);
});
