import { execFileSync } from 'node:child_process';
import { copyFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('./bb-runtime/', import.meta.url));
const stage = fileURLToPath(new URL('../.runtime/bb/', import.meta.url));
await mkdir(stage, { recursive: true });
await Promise.all(['package.json', 'package-lock.json'].map((name) =>
  copyFile(join(source, name), join(stage, name)),
));

// The pinned packages ship the native arm64 bindings already exercised in Electron.
// Build-time npm stages the closure. The installed app starts it directly with Electron.
const args = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
if (process.platform === 'win32') {
  execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'npm', ...args], {
    cwd: stage,
    stdio: 'inherit',
  });
} else {
  execFileSync('npm', args, { cwd: stage, stdio: 'inherit' });
}
const require = createRequire(import.meta.url);
const seedScript = fileURLToPath(new URL('./bb-policy-seed.mjs', import.meta.url));
execFileSync(process.execPath, [seedScript, stage, require('electron')], { stdio: 'inherit' });
