#!/usr/bin/env node
// Antigravity for Chrome — Native Messaging Host + Unix Domain Socket Hub
// Speaks Chrome Native Messaging (4-byte LE length-prefixed JSON on stdio) on one side,
// and multiplexes N concurrent agy MCP/CLI clients over a 0600 Unix domain socket on the other.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const CACHE_DIR = process.env.AGY_CHROME_CACHE_DIR || path.join(os.homedir(), ".cache", "agy-chrome");
const SOCK_PATH = process.env.AGY_CHROME_SOCK || path.join(CACHE_DIR, "bridge.sock");
const LOG_PATH = path.join(CACHE_DIR, "host.log");
const PID_PATH = path.join(CACHE_DIR, "host.pid");

fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });

function log(msg) {
  try {
    fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] [pid=${process.pid}] ${msg}\n`);
  } catch {
    // ignore log failures
  }
}

// ============================================================================
// Chrome Native Messaging Framing (NEVER write raw logs to stdout!)
// ============================================================================

function sendToChrome(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  if (payload.length > 1024 * 1024 - 16) {
    throw new Error(`Message to Chrome exceeds 1MB Native Messaging limit (${payload.length} bytes)`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([header, payload]));
}

let stdinBuf = Buffer.alloc(0);

process.stdin.on("data", (chunk) => {
  stdinBuf = Buffer.concat([stdinBuf, chunk]);
  while (stdinBuf.length >= 4) {
    const msgLen = stdinBuf.readUInt32LE(0);
    if (msgLen > 64 * 1024 * 1024) {
      log(`ERROR: invalid Native Messaging frame size ${msgLen}`);
      shutdown(1);
      return;
    }
    if (stdinBuf.length < 4 + msgLen) break;
    const raw = stdinBuf.subarray(4, 4 + msgLen).toString("utf8");
    stdinBuf = stdinBuf.subarray(4 + msgLen);
    try {
      handleChromeMessage(JSON.parse(raw));
    } catch (err) {
      log(`ERROR: failed to parse message from Chrome: ${err?.message || err}`);
    }
  }
});

process.stdin.on("end", () => {
  log("Chrome Native Messaging stdin closed — exiting");
  shutdown(0);
});

process.stdin.on("error", (err) => {
  log(`stdin error: ${err?.message || err}`);
  shutdown(1);
});

// ============================================================================
// Client Hub (Unix Domain Socket, NDJSON)
// ============================================================================

let nextClientId = 1;
const clients = new Map(); // clientId -> net.Socket
const inflight = new Map(); // bridgeReqId -> { clientId, clientReqId, timer }
let extensionInfo = null;

function broadcastClientCount() {
  try {
    sendToChrome({ type: "client_count", count: clients.size });
  } catch {
    // ignore if Chrome closing
  }
}

function writeClientLine(sock, obj) {
  if (!sock || sock.destroyed) return;
  try {
    sock.write(JSON.stringify(obj) + "\n");
  } catch {
    // ignore broken pipe
  }
}

function handleChromeMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "hello") {
    extensionInfo = { extensionId: msg.extensionId, version: msg.version };
    log(`Extension connected: id=${msg.extensionId} v=${msg.version}`);
    broadcastClientCount();
    return;
  }
  if (msg.type === "ping") {
    sendToChrome({ type: "pong", ts: Date.now() });
    return;
  }
  if (msg.type === "pong") {
    return;
  }
  if (msg.type === "response" && msg.reqId) {
    const entry = inflight.get(msg.reqId);
    if (!entry) return;
    inflight.delete(msg.reqId);
    clearTimeout(entry.timer);
    const sock = clients.get(entry.clientId);
    writeClientLine(sock, {
      reqId: entry.clientReqId,
      ok: Boolean(msg.ok),
      result: msg.result,
      error: msg.error,
    });
  }
}

function handleClientRequest(clientId, sock, req) {
  if (!req || typeof req !== "object") return;
  const clientReqId = req.reqId ?? String(Date.now());
  const tool = req.tool;
  const params = req.params || {};
  const timeoutMs = Number(req.timeoutMs) || 35000;

  if (tool === "__bridge_ping") {
    writeClientLine(sock, {
      reqId: clientReqId,
      ok: true,
      result: { pid: process.pid, clients: clients.size, extension: extensionInfo },
    });
    return;
  }

  const bridgeReqId = `${clientId}:${clientReqId}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`;
  const timer = setTimeout(() => {
    if (!inflight.has(bridgeReqId)) return;
    inflight.delete(bridgeReqId);
    writeClientLine(sock, {
      reqId: clientReqId,
      ok: false,
      error: `Timed out after ${timeoutMs}ms waiting for Chrome extension response to "${tool}"`,
    });
  }, timeoutMs);

  inflight.set(bridgeReqId, { clientId, clientReqId, timer });
  try {
    sendToChrome({ type: "request", reqId: bridgeReqId, tool, params });
  } catch (err) {
    inflight.delete(bridgeReqId);
    clearTimeout(timer);
    writeClientLine(sock, {
      reqId: clientReqId,
      ok: false,
      error: err?.message || String(err),
    });
  }
}

// Clean up any stale socket before binding
try {
  if (fs.existsSync(SOCK_PATH)) fs.unlinkSync(SOCK_PATH);
} catch (err) {
  log(`WARN: could not unlink stale socket: ${err?.message || err}`);
}

const server = net.createServer((sock) => {
  const clientId = nextClientId++;
  clients.set(clientId, sock);
  log(`Client #${clientId} connected (total=${clients.size})`);
  broadcastClientCount();

  let lineBuf = "";
  sock.on("data", (chunk) => {
    lineBuf += chunk.toString("utf8");
    let nl;
    while ((nl = lineBuf.indexOf("\n")) !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (!line) continue;
      try {
        handleClientRequest(clientId, sock, JSON.parse(line));
      } catch (err) {
        writeClientLine(sock, { reqId: null, ok: false, error: `Invalid JSON: ${err?.message || err}` });
      }
    }
  });

  sock.on("close", () => {
    clients.delete(clientId);
    for (const [key, entry] of inflight.entries()) {
      if (entry.clientId === clientId) {
        clearTimeout(entry.timer);
        inflight.delete(key);
      }
    }
    log(`Client #${clientId} disconnected (total=${clients.size})`);
    broadcastClientCount();
  });

  sock.on("error", () => {
    // handled by close
  });
});

server.on("error", (err) => {
  log(`Socket server error: ${err?.message || err}`);
  shutdown(1);
});

server.listen(SOCK_PATH, () => {
  try {
    fs.chmodSync(SOCK_PATH, 0o600);
    fs.writeFileSync(PID_PATH, String(process.pid) + "\n", { mode: 0o600 });
  } catch {
    // best-effort chmod/pid
  }
  log(`Native host listening on ${SOCK_PATH}`);
});

let exiting = false;
function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  for (const [, entry] of inflight.entries()) {
    clearTimeout(entry.timer);
    const sock = clients.get(entry.clientId);
    writeClientLine(sock, { reqId: entry.clientReqId, ok: false, error: "Chrome Native Messaging host disconnected" });
  }
  inflight.clear();
  for (const sock of clients.values()) {
    try { sock.destroy(); } catch {}
  }
  clients.clear();
  try { server.close(); } catch {}
  // Only unlink socket if we still own PID_PATH
  try {
    const owner = fs.existsSync(PID_PATH) ? fs.readFileSync(PID_PATH, "utf8").trim() : "";
    if (!owner || owner === String(process.pid)) {
      if (fs.existsSync(SOCK_PATH)) fs.unlinkSync(SOCK_PATH);
      if (fs.existsSync(PID_PATH)) fs.unlinkSync(PID_PATH);
    }
  } catch {}
  process.exit(code);
}

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));
