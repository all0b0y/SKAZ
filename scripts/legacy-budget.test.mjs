import assert from 'node:assert/strict';
import test from 'node:test';

import { checkBudget, lintResults, testResults } from './legacy-budget.mjs';

await test('the budget admits fewer failures but never a new name, duplicate or larger total', () => {
  const known = ['chat: first', 'chat: second'];
  assert.deepEqual(checkBudget(['chat: first'], known, 2), []);
  assert.deepEqual(checkBudget(['chat: third'], known, 2), ['chat: third']);
  assert.deepEqual(checkBudget(['chat: first', 'chat: first'], known, 2), ['chat: first']);
  assert.throws(() => checkBudget(known, known, 1), /limit/);
});

await test('a failed Vitest module or an unfinished run cannot look like an empty failure list', () => {
  const suite = { state: () => 'failed', errors: () => [], children: { allTests: () => [], allSuites: () => [] } };
  assert.throws(() => testResults([], [], 'passed'));
  assert.throws(() => testResults([suite], [], 'interrupted'));
  assert.throws(() => testResults([suite], [new Error('failed setup')], 'failed'));
  assert.throws(() => testResults([{ ...suite, state: () => 'queued' }], [], 'failed'), /Unfinished/);
  assert.throws(() => testResults([{ ...suite, errors: () => [new Error('bad import')] }], [], 'failed'));
});

await test('Oxlint requires a complete report and a matching exit status', () => {
  const report = { number_of_files: 3, diagnostics: [] };
  assert.deepEqual(lintResults(report, 0), []);
  assert.throws(() => lintResults(report, 1));
  assert.throws(() => lintResults(report, null));
  assert.throws(() => lintResults({ diagnostics: [] }, 0));
});

await test('Vitest compares the full suite and title within the project-relative file', () => {
  const failed = { fullName: 'chat > opens', result: () => ({ state: 'failed' }) };
  const passed = { fullName: 'chat > sends', result: () => ({ state: 'passed' }) };
  const file = {
    relativeModuleId: String.raw`kb\chat.test.ts`,
    state: () => 'failed',
    errors: () => [],
    children: { allTests: () => [passed, failed], allSuites: () => [] },
  };
  assert.deepEqual(testResults([file], [], 'failed'), ['kb/chat.test.ts > chat > opens']);
  assert.throws(() => testResults([file], [], 'passed'), /status/);
});

await test('Oxlint distinguishes a different finding under the same rule in the same file', () => {
  const diagnostic = { filename: 'legacy.ts', code: 'eqeqeq', severity: 'error', message: 'Use ===' };
  const diagnostics = [3, 8].map(line => ({ ...diagnostic, labels: [{ span: { line, column: 1 } }] }));
  const findings = lintResults({ number_of_files: 1, diagnostics }, 1);
  assert.deepEqual(checkBudget(findings, [findings[0], findings[0]], 2), ['legacy.ts:8:1 eqeqeq']);
});
