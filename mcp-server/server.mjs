#!/usr/bin/env node
// Antigravity for Chrome — Zero-dependency MCP Stdio Server
// Connects to the running Chrome extension via the local Native Messaging Unix socket hub.
// Never spawns a new Chrome window and never requires --remote-debugging-port.

import net from "node:net";
import os from "node:os";
import path from "node:path";

const CACHE_DIR = process.env.AGY_CHROME_CACHE_DIR || path.join(os.homedir(), ".cache", "agy-chrome");
const SOCK_PATH = process.env.AGY_CHROME_SOCK || path.join(CACHE_DIR, "bridge.sock");

// ============================================================================
// Persistent Auto-Reconnecting Unix Socket Client to Native Host
// ============================================================================

let bridgeSock = null;
let bridgeConnectPromise = null;
let bridgeLineBuf = "";
let nextReqId = 1;
const pendingReqs = new Map();

function failAllPending(errMsg) {
  for (const [id, entry] of pendingReqs.entries()) {
    clearTimeout(entry.timer);
    entry.reject(new Error(errMsg));
    pendingReqs.delete(id);
  }
}

function ensureBridgeConnected() {
  if (bridgeSock && !bridgeSock.destroyed) return Promise.resolve(bridgeSock);
  if (bridgeConnectPromise) return bridgeConnectPromise;

  bridgeConnectPromise = new Promise((resolve, reject) => {
    const sock = net.createConnection(SOCK_PATH);
    let settled = false;

    const connectTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        sock.destroy();
        bridgeConnectPromise = null;
        reject(new Error(notConnectedHelp()));
      }
    }, 3000);

    sock.on("connect", () => {
      clearTimeout(connectTimer);
      settled = true;
      bridgeSock = sock;
      bridgeConnectPromise = null;
      bridgeLineBuf = "";
      resolve(sock);
    });

    sock.on("data", (chunk) => {
      bridgeLineBuf += chunk.toString("utf8");
      let nl;
      while ((nl = bridgeLineBuf.indexOf("\n")) !== -1) {
        const line = bridgeLineBuf.slice(0, nl).trim();
        bridgeLineBuf = bridgeLineBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          const entry = pendingReqs.get(String(msg.reqId));
          if (!entry) continue;
          pendingReqs.delete(String(msg.reqId));
          clearTimeout(entry.timer);
          if (msg.ok) entry.resolve(msg.result);
          else entry.reject(new Error(msg.error || "Unknown extension error"));
        } catch {
          // ignore malformed line
        }
      }
    });

    sock.on("error", () => {
      clearTimeout(connectTimer);
      if (!settled) {
        settled = true;
        bridgeConnectPromise = null;
        reject(new Error(notConnectedHelp()));
      }
    });

    sock.on("close", () => {
      if (bridgeSock === sock) bridgeSock = null;
      bridgeConnectPromise = null;
      failAllPending("Connection to Antigravity for Chrome extension closed");
    });
  });

  return bridgeConnectPromise;
}

function notConnectedHelp() {
  return [
    `Cannot connect to Antigravity for Chrome bridge at ${SOCK_PATH}.`,
    "Make sure:",
    "1. Google Chrome is running.",
    "2. The 'Antigravity for Chrome (agy)' extension is loaded & enabled in chrome://extensions.",
    "3. Native Messaging host is installed (run ./install.sh from the agy-chrome directory).",
  ].join("\n");
}

async function callExtension(tool, params = {}, timeoutMs = 35000) {
  const sock = await ensureBridgeConnected();
  const reqId = String(nextReqId++);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingReqs.delete(reqId);
      reject(new Error(`Timed out after ${timeoutMs}ms calling "${tool}"`));
    }, timeoutMs);
    pendingReqs.set(reqId, { resolve, reject, timer });
    try {
      sock.write(JSON.stringify({ reqId, tool, params, timeoutMs }) + "\n");
    } catch (err) {
      clearTimeout(timer);
      pendingReqs.delete(reqId);
      reject(err);
    }
  });
}

// ============================================================================
// MCP Tool Definitions (Claude-in-Chrome parity)
// ============================================================================

const TOOLS = [
  {
    name: "tabs_list",
    description: "List all open tabs across all windows in your live Chrome browser (tabId, windowId, title, url, active).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "tabs_create",
    description: "Open a new tab in your live Chrome browser.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL to open (default: about:blank)." },
        active: { type: "boolean", description: "Focus the new tab (default: true)." },
        windowId: { type: "number", description: "Optional Chrome windowId to open the tab in." },
        waitForLoad: { type: "boolean", description: "Wait for navigation to finish (default: false)." },
        timeoutMs: { type: "number", description: "Max wait time in ms when waitForLoad is true." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "tabs_activate",
    description: "Switch focus to a specific Chrome tab and its window.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Tab ID from tabs_list." },
      },
      required: ["tabId"],
      additionalProperties: false,
    },
  },
  {
    name: "tabs_close",
    description: "Close a Chrome tab by tabId.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Tab ID from tabs_list." },
      },
      required: ["tabId"],
      additionalProperties: false,
    },
  },
  {
    name: "navigate",
    description: "Navigate a Chrome tab to a URL, or go back, forward, or reload.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        action: { type: "string", enum: ["url", "back", "forward", "reload"], description: "Navigation action (default: url)." },
        url: { type: "string", description: "Target URL (required when action is 'url')." },
        ignoreCache: { type: "boolean", description: "Bypass cache on reload." },
        waitForLoad: { type: "boolean", description: "Wait until tab finishes loading (default: true)." },
        timeoutMs: { type: "number", description: "Load timeout in ms (default: 15000)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_page",
    description: "Read a structured interactive accessibility/DOM tree of a Chrome tab with stable element refs (ref_1, ref_2, ...) for clicking and form filling. Works across Shadow DOM.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        filter: { type: "string", enum: ["interactive", "all"], description: "'interactive' (default) returns buttons, links, inputs, landmarks; 'all' includes all visible elements." },
        selector: { type: "string", description: "Optional CSS selector to scope the tree to a subtree." },
        maxDepth: { type: "number", description: "Max DOM depth (default: 12)." },
        maxChars: { type: "number", description: "Max characters in output tree (default: 40000)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "find",
    description: "Find elements on a Chrome tab by natural text query (matches text, aria-label, placeholder, name, testid, role) or CSS selector, returning ref IDs and bounding boxes.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        query: { type: "string", description: "Case-insensitive search text." },
        selector: { type: "string", description: "Optional CSS selector filter." },
        limit: { type: "number", description: "Max matches to return (default: 25)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "get_page_text",
    description: "Extract readable plain text from a Chrome tab (or a CSS selector subtree).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        selector: { type: "string", description: "Optional CSS selector to extract text from." },
        maxChars: { type: "number", description: "Max characters to return (default: 30000)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "click",
    description: "Click an element on a Chrome tab by ref (from read_page/find), CSS selector, or viewport (x, y) coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        ref: { type: "string", description: "Element ref from read_page or find (e.g. 'ref_12')." },
        selector: { type: "string", description: "CSS selector (alternative to ref)." },
        x: { type: "number", description: "Viewport X coordinate." },
        y: { type: "number", description: "Viewport Y coordinate." },
        button: { type: "string", enum: ["left", "right", "middle"], description: "Mouse button (default: left)." },
        doubleClick: { type: "boolean", description: "Dispatch double click." },
        modifiers: {
          type: "object",
          properties: {
            ctrl: { type: "boolean" },
            shift: { type: "boolean" },
            alt: { type: "boolean" },
            meta: { type: "boolean" },
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hover",
    description: "Hover over an element on a Chrome tab by ref, CSS selector, or (x, y) coordinates.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        ref: { type: "string" },
        selector: { type: "string" },
        x: { type: "number" },
        y: { type: "number" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "form_input",
    description: "Set the value of an input, textarea, select, checkbox, radio, ARIA switch, or custom ARIA combobox (Base UI / Radix / MUI) by ref or CSS selector. React/Vue state-compatible.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        ref: { type: "string", description: "Element ref from read_page or find." },
        selector: { type: "string", description: "CSS selector (alternative to ref)." },
        value: {
          oneOf: [{ type: "string" }, { type: "boolean" }, { type: "number" }],
          description: "Value to set (boolean for checkbox/switch; option text or value for select/combobox).",
        },
        clear: { type: "boolean", description: "Replace existing text value (default: true)." },
      },
      required: ["value"],
      additionalProperties: false,
    },
  },
  {
    name: "type_text",
    description: "Type text character-by-character and/or press a keyboard key (Enter, Tab, Escape, Backspace, ArrowDown, etc.) into a target element or the active element.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        ref: { type: "string" },
        selector: { type: "string" },
        text: { type: "string", description: "Text to type." },
        key: { type: "string", description: "Special key to press (e.g. Enter, Tab, Escape, ArrowDown)." },
        modifiers: {
          type: "object",
          properties: {
            ctrl: { type: "boolean" },
            shift: { type: "boolean" },
            alt: { type: "boolean" },
            meta: { type: "boolean" },
          },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "scroll",
    description: "Scroll a Chrome tab or element up/down/left/right, or scroll an element ref into view.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        ref: { type: "string" },
        selector: { type: "string" },
        direction: { type: "string", enum: ["up", "down", "left", "right", "into_view"], description: "Scroll direction (default: down)." },
        amount: { type: "number", description: "Pixels to scroll (default: 600)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wait_for",
    description: "Wait until specific text, a CSS selector, or a URL substring appears on a Chrome tab.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        text: { type: "string", description: "Visible text substring to wait for." },
        selector: { type: "string", description: "CSS selector to wait for." },
        urlContains: { type: "string", description: "URL substring to wait for." },
        timeoutMs: { type: "number", description: "Timeout in ms (default: 10000)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "screenshot",
    description: "Capture a screenshot of a Chrome tab and return it as an image.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        format: { type: "string", enum: ["png", "jpeg"], description: "Image format (default: png)." },
        quality: { type: "number", description: "JPEG quality 1-100 (default: 85)." },
        restoreTab: { type: "boolean", description: "Switch back to previously active tab after capture." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "javascript_exec",
    description: "Execute JavaScript (supports async/await and return statement) inside a Chrome tab and return JSON result.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        code: { type: "string", description: "JavaScript function body to execute (e.g. 'return document.title;')." },
        world: { type: "string", enum: ["MAIN", "ISOLATED"], description: "Execution world (default: MAIN)." },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "console_messages",
    description: "Read recent console.log/warn/error and uncaught exception entries captured from a Chrome tab (no debugger infobar).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        level: { type: "string", enum: ["log", "info", "warn", "error", "debug"] },
        limit: { type: "number", description: "Max entries to return (default: 50)." },
        clear: { type: "boolean", description: "Clear buffer after reading." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "network_requests",
    description: "Read recent fetch/XHR network requests captured from a Chrome tab (no debugger infobar).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        urlFilter: { type: "string", description: "Case-insensitive URL substring filter." },
        limit: { type: "number", description: "Max entries to return (default: 50)." },
        clear: { type: "boolean", description: "Clear buffer after reading." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "cookies_get",
    description: "List cookies for a tab's URL (values redacted by default unless includeValues is true).",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID (defaults to active tab)." },
        url: { type: "string", description: "Optional URL override." },
        includeValues: { type: "boolean", description: "Include raw cookie values (default: false)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "extension_status",
    description: "Check Antigravity for Chrome bridge connectivity, pause state, extension version, and recent activity.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

// ============================================================================
// MCP JSON-RPC 2.0 Stdio Transport
// ============================================================================

function sendRpc(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function sendResult(id, result) {
  sendRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendRpc({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  // Notifications (no id)
  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const clientVersion = params?.protocolVersion || "2024-11-05";
        sendResult(id, {
          protocolVersion: clientVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "agy-chrome",
            version: "1.0.0",
          },
        });
        return;
      }

      case "ping": {
        sendResult(id, {});
        return;
      }

      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        return;
      }

      case "resources/list": {
        sendResult(id, { resources: [] });
        return;
      }

      case "prompts/list": {
        sendResult(id, { prompts: [] });
        return;
      }

      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        if (!TOOLS.some((t) => t.name === toolName)) {
          sendError(id, -32602, `Unknown tool: ${toolName}`);
          return;
        }
        try {
          const result = await callExtension(toolName, toolArgs);
          if (toolName === "screenshot" && result?.data && result?.mimeType) {
            sendResult(id, {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ tabId: result.tabId, title: result.title, url: result.url }),
                },
                {
                  type: "image",
                  data: result.data,
                  mimeType: result.mimeType,
                },
              ],
            });
            return;
          }
          const isError = Boolean(result && typeof result === "object" && result.error);
          sendResult(id, {
            content: [
              {
                type: "text",
                text: typeof result === "string" ? result : JSON.stringify(result, null, 2),
              },
            ],
            isError,
          });
        } catch (err) {
          sendResult(id, {
            content: [{ type: "text", text: err?.message || String(err) }],
            isError: true,
          });
        }
        return;
      }

      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    sendError(id, -32603, err?.message || String(err));
  }
}

let inBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  inBuf += chunk;
  let nl;
  while ((nl = inBuf.indexOf("\n")) !== -1) {
    const line = inBuf.slice(0, nl).trim();
    inBuf = inBuf.slice(nl + 1);
    if (!line) continue;
    try {
      handleRpc(JSON.parse(line));
    } catch (err) {
      sendError(null, -32700, `Parse error: ${err?.message || err}`);
    }
  }
});

process.stdin.on("end", () => {
  if (bridgeSock) bridgeSock.destroy();
  process.exit(0);
});
