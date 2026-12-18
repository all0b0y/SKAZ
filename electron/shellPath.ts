import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

// An app launched from Finder/Dock inherits launchd's PATH (/usr/bin:/bin:…),
// not the user's shell PATH, so tools installed in ~/.local/bin, Homebrew or
// nvm are invisible to the backend. Read the login shell's PATH once, bounded
// by a timeout; on any failure return null and let the backend fall back to
// standard install folders. The value is only a search path, never executed.

const MARKER = '__SKAZ_PATH__';
export const LOGIN_SHELL_TIMEOUT_MS = 3000;

type Exec = (
  file: string, args: Array<string>, options: { timeout: number; env: NodeJS.ProcessEnv },
  callback: (error: Error | null, stdout: string) => void,
) => void;

/** Pull the PATH printed between markers; shell startup noise is ignored. */
export function parseShellPath(stdout: string): string | null {
  const start = stdout.indexOf(MARKER);
  const end = stdout.indexOf(MARKER, start + MARKER.length);
  if (start < 0 || end < 0) { return null; }
  const value = stdout.slice(start + MARKER.length, end).trim();
  if (!value || value.includes('\n') || !value.split(':').some((p) => p.startsWith('/'))) { return null; }
  return value;
}

let toolPath: Promise<string> | undefined;

/** Where agents are looked for: the login shell's folders, then this process's own. Read once. */
export function agentSearchPath(): Promise<string> {
  if (process.platform === 'win32') {
    const home = homedir();
    const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming');
    const raw = process.env.PATH ?? process.env.Path ?? '';
    const usual = [
      join(home, '.local', 'bin'),
      join(home, '.opencode', 'bin'),
      join(home, '.bun', 'bin'),
      join(localAppData, 'hermes', 'bin'),
      join(localAppData, 'Programs', 'ai.opencode.desktop', 'resources'),
      join(appData, 'npm'),
    ];
    const seen = new Set<string>();
    const dirs: Array<string> = [];
    for (const dir of [...raw.split(delimiter), ...usual]) {
      const cleaned = dir.trim();
      if (!cleaned) { continue; }
      const key = cleaned.toLowerCase();
      if (seen.has(key)) { continue; }
      seen.add(key);
      dirs.push(cleaned);
    }
    return Promise.resolve(dirs.join(delimiter));
  }
  toolPath ??= readLoginShellPath().then((shell) => {
    // The usual install folders, for a shell that is too slow to answer.
    const usual = ['.local/bin', '.opencode/bin', '.bun/bin'].map((dir) => join(homedir(), dir));
    const dirs = [shell ?? '', process.env.PATH ?? ''].flatMap((value) => value.split(':')).filter(Boolean);
    return [...new Set([...dirs, ...usual, '/opt/homebrew/bin', '/usr/local/bin'])].join(':');
  });
  return toolPath;
}

export function readLoginShellPath(
  env: NodeJS.ProcessEnv = process.env,
  exec: Exec = execFile,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  if (platform === 'win32') { return Promise.resolve(null); }
  const shell = env.SHELL && env.SHELL.startsWith('/') ? env.SHELL : '/bin/zsh';
  return new Promise((resolve) => {
    try {
      exec(shell, ['-ilc', `printf '${MARKER}%s${MARKER}' "$PATH"`],
        { timeout: LOGIN_SHELL_TIMEOUT_MS, env: { ...env, TERM: 'dumb' } },
        (_error, stdout) => resolve(parseShellPath(String(stdout ?? ''))));
    } catch {
      resolve(null);
    }
  });
}
