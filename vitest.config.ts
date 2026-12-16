import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

// webCitation also exercises the chat client used by Electron.
const activeFrontendTests = [
  'frontend/src/{api,spec}/**/*.{test,spec}.{ts,tsx}',
  'frontend/src/kb/api/bbChatClient.{test,spec}.{ts,tsx}',
  'frontend/src/kb/chat/webCitation.test.tsx',
];

export default defineConfig({
  resolve: {
    alias: { '@': resolve(__dirname, 'frontend/src') },
  },
  test: {
    // Concurrent jsdom workers compete with the running desktop app for memory.
    maxWorkers: 2,
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./frontend/src/test/setup.ts'],
    projects: [
      {
        extends: true,
        test: {
          name: 'product',
          include: [
            'paper/src/**/*.{test,spec}.{ts,tsx}',
            'electron/**/*.{test,spec}.{ts,tsx}',
            ...activeFrontendTests,
          ],
        },
      },
      {
        extends: true,
        test: {
          name: 'legacy',
          testTimeout: 15_000,
          include: ['frontend/src/**/*.{test,spec}.{ts,tsx}'],
          exclude: activeFrontendTests,
        },
      },
    ],
    exclude: ['node_modules', 'dist', 'scripts/smoke.spec.ts'],
    coverage: {
      provider: 'v8',
      include: ['frontend/src/**/*.{ts,tsx}'],
      exclude: ['frontend/src/**/*.{test,spec}.{ts,tsx}', 'frontend/src/test/**'],
    },
  },
});
