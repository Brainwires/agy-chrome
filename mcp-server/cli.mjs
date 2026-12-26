#!/usr/bin/env node
// Direct CLI client for Antigravity for Chrome bridge.
// Usage: node mcp-server/cli.mjs <tool> ['{"arg":"val"}']
// Example: node mcp-server/cli.mjs tabs_list

import net from "node:net";
import os from "node:os";
import path from "node:path";

const CACHE_DIR = process.env.AGY_CHROME_CACHE_DIR || path.join(os.homedir(), ".cache", "agy-chrome");
const SOCK_PATH = process.env.AGY_CHROME_SOCK || path.join(CACHE_DIR, "bridge.sock");

const [tool, rawParams] = process.argv.slice(2);
if (!tool) {
  console.error("Usage: agy-chrome-cli <tool> ['<json-params>']");
  process.exit(2);
}

let params = {};
if (rawParams) {
  try {
    params = JSON.parse(rawParams);
  } catch (err) {
    console.error(`Invalid JSON params: ${err.message}`);
    process.exit(2);
  }
}

const sock = net.createConnection(SOCK_PATH);
let buf = "";

sock.on("connect", () => {
  sock.write(JSON.stringify({ reqId: "cli-1", tool, params }) + "\n");
});

sock.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  const nl = buf.indexOf("\n");
  if (nl !== -1) {
    const msg = JSON.parse(buf.slice(0, nl));
    sock.end();
    if (msg.ok) {
      console.log(JSON.stringify(msg.result, null, 2));
      process.exit(0);
    } else {
      console.error(msg.error || "Unknown error");
      process.exit(1);
    }
  }
});

sock.on("error", (err) => {
  console.error(`Failed to connect to ${SOCK_PATH}: ${err.message}`);
  console.error("Make sure Chrome is running with the 'Antigravity for Chrome (agy)' extension enabled.");
  process.exit(1);
});
