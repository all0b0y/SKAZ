// Test peer for bb's own stdio-to-HTTP MCP transport on the pinned nightly.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

export async function readFromStdioProxy(server, expectedExecutable, packageRoot, readFragment) {
  assert.equal(server?.type ?? "stdio", "stdio", "Unexpected stdio transport");
  assert.equal(await realpath(server.command), expectedExecutable, "Unexpected proxy host");
  const args = server.args;
  assert.equal(args.at(-1), "--mcp-http-proxy", "Unexpected proxy mode");
  const supportedFlags = new Set(["--enable-source-maps", "--use-system-ca", "--use-env-proxy"]);
  assert.ok(args.slice(0, -2).every(flag => supportedFlags.has(flag)), "Unexpected proxy runtime flags");
  const entry = await realpath(args.at(-2));
  const packaged = join(packageRoot, "server/dist/builtin-plugins/provider-acp/dist/host.js");
  assert.ok((await readFile(entry)).equals(await readFile(packaged)), "Proxy entry differs from the packaged bridge");
  const env = {};
  for (const { name, value } of server.env) {
    assert.ok(["BB_ACP_MCP_HTTP", "ELECTRON_RUN_AS_NODE"].includes(name) && !(name in env), "Unexpected proxy environment");
    env[name] = value;
  }
  assert.equal(env.ELECTRON_RUN_AS_NODE, "1", "Unexpected Electron proxy mode");
  const config = JSON.parse(env.BB_ACP_MCP_HTTP);
  assert.match(config.url, /^http:\/\/127\.0\.0\.1:\d+\/skaz-bb-spike-transport-only\/[\w-]+$/, "Unexpected proxy destination");
  assert.deepEqual(Object.keys(config.headers), ["x-skaz-spike-grant"], "Unexpected proxy header names");
  assert.ok(/^[a-f0-9]{64}$/.test(config.headers["x-skaz-spike-grant"]), "Missing proxy grant");
  const proxy = spawn(expectedExecutable, args, { env, stdio: ["pipe", "pipe", "ignore"] });
  const exited = once(proxy, "close");
  const timeout = setTimeout(() => proxy.kill("SIGKILL"), 6000);
  const lines = createInterface({ input: proxy.stdout });
  const messages = lines[Symbol.asyncIterator]();
  let nextId = 0;
  async function request(method, params) {
    const id = ++nextId;
    proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (;;) {
      const { value, done } = await messages.next();
      assert.ok(!done, "The packaged stdio proxy closed before replying");
      const reply = JSON.parse(value);
      if (reply.id === id) {
        assert.ok(reply.result, "MCP request over the packaged stdio proxy failed");
        return reply.result;
      }
    }
  }
  try {
    return await readFragment(request);
  } finally {
    proxy.stdin.end();
    try {
      const [code] = await exited;
      assert.equal(code, 0, "The packaged stdio proxy failed to exit cleanly");
    } finally {
      clearTimeout(timeout);
      lines.close();
    }
  }
}
