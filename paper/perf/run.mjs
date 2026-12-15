// Load the typed Playwright fixtures in-process without a second copy of the runner.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { transformSync } from 'esbuild';
const load = createRequire(import.meta.url);
load.extensions['.ts'] = (mod,file) => {
  const {code}=transformSync(readFileSync(file,'utf8'),{loader:'ts',format:'cjs',target:'es2022',sourcefile:file});
  mod._compile(code,file);
};
await load('./run.ts').run();
