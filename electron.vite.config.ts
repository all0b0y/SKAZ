import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

// Keep the previous renderer available as an explicit fallback without mixing its
// entry point, styles, providers or test harness with the standalone Paper app.
const legacy = process.env.SKAZ_RENDERER === 'legacy';
const renderer = resolve(__dirname, legacy ? 'frontend' : 'paper');
export default defineConfig({
  main: {
    build: {
      outDir: 'dist/main',
      lib: { entry: resolve(__dirname, 'electron/main.ts') },
      rollupOptions: {
        // Keep ws optional native-addon detection intact in Electron/Node.
        external: ['ws'],
        output: { entryFileNames: 'main.js' },
      },
    },
  },
  preload: {
    build: {
      outDir: 'dist/preload',
      lib: { entry: resolve(__dirname, 'electron/preload.ts') },
      rollupOptions: {
        output: { entryFileNames: 'preload.js' },
      },
    },
  },
  renderer: {
    root: renderer,
    resolve: {
      alias: { '@': resolve(__dirname, 'frontend/src') },
    },
    plugins: [react()],
    // Preserve the paper stylesheet cascade and scale type without zooming canvas or pointer coordinates.
    css: !legacy ? {} : {
      postcss: {
        plugins: [{
          postcssPlugin: 'skaz-paper-type',
          Declaration(decl) {
            if (!/[/\\]kb[/\\]paper[/\\]/.test(decl.source?.input.file ?? '')) { return; }
            if (decl.prop !== 'font-size' && decl.prop !== 'font') { return; }
            if (decl.value.startsWith('clamp(')) {
              decl.value = `calc(${decl.value} * var(--type-scale, 1))`;
              return;
            }
            decl.value = decl.value.replace(/^((?:(?:var\([^)]+\)|\d+|italic|bold) )?)(\d+(?:\.\d+)?)px/,
              '$1calc($2px * var(--type-scale, 1))');
          },
        }],
      },
    },
    build: {
      outDir: resolve(__dirname, 'dist/renderer'),
      manifest: process.env.SKAZ_PAPER_CI_MANIFEST === '1',
      sourcemap: process.env.SKAZ_PAPER_CI_MANIFEST === '1' ? 'hidden' : false,
      emptyOutDir: true,
      // electron-vite leaves the renderer unminified by default; the shipped
      // bundle was 1.66 MB of readable source parsed on every window load.
      minify: true,
      // Fonts are always files: the CSP allows `font-src 'self'`, not data: URLs (KaTeX's smallest
      // font is under Vite's 4 KB inline limit).
      assetsInlineLimit: (file: string) => (/\.(woff2?|ttf|otf)$/.test(file) ? false : undefined),
      rollupOptions: {
        input: resolve(renderer, 'index.html'),
      },
    },
    server: {
      host: process.platform === 'win32' ? '127.0.0.1' : 'localhost',
      port: 5273,
      strictPort: true,
    },
  },
});
