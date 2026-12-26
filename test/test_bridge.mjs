// Automated end-to-end test for Native Messaging Host + Unix Socket Hub + MCP Server + CLI
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-chrome-test-"));
const sockPath = path.join(tmpDir, "bridge.sock");

function encodeNative(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32LE(payload.length, 0);
  return Buffer.concat([len, payload]);
}

function createNativeReader(stream, onMsg) {
  let buf = Buffer.alloc(0);
  stream.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (buf.length < 4 + len) break;
      const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
      buf = buf.subarray(4 + len);
      onMsg(msg);
    }
  });
}

function waitForFile(filePath, timeoutMs = 4000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (fs.existsSync(filePath)) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timed out waiting for ${filePath}`));
      setTimeout(check, 40);
    };
    check();
  });
}

const env = { ...process.env, AGY_CHROME_CACHE_DIR: tmpDir, AGY_CHROME_SOCK: sockPath };

// 1. Spawn Native Messaging Host (simulating Chrome)
const host = spawn(process.execPath, [path.join(ROOT, "native-host/host.mjs")], {
  env,
  stdio: ["pipe", "pipe", "pipe"],
});

const clientCountEvents = [];
createNativeReader(host.stdout, (msg) => {
  if (msg.type === "client_count") {
    clientCountEvents.push(msg.count);
  } else if (msg.type === "request") {
    if (msg.tool === "tabs_list") {
      host.stdin.write(
        encodeNative({
          type: "response",
          reqId: msg.reqId,
          ok: true,
          result: {
            tabs: [{ tabId: 42, windowId: 1, title: "Cloudflare", url: "https://dash.cloudflare.com", active: true }],
          },
        }),
      );
    } else if (msg.tool === "screenshot") {
      host.stdin.write(
        encodeNative({
          type: "response",
          reqId: msg.reqId,
          ok: true,
          result: { tabId: 42, title: "Cloudflare", url: "https://dash.cloudflare.com", mimeType: "image/png", data: "iVBORw0KGgo=" },
        }),
      );
    } else if (msg.tool === "click") {
      host.stdin.write(
        encodeNative({
          type: "response",
          reqId: msg.reqId,
          ok: false,
          error: "Element ref_99 not found",
        }),
      );
    }
  }
});

// Send hello from simulated extension
host.stdin.write(encodeNative({ type: "hello", extensionId: "dkndofglieailkekmlfibkgdkjnebebo", version: "1.0.0" }));
await waitForFile(sockPath);

// Verify socket permissions are 0600
const mode = fs.statSync(sockPath).mode & 0o777;
assert.equal(mode, 0o600, `Expected 0600 socket permissions, got 0${mode.toString(8)}`);

// 2. Spawn MCP Server
const mcp = spawn(process.execPath, [path.join(ROOT, "mcp-server/server.mjs")], {
  env,
  stdio: ["pipe", "pipe", "pipe"],
});

let mcpBuf = "";
const rpcResolvers = new Map();
mcp.stdout.on("data", (chunk) => {
  mcpBuf += chunk.toString("utf8");
  let nl;
  while ((nl = mcpBuf.indexOf("\n")) !== -1) {
    const line = mcpBuf.slice(0, nl).trim();
    mcpBuf = mcpBuf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const fn = rpcResolvers.get(msg.id);
    if (fn) {
      rpcResolvers.delete(msg.id);
      fn(msg);
    }
  }
});

function rpc(id, method, params = {}) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`RPC ${method} timed out`)), 4000);
    rpcResolvers.set(id, (msg) => {
      clearTimeout(t);
      resolve(msg);
    });
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

// 3. Test MCP initialize
const initRes = await rpc(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
assert.equal(initRes.result.protocolVersion, "2025-03-26");
assert.equal(initRes.result.serverInfo.name, "agy-chrome");

// 4. Test tools/list
const listRes = await rpc(2, "tools/list");
assert.equal(listRes.result.tools.length, 20, "Expected 20 MCP tools");

// 5. Test tools/call -> tabs_list
const tabsRes = await rpc(3, "tools/call", { name: "tabs_list", arguments: {} });
assert.equal(tabsRes.result.isError, false);
const tabsData = JSON.parse(tabsRes.result.content[0].text);
assert.equal(tabsData.tabs[0].tabId, 42);

// 6. Test tools/call -> screenshot returns MCP image content block
const shotRes = await rpc(4, "tools/call", { name: "screenshot", arguments: { tabId: 42 } });
assert.equal(shotRes.result.content[1].type, "image");
assert.equal(shotRes.result.content[1].mimeType, "image/png");
assert.equal(shotRes.result.content[1].data, "iVBORw0KGgo=");

// 7. Test error propagation
const errRes = await rpc(5, "tools/call", { name: "click", arguments: { ref: "ref_99" } });
assert.equal(errRes.result.isError, true);
assert.match(errRes.result.content[0].text, /ref_99/);

// 8. Test CLI client concurrently while MCP server stays connected
const cliOut = await new Promise((resolve, reject) => {
  const cli = spawn(process.execPath, [path.join(ROOT, "mcp-server/cli.mjs"), "tabs_list"], { env });
  let out = "";
  let err = "";
  cli.stdout.on("data", (c) => (out += c));
  cli.stderr.on("data", (c) => (err += c));
  cli.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(err || `exit ${code}`))));
});
assert.equal(JSON.parse(cliOut).tabs[0].title, "Cloudflare");

// 9. Test content-monitor.js keeps stack frames off chrome-extension:// and handles hostile values
{
  const monitorSrc = fs.readFileSync(path.join(ROOT, "extension/content-monitor.js"), "utf8");
  const capturedStacks = [];
  const origWarn = () => {
    capturedStacks.push(new Error().stack || "");
  };
  const rejectedFetch = Promise.reject(new Error("net::ERR_BLOCKED_BY_CLIENT"));
  rejectedFetch.catch(() => {});
  const sandbox = {
    console: { log() {}, info() {}, warn: origWarn, error: origWarn, debug() {} },
    addEventListener() {},
    fetch: () => rejectedFetch,
    XMLHttpRequest: function XHR() {},
    Date,
    Error,
    JSON,
    String,
    Object,
  };
  sandbox.XMLHttpRequest.prototype = { open() {}, send() {}, addEventListener() {} };
  sandbox.window = sandbox;
  vm.runInNewContext(monitorSrc, sandbox, {
    filename: "chrome-extension://dkndofglieailkekmlfibkgdkjnebebo/content-monitor.js",
  });
  sandbox.console.warn("warn-test", Symbol("sym"), Object.create(null));
  const returnedPromise = sandbox.fetch("https://example.com");
  assert.equal(returnedPromise, rejectedFetch, "fetch wrapper must return original Promise");
  assert.equal(capturedStacks.length, 1);
  assert.equal(
    capturedStacks[0].includes("chrome-extension://"),
    false,
    "content-monitor.js stack frame must not attribute page console.warn to chrome-extension://",
  );
  const logs = sandbox.__agyMonitor.getConsole();
  assert.equal(logs.length, 1);
  assert.match(logs[0].text, /warn-test/);
}

// Clean shutdown
mcp.stdin.end();
host.stdin.end();
await new Promise((r) => setTimeout(r, 200));
fs.rmSync(tmpDir, { recursive: true, force: true });

console.log("ALL TESTS PASSED (Native Messaging framing, 0600 socket hub, 20 MCP tools, image blocks, concurrent CLI, error handling, content-monitor isolation)");
