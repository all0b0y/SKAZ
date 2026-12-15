// One offline HTML file: the app's own styles at b266c175 (src/app), then r054.css, then the stories.
// node tools/build.mjs <path to a checkout with node_modules>
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), repo = resolve(process.argv[2] || resolve(root, '../..'));
const { build } = createRequire(`${repo}/package.json`)('esbuild');
const read = (p, e = 'utf8') => readFileSync(resolve(root, p), e);
const names = [...read('src/app/index.css').matchAll(/"\.\/(.+?)\.css"/g)].map((m) => m[1]).filter((n) => n !== 'fonts');
const fonts = read('src/app/fonts.css').replace(/url\(["']?[^)"']*?([\w-]+\.woff2)["']?\)/g, (_, f) => `url(data:font/woff2;base64,${read(`src/app/fonts/${f}`, null).toString('base64')})`);
const css = [fonts, ...names.map((n) => read(`src/app/${n}.css`)), read('src/r054.css'), read('src/sb.css')].join('\n');
// port/zoo.js keeps the import line it will have inside the app; here it gets a stand-in
const standIn = { name: 'stand-in', setup: (b) => b.onResolve({ filter: /shared\/visibility$/ }, () => ({ path: resolve(root, 'src/js/visibility.js') })) };
const graphWorker = (await build({ entryPoints: [resolve(root, 'port/graph/layout.worker.ts')], absWorkingDir: root, bundle: true, format: 'iife', write: false, minify: true })).outputFiles[0].text;
// in the app the worker is a file next to the bundle; a page opened from disk can only start one from text
const workerText = { name: 'worker-text', setup: (b) => { b.onResolve({ filter: /^graph-worker$/ }, (a) => ({ path: a.path, namespace: 'text' })); b.onLoad({ filter: /.*/, namespace: 'text' }, () => ({ contents: graphWorker, loader: 'text' })); } };
const bundle = await build({ entryPoints: [resolve(root, 'src/js/main.js')], absWorkingDir: root, bundle: true, format: 'iife', write: false, charset: 'utf8', loader: { '.json': 'json' }, plugins: [standIn, workerText], define: { 'import.meta.url': '""' } });
const js = bundle.outputFiles[0].text;
const graphIcon = '<svg width="0" height="0" style="position:absolute" aria-hidden="true"><symbol id="i-graph" viewBox="0 0 24 24"><circle cx="5.5" cy="17" r="2.6"/><circle cx="11.5" cy="5.6" r="2.6"/><circle cx="18.6" cy="15" r="2.6"/><path d="M6.8 14.7 10.3 8M13.1 7.7l3.9 5.2M8.1 16.7l7.9-1.3"/></symbol></svg>';
const html = read('src/index.html').replace('/*@css*/', () => css).replace('<!--@sprites-->', () => read('src/icons.svg') + read('src/brand.svg') + graphIcon).replace('/*@js*/', () => js.replace(/<\/script/gi, '<\\/script'));
writeFileSync(resolve(root, 'skaz-054-storybook.html'), html);
console.log(`skaz-054-storybook.html: ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB`);
