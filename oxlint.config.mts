import cloudflare from '@cloudflare/oxlint-config';
import { defineConfig } from 'oxlint';

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  // The byte-for-byte third-party UMD distribution is supplied with the Paper reference.
  ignorePatterns: [...(cloudflare.ignorePatterns ?? []), 'paper/src/reference/vendor/motion.umd.js', 'skaz-chat-results/**'],
});
