// Product rules a reviewer kept repeating, as checks. Existing violations are counted in lint-baseline.json and may only
// go down: a file over its count fails, a file under it asks for a lower baseline. SPEC_LINT_UPDATE=1 rewrites it.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../..');
const BASELINE = resolve(__dirname, 'lint-baseline.json');

function walk(dir: string, keep: (path: string) => boolean): Array<string> {
  if (!existsSync(dir)) { return []; }
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name.startsWith('.')) { return []; }
    return statSync(path).isDirectory() ? walk(path, keep) : keep(path) ? [path] : [];
  });
}
const rel = (p: string) => relative(ROOT, p).split('\\').join('/');
const notTest = (p: string) => !/\.(test|spec)\.tsx?$|[\\/](test|fake|spec|board)[\\/]|\.fixture\.tsx?$|fake[A-Z]\w*\.ts$|[\\/]testing\.tsx?$/.test(p);
const CODE = [...walk(join(ROOT, 'frontend/src'), (p) => /\.tsx?$/.test(p) && notTest(p)),
  ...walk(join(ROOT, 'electron'), (p) => /\.ts$/.test(p) && notTest(p))];
const CSS = walk(join(ROOT, 'frontend/src'), (p) => p.endsWith('.css'));
const text = new Map([...CODE, ...CSS].map((p) => [p, readFileSync(p, 'utf8')]));

type Rule = { id: string; why: string; count: (path: string, src: string) => number };
const hits = (src: string, re: RegExp) => [...src.matchAll(re)].length;

/** Innermost `selector { declarations }` blocks, comments removed. */
const blocks = (css: string) => [...css.replaceAll(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map((m) => ({ sel: (m[1] ?? '').trim(), body: m[2] ?? '' }));

const RULES: Array<Rule> = [
  { id: 'stub-import', why: 'production code imports a test helper or a fake',
    count: (p, s) => (p.endsWith('.css') ? 0 : hits(s, /from\s+['"][^'"]*(\/test\/|\/fake\/|\/fake[A-Z]\w*)['"]/g)) },
  { id: 'stub-marker', why: 'unfinished work left in shipped code',
    count: (p, s) => (p.endsWith('.css') ? 0 : hits(s, /\b(TODO|FIXME|XXX)\b/g) + hits(s, /not implemented|coming soon|lorem ipsum/gi)) },
  { id: 'stub-handler', why: 'a control that does nothing',
    count: (p, s) => (p.endsWith('.tsx') ? hits(s, /\bon[A-Z]\w*=\{\s*\(\)\s*=>\s*(\{\s*\}|undefined|null|void 0)\s*\}/g) : 0) },
  { id: 'icon-in-heading', why: 'headings carry words only',
    count: (p, s) => {
      if (!p.endsWith('.tsx')) { return 0; }
      const lucide = [...s.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](lucide-react|@animateicons\/react)['"]/g)]
        .flatMap((m) => (m[1] ?? '').split(',').map((n) => n.trim().split(/\s+as\s+/).pop() ?? '').filter(Boolean));
      const icon = new RegExp(`<(svg|Icon|[A-Z]\\w*Icon${lucide.length ? `|${lucide.join('|')}` : ''})\\b`);
      return [...s.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/g)].filter((m) => icon.test(m[2] ?? '')).length;
    } },
  { id: 'side-bar', why: 'a selected row is marked by tone, never by a bar at its edge',
    count: (p, s) => (!p.endsWith('.css') ? 0 : blocks(s).filter((b) =>
      /\[aria-(current|selected|checked|pressed)|\.(is-)?(active|selected|current)\b|:checked/.test(b.sel)
      && (/border-(left|inline-start)(-width|-color|-style)?\s*:\s*(?!none|0(px)?\s*[;}]|0(px)?$)/m.test(b.body)
        || /box-shadow\s*:[^;]*inset\s+-?[1-9][\d.]*px\s+0/.test(b.body))).length) },
  { id: 'motion-unguarded', why: 'animation without a reduced-motion rule in the same stylesheet',
    count: (p, s) => (p.endsWith('.css') && /@keyframes|animation\s*:\s*(?!none)/.test(s) && !s.includes('prefers-reduced-motion') ? 1 : 0) },
  { id: 'loop-awake', why: 'a frame loop that keeps running while the window is hidden',
    count: (p, s) => (!p.endsWith('.css') && hits(s, /requestAnimationFrame\(/g) > 1
      && !/document\.hidden|visibilityState|visibilitychange|IntersectionObserver|prefers-reduced-motion/.test(s) ? 1 : 0) },
];

type Counts = Record<string, Record<string, number>>;
function measure() {
  const out: Counts = {};
  for (const rule of RULES) {
    const found: Record<string, number> = {};
    for (const [path, src] of text) {
      const n = rule.count(path, src);
      if (n > 0) { found[rel(path)] = n; }
    }
    out[rule.id] = found;
  }
  return out;
}

const now = measure();
if (process.env.SPEC_LINT_UPDATE === '1') { writeFileSync(BASELINE, `${JSON.stringify(now, null, 2)}\n`); }
function isCounts(value: unknown): value is Counts {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.values(value).every((files: unknown) => typeof files === 'object' && files !== null
      && !Array.isArray(files) && Object.values(files).every((n: unknown) =>
        typeof n === 'number' && Number.isSafeInteger(n) && n >= 0));
}

const base: unknown = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {};
if (!isCounts(base)) { throw new Error('Invalid product lint baseline'); }

describe('product lint', () => {
  it('reads the renderer and the main process', () => {
    expect(CODE.length).toBeGreaterThan(200);
    expect(CSS.length).toBeGreaterThan(15);
  });

  for (const rule of RULES) {
    it(`${rule.id}: ${rule.why}`, () => {
      const allowed = base[rule.id] ?? {};
      const found = now[rule.id] ?? {};
      const worse = Object.entries(found).filter(([f, n]) => n > (allowed[f] ?? 0)).map(([f, n]) => `${f}: ${n} > ${allowed[f] ?? 0}`);
      const better = Object.entries(allowed).filter(([f, n]) => (found[f] ?? 0) < n).map(([f, n]) => `${f}: ${found[f] ?? 0} < ${n}`);
      expect({ worse, lowerTheBaseline: better }).toEqual({ worse: [], lowerTheBaseline: [] });
    });
  }
});
