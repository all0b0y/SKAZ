import { readFileSync } from 'node:fs';

const limits = { test: 195, lint: 390 };

export function checkBudget(actual, known, limit) {
  if (actual.length > limit || known.length > limit) {
    throw new Error(`Legacy limit ${limit} exceeded (reported ${actual.length}, recorded ${known.length})`);
  }
  const remaining = [...known];
  return actual.filter(name => {
    const index = remaining.indexOf(name);
    if (index === -1) { return true; }
    remaining.splice(index, 1);
    return false;
  });
}

export function testResults(modules, unhandled, reason) {
  if (!modules.length || !['passed', 'failed'].includes(reason) || unhandled.length) {
    throw new AggregateError(unhandled, 'Legacy test run did not complete cleanly');
  }
  const results = [];
  let total = 0;
  for (const file of modules) {
    for (const suite of [file, ...file.children.allSuites()]) {
      if (['pending', 'queued'].includes(suite.state())) {
        throw new Error(`Unfinished suite in ${file.relativeModuleId}`);
      }
      const errors = suite.errors();
      if (errors.length) { throw new AggregateError(errors, `Legacy suite error in ${file.relativeModuleId}`); }
    }
    for (const item of file.children.allTests()) {
      const { state } = item.result();
      if (state === 'pending') { throw new Error(`Unfinished test: ${item.fullName}`); }
      if (state === 'failed') {
        results.push(`${file.relativeModuleId.replaceAll('\\', '/')} > ${item.fullName}`);
      }
      total++;
    }
  }
  if (!total || (reason === 'failed') !== (results.length > 0)) {
    throw new Error('Legacy test results do not match the run status');
  }
  process.stdout.write(`Legacy Vitest: ${total} tests in ${modules.length} files\n`);
  return results;
}

export function lintResults(report, status) {
  if (!(report.number_of_files > 0) || !Array.isArray(report.diagnostics)
      || status !== (report.diagnostics.some(d => d.severity === 'error') ? 1 : 0)) {
    throw new Error('Incomplete or unsuccessful legacy Oxlint run');
  }
  return report.diagnostics.map(d => {
    const file = d.filename.replaceAll('\\', '/');
    const span = d.labels?.[0]?.span;
    process.stdout.write(`${file}:${span?.line}:${span?.column} ${d.code} ${d.message}\n`);
    return `${file}:${span?.line}:${span?.column} ${d.code}`;
  });
}

export function verify(kind, issues) {
  const known = JSON.parse(readFileSync(new URL('./legacy-failures.json', import.meta.url), 'utf8'))[kind];
  const limit = limits[kind];
  if (kind === 'test') {
    for (const issue of issues.toSorted()) { process.stdout.write(`FAIL ${issue}\n`); }
  }
  process.stdout.write(`Legacy ${kind}: ${issues.length} failures, limit ${limit}.\n`);
  const added = checkBudget(issues, known, limit);
  if (added.length) { throw new Error(`New legacy failures:\n${added.join('\n')}`); }
  process.stdout.write('No new legacy failures.\n');
}
