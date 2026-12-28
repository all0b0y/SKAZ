import { testResults, verify } from './legacy-budget.mjs';

// Vitest sets its exit code before this hook. Clear known assertion failures only
// after checking for suite errors, interruption, new failures and the total limit.
export default class LegacyReporter {
  onTestRunEnd(modules, unhandled, reason) {
    const failures = testResults(modules, unhandled, reason);
    verify('test', failures);
    if (failures.length && process.exitCode === 1) { process.exitCode = 0; }
  }
}
