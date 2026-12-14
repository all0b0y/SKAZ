import { resolve } from 'node:path';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';

// electron-vite bundles three targets. Main and preload are Node/Electron;
// the renderer is the React app rooted in frontend/.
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
    root: resolve(__dirname, 'frontend'),
    resolve: {
      alias: { '@': resolve(__dirname, 'frontend/src') },
    },
    plugins: [react()],
    // Preserve the paper stylesheet cascade and scale type without zooming canvas or pointer coordinates.
    css: {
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
      emptyOutDir: true,
      // electron-vite leaves the renderer unminified by default; the shipped
      // bundle was 1.66 MB of readable source parsed on every window load.
      minify: true,
      // Fonts are always files: the CSP allows `font-src 'self'`, not data: URLs (KaTeX's smallest
      // font is under Vite's 4 KB inline limit).
      assetsInlineLimit: (file: string) => (/\.(woff2?|ttf|otf)$/.test(file) ? false : undefined),
      rollupOptions: {
        input: resolve(__dirname, 'frontend/index.html'),
      },
    },
    server: {
      host: process.platform === 'win32' ? '127.0.0.1' : 'localhost',
      port: 5273,
      strictPort: true,
    },
  },
});
