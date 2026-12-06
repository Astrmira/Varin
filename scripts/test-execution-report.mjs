import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function assertExecutedVitestTests(report) {
  const { numPassedTests, numFailedTests } = report;
  if (![numPassedTests, numFailedTests].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('Vitest execution report is missing test counts');
  }
  if (numPassedTests + numFailedTests === 0) {
    throw new Error('Vitest matched no executable tests; check the file and test name filters');
  }
}

// Vitest can exit successfully for a valid file with no matching case or
// when the only matching case is skipped. Check the same run's report, not a
// separate list call which can disagree with runtime skipping.
export function requireVitestExecution(args, run) {
  const dir = mkdtempSync(path.join(tmpdir(), 'varin-test-execution-'));
  try {
    const file = path.join(dir, 'results.json');
    run([...args, '--reporter=default', '--reporter=json', '--outputFile.json=' + file]);
    assertExecutedVitestTests(JSON.parse(readFileSync(file, 'utf8')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
