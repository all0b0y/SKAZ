import { realpath, stat } from 'node:fs/promises';

/** A batch write consumes the current native folder selection. A replaced directory must be selected again. */
export function createBbExportTarget() {
  let selected: { path: string; dev: number; ino: number } | undefined;
  return {
    async remember(path: string | null) {
      selected = undefined;
      if (!path) { return; }
      const canonical = await realpath(path);
      const entry = await stat(canonical);
      if (entry.isDirectory()) { selected = { path: canonical, dev: entry.dev, ino: entry.ino }; }
    },
    async consume(path: string) {
      const target = selected;
      selected = undefined;
      if (!target || path !== target.path) { return false; }
      try {
        const [canonical, entry] = await Promise.all([realpath(path), stat(path)]);
        return canonical === target.path && entry.isDirectory() && entry.dev === target.dev && entry.ino === target.ino;
      } catch { return false; }
    },
  };
}
