import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './smoke',
  testMatch: '**/*.spec.ts',
  workers: 1,
  timeout: 90_000,
  expect: {timeout: 10_000},
  outputDir: '../.dev/r053/smoke',
  reporter: [['list'], ['json',{outputFile:'../.dev/r053/smoke-results.json'}]],
  forbidOnly: true,
  retries: 0,
});
