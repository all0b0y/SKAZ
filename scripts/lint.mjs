import { spawnSync } from 'node:child_process';

import { lintResults, verify } from './legacy-budget.mjs';

const active = [
  'paper',
  'electron',
  'frontend/src/api',
  'frontend/src/spec',
  'frontend/src/kb/api/bbChatClient.ts',
  'frontend/src/kb/chat/webCitation.test.tsx',
];
const oxlint = ['node_modules/oxlint/bin/oxlint', '--config', 'oxlint.config.mts', '--ignore-path', '.gitignore'];
const [scope, ...args] = process.argv.slice(2);

if (scope === 'product') {
  const run = spawnSync(process.execPath, [...oxlint, ...active, ...args], { stdio: 'inherit' });
  if (run.error) { throw run.error; }
  process.exitCode = run.status ?? 1;
} else if (scope === 'legacy') {
  const excludes = active.map(path => `--ignore-pattern=/${path}`);
  const run = spawnSync(process.execPath, [...oxlint, ...excludes, '--format=json', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 8 * 1024 * 1024,
  });
  if (run.error) { throw run.error; }
  verify('lint', lintResults(JSON.parse(run.stdout), run.status));
} else {
  throw new Error('Choose a lint scope (product or legacy)');
}
