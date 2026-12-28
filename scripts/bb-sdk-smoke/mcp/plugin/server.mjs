import { createHmac } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
/** @typedef {[string, string, string, string]} Binding */
/** @typedef {{port: number, expiresAt: number, signingKey: string, bindings: Array<Binding>}} FixtureConfig */

const IDENTIFIER = /^[a-zA-Z0-9_-]{1,128}$/;
const SIGNATURE_FORMAT = "skaz-bb-mcp-spike-v1";

/**
 * @param {string} directory
 * @returns {FixtureConfig | null}
 */
function readConfig(directory) {
  try {
    const fd = openSync(join(directory, "fixture.json"), constants.O_RDONLY | constants.O_NOFOLLOW);
    /** @type {unknown} */
    let value;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || stat.size > 4096) {
        return null;
      }
      value = JSON.parse(readFileSync(fd, "utf8"));
    } finally {
      closeSync(fd);
    }
    if (typeof value !== "object" || value === null) {
      return null;
    }
    const { port, expiresAt, signingKey, bindings } = /** @type {Partial<FixtureConfig>} */ (value);
    if (
      typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65_535 ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now() / 1000 || expiresAt > Date.now() / 1000 + 900 ||
      typeof signingKey !== "string" || !/^[0-9a-f]{64}$/.test(signingKey) ||
      !Array.isArray(bindings) || bindings.length === 0 ||
      !bindings.every((binding) => Array.isArray(binding) && binding.length === 4 &&
        binding.every((id) => typeof id === "string" && IDENTIFIER.test(id)))
    ) {
      return null;
    }
    if (new Set(bindings.map(([threadId]) => threadId)).size !== bindings.length) {
      return null;
    }
    return { port, expiresAt, signingKey, bindings };
  } catch {
    return null;
  }
}

/** @param {import('@get-bb/plugin-sdk').BbPluginApi} bb */
export default function plugin(bb) {
  // The published bb-app 0.51.0 does not expose this hook.
  if (typeof bb.agents.experimental_contributeMcpServers !== "function") {
    return;
  }
  const config = readConfig(bb.storage.experimental_directory());
  if (config === null) {
    return;
  }
  const signingKey = Buffer.from(config.signingKey, "hex");
  bb.agents.experimental_contributeMcpServers((context) => {
    if (context.host === null || context.environment === null || Date.now() / 1000 >= config.expiresAt) {
      return null;
    }
    const binding = config.bindings.find(([threadId, projectId, hostId, providerId]) =>
      threadId === context.thread.id && projectId === context.project.id &&
      hostId === context.host?.id && providerId === context.provider.id,
    );
    if (binding === undefined) {
      return null;
    }
    const message = JSON.stringify([SIGNATURE_FORMAT, ...binding, config.expiresAt]);
    const grant = createHmac("sha256", signingKey).update(message).digest("hex");
    // Only the short-lived grant for the temporary synthetic fixture leaves bb-server.
    return [{
      name: "skaz",
      url: `http://127.0.0.1:${config.port}/skaz-bb-spike-transport-only/${binding[0]}`,
      headers: { "x-skaz-spike-grant": grant },
    }];
  });
}
