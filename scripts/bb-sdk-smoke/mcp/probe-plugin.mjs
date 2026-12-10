import { readFileSync } from "node:fs";
import plugin from "./plugin/server.mjs";

const { directory, context, legacy } = JSON.parse(readFileSync(0, "utf8"));
let callback;
plugin({
  agents: legacy ? {} : {
    experimental_contributeMcpServers(provider) {
      callback = provider;
    },
  },
  storage: { experimental_directory: () => directory },
});
// This helper is only invoked by the fixture test, which captures its stdout in a private pipe.
process.stdout.write(JSON.stringify(callback?.(context) ?? null));
