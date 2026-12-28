// [perf:M02] [perf:P29] [perf:P30] [perf:P31]
// The candidate is the built Paper renderer. The reference is always a Git main
// commit, unpacked and built under tmp with that commit's own lock files.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { init, parse } from 'es-module-lexer';
import { JSDOM } from 'jsdom';

const root = fileURLToPath(new URL('../..', import.meta.url));
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const shared = ['P29.chats', 'P29.materials', 'P29.wiki', 'P30.write', 'P31'];
const origin = 'https://skaz.invalid';
const boardPath = /(?:^|\/)(?:design[-_]?board(?:[./_-]|$)|review\.js$)/iu;
const normalize = (spec, importer) => {
  const url = new URL(spec, origin + '/' + importer);
  if (url.origin !== origin || url.protocol !== 'https:') {
    throw new Error('Nonlocal script in the renderer');
  }
  const name = decodeURIComponent(url.pathname.slice(1));
  if (!name || name.split(/[\\/]/u).includes('..')) {
    throw new Error('Invalid script path');
  }
  return name;
};

export async function inspectBundle(directory, paper = false, requireMaps = true) {
  await init;
  const entry = 'index.html';
  const dom = new JSDOM(readFileSync(join(directory, entry), 'utf8'));
  const { document } = dom.window;
  const startup = new Set();
  const deferred = new Set();
  const visited = new Map();
  let inline = 0;
  function follow(code, file, eager) {
    for (const spec of parse(code, file)[0]) {
      // import.meta and nonliteral dynamic imports have no static edge.
      if (spec.n === undefined) { continue; }
      const target = normalize(spec.n, file);
      if (spec.d >= 0) { deferred.add(target); }
      else { visit(target, eager); }
    }
  }
  function visit(file, eager) {
    if (visited.has(file)) { return; }
    const source = readFileSync(join(directory, file));
    visited.set(file, source.length);
    if (eager) { startup.add(file); }
    follow(source.toString('utf8'), file, eager);
  }
  for (const script of document.querySelectorAll('script')) {
    if (script.type && !['module', 'text/javascript', 'application/javascript'].includes(script.type)) {
      continue;
    }
    const src = script.getAttribute('src');
    if (src) { visit(normalize(src, entry), true); }
    else {
      inline += Buffer.byteLength(script.textContent);
      follow(script.textContent, entry, true);
    }
  }
  for (const link of document.querySelectorAll('link[rel="modulepreload"],link[rel="preload"][as="script"]')) {
    visit(normalize(link.getAttribute('href'), entry), true);
  }
  dom.window.close();
  if (!startup.size) { throw new Error('No bundled JS in renderer/index.html'); }
  // Resolve lazy imports only after the static closure has been exhausted.
  for (const file of deferred) { visit(file, false); }
  const chunks = [...startup].map(file => ({file, bytes: visited.get(file)}));
  const result = {bytes: chunks.reduce((sum, chunk) => sum + chunk.bytes, inline), chunks, inline};
  if (!paper) { return result; }
  const manifest = json(join(directory, '.vite', 'manifest.json'));
  const modules = new Map();
  for (const file of visited.keys()) {
    const map = join(directory, file + '.map');
    if (!existsSync(map) && !requireMaps) { continue; }
    const {sources} = json(map);
    if (!Array.isArray(sources)) { throw new Error('Missing source paths for ' + file); }
    modules.set(file, sources);
    if (startup.has(file) && sources.some(path => /\/paper\/src\/(?:study|explore)\//u.test(path) || boardPath.test(path))) {
      throw new Error('Study, Explore or the design board appear in startup sources for ' + file);
    }
  }
  function verifyDynamic(name) {
    const source = 'src/' + name + '/index.tsx';
    // Rollup can combine a dynamic entry with its own shared dependencies,
    // leaving a manifest key like _index-HASH.js without a src field.
    const chunk = Object.values(manifest).find(item => item.src === source ||
      modules.get(item.file)?.some(path => path.endsWith('/' + source)) ||
      (!requireMaps && name === 'study' && ['NewDeck', 'Review', 'Quiz'].every(page =>
        item.dynamicImports?.includes('src/study/' + page + '.tsx'))));
    if (!chunk?.isDynamicEntry || !deferred.has(chunk.file) || startup.has(chunk.file)) {
      throw new Error('Expected a reachable, deferred Paper chunk for ' + source);
    }
    return chunk.file;
  }
  const board = Object.entries(manifest).filter(([key, value]) =>
    boardPath.test(value.src || key) || modules.get(value.file)?.some(path => boardPath.test(path)));
  for (const [, chunk] of board) {
    if (startup.has(chunk.file)) { throw new Error('Design board is part of startup'); }
  }
  return {...result, explore: verifyDynamic('explore'), study: verifyDynamic('study'),
    maps: modules.size, board: board.length ? 'outside startup' :
      (requireMaps ? 'absent from reachable modules' : 'no manifest entry')};
}

function run(cmd, args, cwd, env, capture = false) {
  return execFileSync(cmd, args, {cwd, env, encoding: 'utf8',
    stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit']})?.trim();
}
function revision(path, ref) {
  return run('git', ['rev-parse', '--verify', ref + '^{commit}'], path, undefined, true);
}
function extract(path, remote, scratch) {
  const ref = remote ? 'refs/remotes/origin/main' : 'refs/heads/main';
  let commit;
  try { commit = revision(path, ref); }
  catch (error) {
    throw new Error('Cannot resolve ' + ref + ' in the selected main checkout', {cause:error});
  }
  if (commit === revision(root, 'HEAD')) {
    throw new Error('main and candidate HEAD are identical, no independent baseline');
  }
  const archive = join(scratch, 'main.tar');
  const tree = join(scratch, 'main');
  mkdirSync(tree);
  run('git', ['archive', '--output=' + archive, commit], path);
  run('tar', ['-xf', archive], tree);
  return {tree, commit};
}

function isolated(home) {
  mkdirSync(home, {mode: 0o700});
  return {HOME: home, USERPROFILE: home, PATH: process.env.PATH, LANG: process.env.LANG || 'en_US.UTF-8',
    SKAZ_PROFILE: 'test', SKAZ_ALLOW_MODEL_DOWNLOAD: '0', SKAZ_UPDATE_CHECK: '0', SKAZ_ALLOW_ENV_KEYS: '0',
    BB_TELEMETRY: 'false', PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1'};
}

function referenceBuild(tree, scratch) {
  const env = {...isolated(join(scratch, 'build-home')), ELECTRON_SKIP_BINARY_DOWNLOAD: '1'};
  run('npm', ['ci', '--ignore-scripts', '--no-fund', '--no-audit'], tree, env);
  run('npm', ['run', 'build', '--', '--mode', 'test'], tree, env);
}

const python = tree => join(tree, 'backend/.venv/bin/python');
function measure(tree, home, rounds) {
  const src = join(tree, 'backend/src');
  const env = {...isolated(home), PYTHONPATH: src};
  const raw = run(python(tree), [join(root, 'paper/perf/backend.py'), '--compatibility',
    '--source-root', src, '--rounds', String(rounds)], tree, env, true);
  return JSON.parse(raw);
}

function stats(values, minimum = 1) {
  if (!Array.isArray(values) || values.length < minimum || values.some(x => !Number.isFinite(x) || x <= 0)) {
    throw new Error('Missing or invalid latency/SQL samples');
  }
  const sorted = [...values].sort((a, b) => a - b);
  const p = q => sorted[Math.ceil(sorted.length * q) - 1];
  return {n: sorted.length, p50: p(.5), p95: p(.95), p99: p(.99)};
}
export function compare(main, branch, rounds) {
  const required = {materials: 1000, pages: 10_000, fragments: 25_000, chats: 200, messages: 300};
  for (const [field, expected] of Object.entries(required)) {
    if (main.counts[field] !== expected || branch.counts[field] !== expected) {
      throw new Error('Incorrect common corpus size for ' + field);
    }
  }
  const measurements = {};
  const failures = [];
  for (const key of shared) {
    for (const sql of [false, true]) {
      const field = key + (sql ? '.sql' : '');
      const before = stats(main.samples[field], sql ? 8 : rounds);
      const after = stats(branch.samples[field], sql ? 8 : rounds);
      if (before.n !== after.n) { throw new Error('Mismatched sample count for ' + field); }
      const ratio = after.p95 / before.p95;
      measurements[field] = {main: before, branch: after, ratio};
      if (!sql && ratio > 1.2) { failures.push(field); }
    }
  }
  return {counts: required, measurements, failures, mainSamples: main.samples, branchSamples: branch.samples};
}

function summarize(report) {
  if (!process.env.GITHUB_STEP_SUMMARY) { return; }
  const lines = ['## Paper performance', '', 'Status **' + report.status + '**', ''];
  if (report.commit) { lines.push('Main commit ' + report.commit, ''); }
  if (report.M02) {
    lines.push('M02 startup JS in bytes', '', '|main|Paper|Explore|Study|Design board|',
      '|---:|---:|---|---|---|', '|' + [report.M02.main.bytes, report.M02.branch.bytes,
        'deferred', 'deferred', report.M02.branch.board].join('|') + '|', '');
  }
  if (report.compatibility) {
    lines.push('Shared endpoints, warm p95 in ms or SQL statements per request', '',
      '|Metric|main|Paper|Change|', '|---|---:|---:|---:|');
    for (const [key, {main, branch, ratio}] of Object.entries(report.compatibility.measurements)) {
      lines.push('|' + [key, main.p95.toFixed(3), branch.p95.toFixed(3),
        ((ratio - 1) * 100).toFixed(1) + '%'].join('|') + '|');
    }
    lines.push('', 'The shared corpus uses text only. Paper-specific measurements have no paired baseline.',
      '', '|Current route|p95 ms|SQL p95|', '|---|---:|---:|');
    for (const [key, route] of Object.entries(report.paper)) {
      lines.push('|' + [key, route.time.p95.toFixed(3), route.sql.p95].join('|') + '|');
    }
  }
  if (report.failures.length) { lines.push('', 'Regressions in ' + report.failures.join(', ')); }
  if (report.status === 'unavailable') { lines.push('', 'Incomplete comparison. See the failed step.'); }
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
}

async function cli() {
  const { values } = parseArgs({options: {
    main: {type: 'string', default: root}, remote: {type: 'boolean'},
    current: {type: 'string', default: '.dev/r053/current.json'},
    output: {type: 'string', default: '.dev/r053/comparison.json'},
    'bundle-only': {type: 'boolean'}, rounds: {type: 'string', default: '24'},
  }});
  const rounds = Number(values.rounds);
  const report = {status: 'unavailable', failures: []};
  const scratch = mkdtempSync(join(tmpdir(), 'skaz-paper-main-'));
  try {
    if (!Number.isInteger(rounds) || rounds < 20 || rounds > 1000) {
      throw new Error('--rounds must be between 20 and 1000');
    }
    const {commit, tree} = extract(resolve(values.main), values.remote, scratch);
    report.commit = commit;
    report.candidate = revision(root, 'HEAD');
    const branch = await inspectBundle(join(root, 'dist/renderer'), true, !values['bundle-only']);
    referenceBuild(tree, scratch);
    const main = await inspectBundle(join(tree, 'dist/renderer'));
    report.M02 = {main, branch, delta: branch.bytes - main.bytes};
    if (branch.bytes > main.bytes) { report.failures.push('M02'); }
    if (!values['bundle-only']) {
      const { samples, invalid = [], violations = [] } = json(values.current);
      if (invalid.length || violations.length) {
        throw new Error('Current performance run is incomplete or already failed a metric');
      }
      report.paper = {};
      for (const key of [...shared, 'P29.counts']) {
        report.paper[key] = {time: stats(samples[key]), sql: stats(samples[key + '.sql'], 8)};
      }
      report.unpaired = ['GET /kb/paper/materials', 'GET /kb/paper/materials/stats',
        'GET /kb/paper/search', 'GET /kb/chats?paged=true'];
      const version = run(python(root), ['-c', 'import sys; print(sys._base_executable)'], root,
        isolated(join(scratch, 'version-home')), true);
      run('uv', ['sync', '--locked', '--no-dev', '--python', version], join(tree, 'backend'),
        isolated(join(scratch, 'uv-home')));
      const previous = measure(tree, join(scratch, 'old-home'), rounds);
      const current = measure(root, join(scratch, 'new-home'), rounds);
      report.compatibility = compare(previous, current, rounds);
      report.failures.push(...report.compatibility.failures);
    }
    report.status = report.failures.length ? 'regression' : (values['bundle-only'] ? 'bundle-only' : 'passed');
  } catch (error) {
    report.reason = error.message.split('\n')[0];
    process.stderr.write((error.stack || String(error)) + '\n');
  } finally {
    rmSync(scratch, {recursive: true, force: true});
    mkdirSync(dirname(values.output), {recursive: true});
    writeFileSync(values.output, JSON.stringify(report, null, 2) + '\n');
    summarize(report);
    process.stdout.write(JSON.stringify({status: report.status, regressions: report.failures,
      M02: report.M02, output: values.output}) + '\n');
  }
  if (report.status === 'unavailable') { process.exitCode = 2; }
  else if (report.failures.length) { process.exitCode = 1; }
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  await cli();
}
