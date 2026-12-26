// Antigravity for Chrome (agy) — MV3 Service Worker
// Bridges live Chrome tabs to the local agy Native Messaging host with zero
// remote-debugging ports, zero blank windows, and zero per-call permission popups.

const NATIVE_HOST_NAME = "com.brainwires.agy_chrome";
const KEEPALIVE_ALARM = "agy-chrome-keepalive";
const EXTENSION_VERSION = chrome.runtime.getManifest().version;

let port = null;
let connected = false;
let lastError = null;
let clientCount = 0;
let reconnectTimer = null;
let reconnectDelayMs = 1000;
let paused = false;
let blockedDomains = [];
const recentActions = [];

// Persist / restore user settings (pause toggle + domain blocklist)
async function loadSettings() {
  try {
    const data = await chrome.storage.local.get(["paused", "blockedDomains"]);
    paused = Boolean(data.paused);
    blockedDomains = Array.isArray(data.blockedDomains) ? data.blockedDomains : [];
  } catch {
    // ignore transient storage errors during browser startup
  }
  updateBadge();
}

function recordAction(tool, detail, ok = true) {
  recentActions.unshift({
    ts: Date.now(),
    tool,
    detail: String(detail || "").slice(0, 140),
    ok,
  });
  if (recentActions.length > 25) recentActions.length = 25;
}

function swallow(p) {
  if (p && typeof p.catch === "function") p.catch(() => {});
}

function updateBadge(busy = false) {
  swallow(chrome.action.setBadgeTextColor?.({ color: "#ffffff" }));
  if (paused) {
    swallow(chrome.action.setBadgeText({ text: "II" }));
    swallow(chrome.action.setBadgeBackgroundColor({ color: "#f59e0b" }));
    swallow(chrome.action.setTitle({ title: "Antigravity for Chrome (agy) - Paused" }));
    return;
  }
  if (!connected) {
    swallow(chrome.action.setBadgeText({ text: "!" }));
    swallow(chrome.action.setBadgeBackgroundColor({ color: "#ef4444" }));
    swallow(chrome.action.setTitle({ title: "Antigravity for Chrome (agy) - Disconnected" }));
    return;
  }
  if (busy) {
    swallow(chrome.action.setBadgeText({ text: "·" }));
    swallow(chrome.action.setBadgeBackgroundColor({ color: "#0284c7" }));
    swallow(chrome.action.setTitle({ title: "Antigravity for Chrome (agy) - Running" }));
    return;
  }
  if (clientCount > 0) {
    swallow(chrome.action.setBadgeText({ text: String(clientCount) }));
    swallow(chrome.action.setBadgeBackgroundColor({ color: "#059669" }));
    swallow(
      chrome.action.setTitle({
        title: `Antigravity for Chrome (agy) - Connected (${clientCount} active)`,
      }),
    );
  } else {
    // Keep the toolbar icon clean and unobstructed when connected and idle.
    swallow(chrome.action.setBadgeText({ text: "" }));
    swallow(chrome.action.setTitle({ title: "Antigravity for Chrome (agy) - Connected" }));
  }
}

function isDomainBlocked(url) {
  if (!url || blockedDomains.length === 0) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return blockedDomains.some((d) => {
      const clean = d.trim().toLowerCase();
      return clean && (host === clean || host.endsWith("." + clean));
    });
  } catch {
    return false;
  }
}

async function resolveTab(tabId) {
  if (typeof tabId === "number") {
    const tab = await chrome.tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} not found`);
    return tab;
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (active) return active;
  const all = await chrome.tabs.query({});
  if (all.length > 0) return all[0];
  throw new Error("No open Chrome tabs found");
}

function assertTabAllowed(tab) {
  if (paused) {
    throw new Error("Antigravity for Chrome is paused in the extension popup.");
  }
  if (tab?.url && isDomainBlocked(tab.url)) {
    throw new Error(`Access blocked by user domain blocklist for ${new URL(tab.url).hostname}`);
  }
}

function formatTab(t) {
  return {
    tabId: t.id,
    windowId: t.windowId,
    index: t.index,
    title: t.title || "",
    url: t.url || "",
    active: Boolean(t.active),
    pinned: Boolean(t.pinned),
    incognito: Boolean(t.incognito),
    status: t.status || "",
    groupId: typeof t.groupId === "number" ? t.groupId : -1,
  };
}

async function waitForTabComplete(tabId, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const t = await chrome.tabs.get(tabId);
      if (t.status === "complete") return formatTab(t);
    } catch {
      throw new Error(`Tab ${tabId} closed while waiting for navigation`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  const t = await chrome.tabs.get(tabId);
  return { ...formatTab(t), timedOut: true };
}

async function execInTab(tabId, func, args = [], world = "ISOLATED") {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world,
    func,
    args,
  });
  if (!results || results.length === 0) {
    throw new Error("Script returned no result (tab may be a restricted chrome:// page)");
  }
  return results[0].result;
}

// ============================================================================
// Injected page helpers (serialized cleanly by chrome.scripting.executeScript)
// ============================================================================

function pageReadTree(options) {
  const { filter = "interactive", selector = null, maxDepth = 12, maxChars = 40000 } = options || {};
  if (!window.__agyRefs) window.__agyRefs = new Map();
  if (!window.__agyRefCounter) window.__agyRefCounter = 0;
  if (!window.__agyElemToRef) window.__agyElemToRef = new WeakMap();

  function getRef(el) {
    let ref = window.__agyElemToRef.get(el);
    if (!ref) {
      ref = `ref_${++window.__agyRefCounter}`;
      window.__agyElemToRef.set(el, ref);
      window.__agyRefs.set(ref, el);
    } else {
      window.__agyRefs.set(ref, el);
    }
    return ref;
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
      return false;
    }
    if (el.getAttribute("aria-hidden") === "true") return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0 || el.tagName === "OPTION";
  }

  const INTERACTIVE_TAGS = new Set([
    "A", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY", "DETAILS", "OPTION",
  ]);
  const INTERACTIVE_ROLES = new Set([
    "button", "link", "textbox", "searchbox", "combobox", "listbox", "option",
    "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox",
    "menuitemradio", "slider", "spinbutton", "treeitem",
  ]);
  const LANDMARK_ROLES = new Set([
    "main", "navigation", "dialog", "alertdialog", "form", "region", "table",
    "heading", "alert", "status", "tablist", "tabpanel", "menu",
  ]);

  function getRole(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === "A" && el.hasAttribute("href")) return "link";
    if (tag === "BUTTON") return "button";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      const t = (el.type || "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "submit" || t === "button" || t === "reset") return "button";
      if (t === "search") return "searchbox";
      return "textbox";
    }
    if (/^H[1-6]$/.test(tag)) return `heading[h${tag[1]}]`;
    if (tag === "FORM") return "form";
    if (tag === "TABLE") return "table";
    if (tag === "MAIN") return "main";
    if (tag === "NAV") return "navigation";
    return tag.toLowerCase();
  }

  function isInteractive(el) {
    if (INTERACTIVE_TAGS.has(el.tagName)) return true;
    const role = (el.getAttribute("role") || "").toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable) return true;
    if (el.hasAttribute("onclick") || el.getAttribute("tabindex") === "0") return true;
    return false;
  }

  function getLabel(el) {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria.trim();
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.innerText || "")
        .join(" ")
        .trim();
      if (text) return text;
    }
    if (el.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl && lbl.innerText) return lbl.innerText.trim();
    }
    const ph = el.getAttribute("placeholder");
    if (ph) return ph.trim();
    const title = el.getAttribute("title");
    if (title) return title.trim();
    if (el.tagName === "INPUT" && (el.type === "submit" || el.type === "button")) {
      return (el.value || "").trim();
    }
    const ownText = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    return ownText.slice(0, 120);
  }

  const root = selector ? document.querySelector(selector) : document.body;
  if (!root) return { error: `Selector not found: ${selector}` };

  const lines = [];
  let charCount = 0;
  let truncated = false;

  function addLine(line) {
    if (charCount + line.length + 1 > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    charCount += line.length + 1;
    return true;
  }

  function walk(node, depth) {
    if (truncated || depth > maxDepth) return;
    if (node.nodeType !== 1) return;
    const el = node;
    const tag = el.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG" || tag === "PATH") {
      return;
    }
    if (!isVisible(el)) return;

    const interactive = isInteractive(el);
    const role = getRole(el);
    const isLandmark = LANDMARK_ROLES.has(role) || /^heading\[/.test(role);
    const include = filter === "all" || interactive || isLandmark;

    let emitted = false;
    if (include) {
      const label = getLabel(el);
      const attrs = [];
      const attrName = el.getAttribute("name");
      if (attrName) attrs.push(`name="${attrName}"`);
      if (el.tagName === "INPUT") attrs.push(`type="${el.type || "text"}"`);
      if (el.getAttribute("data-testid")) attrs.push(`testid="${el.getAttribute("data-testid")}"`);
      if (el.value !== undefined && el.value !== "" && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) {
        const val = el.type === "password" ? "***" : String(el.value).slice(0, 80);
        attrs.push(`value="${val}"`);
      }
      if (el.checked !== undefined && (el.type === "checkbox" || el.type === "radio")) {
        attrs.push(`checked=${el.checked}`);
      }
      if (el.getAttribute("aria-checked") !== null) {
        attrs.push(`aria-checked=${el.getAttribute("aria-checked")}`);
      }
      if (el.getAttribute("aria-expanded") !== null) {
        attrs.push(`expanded=${el.getAttribute("aria-expanded")}`);
      }
      if (el.disabled || el.getAttribute("aria-disabled") === "true") {
        attrs.push("disabled");
      }
      if (el.tagName === "A" && el.getAttribute("href")) {
        attrs.push(`href="${el.getAttribute("href").slice(0, 100)}"`);
      }

      if (interactive || label || attrs.length > 0) {
        const ref = interactive || filter === "all" ? ` [${getRef(el)}]` : "";
        const indent = "  ".repeat(Math.min(depth, 8));
        const labelStr = label ? ` "${label.replace(/"/g, "'")}"` : "";
        const attrStr = attrs.length ? ` (${attrs.join(", ")})` : "";
        if (!addLine(`${indent}${role}${ref}${labelStr}${attrStr}`)) return;
        emitted = true;
      }
    }

    const nextDepth = emitted ? depth + 1 : depth;
    if (el.shadowRoot) {
      for (const child of el.shadowRoot.children) walk(child, nextDepth);
    }
    for (const child of el.children) {
      walk(child, nextDepth);
    }
  }

  walk(root, 0);
  return {
    url: location.href,
    title: document.title,
    truncated,
    refCount: window.__agyRefs.size,
    tree: lines.join("\n"),
  };
}

function pageFindElements(options) {
  const { query = "", selector = null, limit = 25 } = options || {};
  if (!window.__agyRefs) window.__agyRefs = new Map();
  if (!window.__agyRefCounter) window.__agyRefCounter = 0;
  if (!window.__agyElemToRef) window.__agyElemToRef = new WeakMap();

  function getRef(el) {
    let ref = window.__agyElemToRef.get(el);
    if (!ref) {
      ref = `ref_${++window.__agyRefCounter}`;
      window.__agyElemToRef.set(el, ref);
      window.__agyRefs.set(ref, el);
    } else {
      window.__agyRefs.set(ref, el);
    }
    return ref;
  }

  function isVisible(el) {
    const s = window.getComputedStyle(el);
    if (!s || s.display === "none" || s.visibility === "hidden") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  const all = [];
  function collect(root) {
    const list = selector ? root.querySelectorAll(selector) : root.querySelectorAll("*");
    for (const el of list) {
      all.push(el);
      if (el.shadowRoot) collect(el.shadowRoot);
    }
  }
  collect(document);

  const q = String(query || "").trim().toLowerCase();
  const matches = [];
  for (const el of all) {
    if (matches.length >= limit) break;
    if (el.tagName === "SCRIPT" || el.tagName === "STYLE" || el.tagName === "NOSCRIPT") continue;
    if (!isVisible(el)) continue;
    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
    const aria = el.getAttribute("aria-label") || "";
    const placeholder = el.getAttribute("placeholder") || "";
    const title = el.getAttribute("title") || "";
    const name = el.getAttribute("name") || "";
    const testid = el.getAttribute("data-testid") || "";
    const role = el.getAttribute("role") || el.tagName.toLowerCase();
    const haystack = `${text.slice(0, 200)} ${aria} ${placeholder} ${title} ${name} ${testid} ${role} ${el.id || ""}`.toLowerCase();
    if (!q || haystack.includes(q)) {
      // Avoid matching huge wrapper containers when searching by text unless selector was explicitly given
      if (!selector && q && el.children.length > 6 && !aria && !placeholder && !testid) continue;
      const rect = el.getBoundingClientRect();
      matches.push({
        ref: getRef(el),
        tag: el.tagName.toLowerCase(),
        role,
        text: text.slice(0, 120),
        ariaLabel: aria || undefined,
        name: name || undefined,
        placeholder: placeholder || undefined,
        testid: testid || undefined,
        value: el.value !== undefined && el.type !== "password" ? String(el.value).slice(0, 100) : undefined,
        checked: el.checked ?? (el.getAttribute("aria-checked") || undefined),
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      });
    }
  }
  return { url: location.href, count: matches.length, matches };
}

function pageGetText(options) {
  const { selector = null, maxChars = 30000 } = options || {};
  const root = selector ? document.querySelector(selector) : document.body;
  if (!root) return { error: `Selector not found: ${selector}` };
  const text = (root.innerText || root.textContent || "").trim();
  return {
    url: location.href,
    title: document.title,
    truncated: text.length > maxChars,
    text: text.slice(0, maxChars),
  };
}

function pageClick(options) {
  const { ref, selector, x, y, button = "left", doubleClick = false, modifiers = {} } = options || {};
  let el = null;
  if (ref) {
    el = window.__agyRefs?.get(ref) || null;
    if (!el || !el.isConnected) return { error: `Element ref "${ref}" not found or detached. Run read_page or find again.` };
  } else if (selector) {
    el = document.querySelector(selector);
    if (!el) return { error: `Selector not found: ${selector}` };
  }

  let clientX = x;
  let clientY = y;
  if (el) {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const rect = el.getBoundingClientRect();
    if (typeof clientX !== "number") clientX = rect.left + rect.width / 2;
    if (typeof clientY !== "number") clientY = rect.top + rect.height / 2;
  } else if (typeof clientX === "number" && typeof clientY === "number") {
    el = document.elementFromPoint(clientX, clientY);
    if (!el) return { error: `No element at (${clientX}, ${clientY})` };
  } else {
    return { error: "Provide ref, selector, or x and y coordinates" };
  }

  const buttonNum = button === "right" ? 2 : button === "middle" ? 1 : 0;
  const eventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX,
    clientY,
    button: buttonNum,
    buttons: buttonNum === 2 ? 2 : buttonNum === 1 ? 4 : 1,
    ctrlKey: Boolean(modifiers.ctrl),
    shiftKey: Boolean(modifiers.shift),
    altKey: Boolean(modifiers.alt),
    metaKey: Boolean(modifiers.meta),
  };

  if (typeof el.focus === "function") el.focus({ preventScroll: true });
  el.dispatchEvent(new PointerEvent("pointerover", eventInit));
  el.dispatchEvent(new MouseEvent("mouseover", eventInit));
  el.dispatchEvent(new PointerEvent("pointerdown", eventInit));
  el.dispatchEvent(new MouseEvent("mousedown", eventInit));
  el.dispatchEvent(new PointerEvent("pointerup", { ...eventInit, buttons: 0 }));
  el.dispatchEvent(new MouseEvent("mouseup", { ...eventInit, buttons: 0 }));

  if (button === "right") {
    el.dispatchEvent(new MouseEvent("contextmenu", eventInit));
  } else if (button === "left") {
    el.click();
    if (doubleClick) {
      el.dispatchEvent(new MouseEvent("dblclick", { ...eventInit, detail: 2 }));
    }
  } else {
    el.dispatchEvent(new MouseEvent("auxclick", eventInit));
  }

  return {
    ok: true,
    tag: el.tagName.toLowerCase(),
    text: (el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 80),
    x: Math.round(clientX),
    y: Math.round(clientY),
  };
}

function pageHover(options) {
  const { ref, selector, x, y } = options || {};
  let el = null;
  if (ref) el = window.__agyRefs?.get(ref) || null;
  else if (selector) el = document.querySelector(selector);
  else if (typeof x === "number" && typeof y === "number") el = document.elementFromPoint(x, y);
  if (!el || !el.isConnected) return { error: "Target element not found" };
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  const cx = typeof x === "number" ? x : r.left + r.width / 2;
  const cy = typeof y === "number" ? y : r.top + r.height / 2;
  const init = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy };
  el.dispatchEvent(new PointerEvent("pointerover", init));
  el.dispatchEvent(new MouseEvent("mouseover", init));
  el.dispatchEvent(new PointerEvent("pointerenter", { ...init, bubbles: false }));
  el.dispatchEvent(new MouseEvent("mouseenter", { ...init, bubbles: false }));
  el.dispatchEvent(new PointerEvent("pointermove", init));
  el.dispatchEvent(new MouseEvent("mousemove", init));
  return { ok: true, tag: el.tagName.toLowerCase(), x: Math.round(cx), y: Math.round(cy) };
}

async function pageFormInput(options) {
  const { ref, selector, value, clear = true } = options || {};
  let el = null;
  if (ref) {
    el = window.__agyRefs?.get(ref) || null;
    if (!el || !el.isConnected) return { error: `Element ref "${ref}" not found or detached. Run read_page or find again.` };
  } else if (selector) {
    el = document.querySelector(selector);
    if (!el) return { error: `Selector not found: ${selector}` };
  } else {
    return { error: "Provide ref or selector" };
  }

  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const role = (el.getAttribute("role") || "").toLowerCase();

  // Checkbox / Radio / ARIA switch
  if (
    (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) ||
    role === "switch" ||
    role === "checkbox"
  ) {
    const desired = value === true || value === "true" || value === "on" || value === 1;
    const current = el.tagName === "INPUT" ? Boolean(el.checked) : el.getAttribute("aria-checked") === "true";
    if (current !== desired) {
      el.focus();
      el.click();
      await sleep(100);
    }
    const finalState = el.tagName === "INPUT" ? Boolean(el.checked) : el.getAttribute("aria-checked") === "true";
    return { ok: true, kind: role || el.type, checked: finalState };
  }

  // Native <select>
  if (el.tagName === "SELECT") {
    const strVal = String(value);
    let matched = [...el.options].find((o) => o.value === strVal || o.text.trim() === strVal);
    if (!matched) {
      matched = [...el.options].find((o) => o.text.trim().toLowerCase().includes(strVal.toLowerCase()));
    }
    if (!matched) {
      return { error: `Option "${strVal}" not found`, available: [...el.options].map((o) => o.text.trim()).slice(0, 30) };
    }
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
    el.focus();
    if (setter) setter.call(el, matched.value);
    else el.value = matched.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, kind: "select", value: el.value, label: matched.text.trim() };
  }

  // Custom ARIA combobox (Base UI / Radix / MUI / Headless UI)
  if (role === "combobox" && el.tagName !== "INPUT") {
    const target = String(value).trim();
    el.focus();
    el.click();
    let opt = null;
    for (let i = 0; i < 15; i++) {
      await sleep(100);
      const opts = [...document.querySelectorAll("[role='option'], [role='menuitem']")];
      opt =
        opts.find((o) => (o.innerText || o.textContent || "").trim() === target) ||
        opts.find((o) => (o.innerText || o.textContent || "").trim().toLowerCase() === target.toLowerCase());
      if (opt) break;
    }
    if (!opt) {
      const available = [...document.querySelectorAll("[role='option'], [role='menuitem']")]
        .map((o) => (o.innerText || o.textContent || "").trim())
        .slice(0, 30);
      return { error: `Combobox option "${target}" not found`, available };
    }
    opt.scrollIntoView({ block: "nearest" });
    opt.click();
    await sleep(150);
    return { ok: true, kind: "combobox", selected: target, currentText: (el.innerText || "").trim() };
  }

  // Contenteditable
  if (el.isContentEditable) {
    el.focus();
    el.textContent = clear ? String(value) : (el.textContent || "") + String(value);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: String(value) }));
    return { ok: true, kind: "contenteditable", value: el.textContent.slice(0, 200) };
  }

  // <input> / <textarea> with React/Vue/Base-UI-compatible native value setter
  const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  const nextVal = clear ? String(value) : `${el.value || ""}${String(value)}`;
  el.focus();
  if (setter) setter.call(el, nextVal);
  else el.value = nextVal;
  // Reset React's internal _valueTracker if present so React sees the change
  if (el._valueTracker) {
    try { el._valueTracker.setValue(""); } catch {}
  }
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: String(value) }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return {
    ok: true,
    kind: el.tagName.toLowerCase(),
    value: el.type === "password" ? "***" : el.value,
  };
}

function pageTypeText(options) {
  const { ref, selector, text, key, modifiers = {} } = options || {};
  let el = document.activeElement || document.body;
  if (ref) {
    el = window.__agyRefs?.get(ref) || null;
    if (!el || !el.isConnected) return { error: `Element ref "${ref}" not found or detached` };
  } else if (selector) {
    el = document.querySelector(selector);
    if (!el) return { error: `Selector not found: ${selector}` };
  }
  if (typeof el.focus === "function") el.focus();

  const modInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    ctrlKey: Boolean(modifiers.ctrl),
    shiftKey: Boolean(modifiers.shift),
    altKey: Boolean(modifiers.alt),
    metaKey: Boolean(modifiers.meta),
  };

  if (typeof text === "string" && text.length > 0) {
    const isField = el.tagName === "INPUT" || el.tagName === "TEXTAREA";
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = isField ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
    for (const ch of text) {
      el.dispatchEvent(new KeyboardEvent("keydown", { ...modInit, key: ch }));
      el.dispatchEvent(new KeyboardEvent("keypress", { ...modInit, key: ch }));
      if (isField) {
        const next = (el.value || "") + ch;
        if (setter) setter.call(el, next);
        else el.value = next;
      } else if (el.isContentEditable) {
        document.execCommand("insertText", false, ch);
      }
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ch }));
      el.dispatchEvent(new KeyboardEvent("keyup", { ...modInit, key: ch }));
    }
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  if (key) {
    const keyMap = {
      Enter: { key: "Enter", code: "Enter", keyCode: 13 },
      Tab: { key: "Tab", code: "Tab", keyCode: 9 },
      Escape: { key: "Escape", code: "Escape", keyCode: 27 },
      Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
      Delete: { key: "Delete", code: "Delete", keyCode: 46 },
      ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
      ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
      ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
      ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
      Space: { key: " ", code: "Space", keyCode: 32 },
    };
    const info = keyMap[key] || { key, code: key, keyCode: key.length === 1 ? key.charCodeAt(0) : 0 };
    el.dispatchEvent(new KeyboardEvent("keydown", { ...modInit, ...info }));
    el.dispatchEvent(new KeyboardEvent("keypress", { ...modInit, ...info }));
    if (key === "Enter" && el.form) {
      const submitBtn = el.form.querySelector('button[type="submit"], input[type="submit"]');
      if (submitBtn) submitBtn.click();
      else if (typeof el.form.requestSubmit === "function") el.form.requestSubmit();
    }
    el.dispatchEvent(new KeyboardEvent("keyup", { ...modInit, ...info }));
  }

  return { ok: true, activeTag: (document.activeElement?.tagName || "").toLowerCase() };
}

function pageScroll(options) {
  const { ref, selector, direction = "down", amount = 600 } = options || {};
  if (ref || selector) {
    const el = ref ? window.__agyRefs?.get(ref) : document.querySelector(selector);
    if (!el || !el.isConnected) return { error: "Scroll target not found" };
    if (direction === "into_view") {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      return { ok: true, scrolledIntoView: true };
    }
    const dx = direction === "left" ? -amount : direction === "right" ? amount : 0;
    const dy = direction === "up" ? -amount : direction === "down" ? amount : 0;
    el.scrollBy(dx, dy);
    return { ok: true, scrollTop: el.scrollTop, scrollLeft: el.scrollLeft };
  }
  const dx = direction === "left" ? -amount : direction === "right" ? amount : 0;
  const dy = direction === "up" ? -amount : direction === "down" ? amount : 0;
  window.scrollBy(dx, dy);
  return { ok: true, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) };
}

async function pageWaitFor(options) {
  const { text, selector, urlContains, timeoutMs = 10000 } = options || {};
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    let matched = true;
    if (urlContains && !location.href.includes(urlContains)) matched = false;
    if (matched && selector && !document.querySelector(selector)) matched = false;
    if (matched && text) {
      const bodyText = document.body?.innerText || "";
      if (!bodyText.includes(text)) matched = false;
    }
    if (matched) {
      return { ok: true, elapsedMs: Date.now() - start, url: location.href };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { error: `Timed out after ${timeoutMs}ms waiting for condition`, url: location.href };
}

async function pageEvalJS(code) {
  try {
    const fn = new Function(`return (async () => { ${code} })();`);
    const result = await fn();
    if (result === undefined) return { ok: true, value: null };
    try {
      return { ok: true, value: JSON.parse(JSON.stringify(result)) };
    } catch {
      return { ok: true, value: String(result) };
    }
  } catch (err) {
    return { error: err?.message || String(err), cspBlocked: /EvalError|Content Security Policy/i.test(String(err)) };
  }
}

function pageReadMonitor(kind, opts) {
  if (!window.__agyMonitor) {
    return { error: "Page monitor not active (reload tab or check if this is a restricted chrome:// page)" };
  }
  return kind === "console" ? window.__agyMonitor.getConsole(opts) : window.__agyMonitor.getNetwork(opts);
}

// ============================================================================
// Tool Dispatcher
// ============================================================================

async function handleTool(tool, params = {}) {
  if (tool === "extension_status") {
    return {
      ok: true,
      connected,
      paused,
      clientCount,
      extensionVersion: EXTENSION_VERSION,
      extensionId: chrome.runtime.id,
      blockedDomains,
      recentActions: recentActions.slice(0, 10),
    };
  }

  if (paused) {
    throw new Error("Antigravity for Chrome is paused. Click Resume in the Chrome extension popup.");
  }

  switch (tool) {
    case "tabs_list": {
      const tabs = await chrome.tabs.query({});
      recordAction(tool, `${tabs.length} tabs`);
      return { tabs: tabs.map(formatTab) };
    }

    case "tabs_create": {
      const url = params.url || "about:blank";
      if (isDomainBlocked(url)) throw new Error(`Domain blocked by user blocklist: ${url}`);
      const tab = await chrome.tabs.create({
        url,
        active: params.active !== false,
        windowId: typeof params.windowId === "number" ? params.windowId : undefined,
      });
      recordAction(tool, url);
      if (params.waitForLoad && url !== "about:blank") {
        return await waitForTabComplete(tab.id, params.timeoutMs || 15000);
      }
      return formatTab(tab);
    }

    case "tabs_activate": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      await chrome.windows.update(tab.windowId, { focused: true });
      const updated = await chrome.tabs.update(tab.id, { active: true });
      recordAction(tool, `${tab.id} ${tab.title}`);
      return formatTab(updated);
    }

    case "tabs_close": {
      const tab = await resolveTab(params.tabId);
      await chrome.tabs.remove(tab.id);
      recordAction(tool, `closed ${tab.id}`);
      return { ok: true, closedTabId: tab.id };
    }

    case "navigate": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const action = params.action || "url";
      if (action === "back") {
        await chrome.tabs.goBack(tab.id);
      } else if (action === "forward") {
        await chrome.tabs.goForward(tab.id);
      } else if (action === "reload") {
        await chrome.tabs.reload(tab.id, { bypassCache: Boolean(params.ignoreCache) });
      } else {
        if (!params.url) throw new Error("navigate requires url when action is 'url'");
        if (isDomainBlocked(params.url)) throw new Error(`Domain blocked: ${params.url}`);
        await chrome.tabs.update(tab.id, { url: params.url });
      }
      recordAction(tool, params.url || action);
      if (params.waitForLoad !== false) {
        return await waitForTabComplete(tab.id, params.timeoutMs || 15000);
      }
      return formatTab(await chrome.tabs.get(tab.id));
    }

    case "read_page": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const result = await execInTab(tab.id, pageReadTree, [params]);
      recordAction(tool, tab.url);
      return { tabId: tab.id, ...result };
    }

    case "find": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const result = await execInTab(tab.id, pageFindElements, [params]);
      recordAction(tool, params.query || params.selector || "*");
      return { tabId: tab.id, ...result };
    }

    case "get_page_text": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const result = await execInTab(tab.id, pageGetText, [params]);
      recordAction(tool, tab.url);
      return { tabId: tab.id, ...result };
    }

    case "click": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const result = await execInTab(tab.id, pageClick, [params]);
      recordAction(tool, params.ref || params.selector || `${params.x},${params.y}`, !result?.error);
      return { tabId: tab.id, ...result };
    }

    case "hover": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const result = await execInTab(tab.id, pageHover, [params]);
      recordAction(tool, params.ref || params.selector || `${params.x},${params.y}`, !result?.error);
      return { tabId: tab.id, ...result };
    }

    case "form_input": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const result = await execInTab(tab.id, pageFormInput, [params]);
      recordAction(tool, `${params.ref || params.selector}`, !result?.error);
      return { tabId: tab.id, ...result };
    }

    case "type_text": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const result = await execInTab(tab.id, pageTypeText, [params]);
      recordAction(tool, params.key || "text", !result?.error);
      return { tabId: tab.id, ...result };
    }

    case "scroll": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const result = await execInTab(tab.id, pageScroll, [params]);
      recordAction(tool, params.direction || "down");
      return { tabId: tab.id, ...result };
    }

    case "wait_for": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const result = await execInTab(tab.id, pageWaitFor, [params]);
      recordAction(tool, params.text || params.selector || params.urlContains || "wait", !result?.error);
      return { tabId: tab.id, ...result };
    }

    case "screenshot": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const [prevActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      const switched = prevActive && prevActive.id !== tab.id;
      if (switched) {
        await chrome.tabs.update(tab.id, { active: true });
        await new Promise((r) => setTimeout(r, 150));
      }
      const format = params.format === "jpeg" ? "jpeg" : "png";
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
        format,
        quality: format === "jpeg" ? (params.quality || 85) : undefined,
      });
      if (switched && params.restoreTab) {
        await chrome.tabs.update(prevActive.id, { active: true });
      }
      const base64 = dataUrl.split(",")[1] || "";
      recordAction(tool, `screenshot tab ${tab.id}`);
      return {
        tabId: tab.id,
        mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
        data: base64,
        url: tab.url,
        title: tab.title,
      };
    }

    case "javascript_exec": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      if (!params.code) throw new Error("javascript_exec requires code");
      const world = params.world === "ISOLATED" ? "ISOLATED" : "MAIN";
      const result = await execInTab(tab.id, pageEvalJS, [params.code], world);
      recordAction(tool, `js (${world})`, !result?.error);
      return { tabId: tab.id, ...result };
    }

    case "console_messages": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const logs = await execInTab(tab.id, pageReadMonitor, ["console", params], "MAIN");
      recordAction(tool, `console (${Array.isArray(logs) ? logs.length : 0})`);
      return { tabId: tab.id, logs };
    }

    case "network_requests": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const requests = await execInTab(tab.id, pageReadMonitor, ["network", params], "MAIN");
      recordAction(tool, `network (${Array.isArray(requests) ? requests.length : 0})`);
      return { tabId: tab.id, requests };
    }

    case "cookies_get": {
      const tab = await resolveTab(params.tabId);
      assertTabAllowed(tab);
      const url = params.url || tab.url;
      if (!url || !/^https?:/.test(url)) throw new Error("cookies_get requires an http(s) URL");
      const cookies = await chrome.cookies.getAll({ url });
      recordAction(tool, `cookies (${cookies.length})`);
      return {
        url,
        cookies: cookies.map((c) => ({
          name: c.name,
          domain: c.domain,
          path: c.path,
          secure: c.secure,
          httpOnly: c.httpOnly,
          sameSite: c.sameSite,
          expirationDate: c.expirationDate,
          // Never leak raw cookie values unless explicitly requested
          value: params.includeValues ? c.value : undefined,
        })),
      };
    }

    default:
      throw new Error(`Unknown tool: ${tool}`);
  }
}

// ============================================================================
// Native Messaging Bridge Lifecycle
// ============================================================================

function safePost(msg) {
  if (!port) return;
  try {
    port.postMessage(msg);
  } catch (err) {
    lastError = err?.message || String(err);
    disconnectAndScheduleReconnect();
  }
}

function disconnectAndScheduleReconnect() {
  connected = false;
  port = null;
  updateBadge();
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectNative();
  }, delay);
}

function connectNative() {
  if (port) return;
  try {
    const p = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    port = p;
    connected = true;
    lastError = null;
    reconnectDelayMs = 1000;
    updateBadge();

    p.onMessage.addListener(async (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ping") {
        safePost({ type: "pong", ts: Date.now() });
        return;
      }
      if (msg.type === "client_count") {
        clientCount = Number(msg.count) || 0;
        updateBadge();
        return;
      }
      if (msg.type === "request" && msg.reqId) {
        updateBadge(true);
        try {
          const result = await handleTool(msg.tool, msg.params || {});
          safePost({ type: "response", reqId: msg.reqId, ok: true, result });
        } catch (err) {
          recordAction(msg.tool || "unknown", err?.message || String(err), false);
          safePost({
            type: "response",
            reqId: msg.reqId,
            ok: false,
            error: err?.message || String(err),
          });
        } finally {
          updateBadge(false);
        }
      }
    });

    p.onDisconnect.addListener(() => {
      const errMsg = chrome.runtime.lastError?.message || "Native host disconnected";
      if (port !== p) return;
      lastError = errMsg;
      disconnectAndScheduleReconnect();
    });

    safePost({
      type: "hello",
      extensionId: chrome.runtime.id,
      version: EXTENSION_VERSION,
    });
  } catch (err) {
    lastError = err?.message || String(err);
    disconnectAndScheduleReconnect();
  }
}

// Popup <-> Background messages
const POPUP_MSG_TYPES = new Set(["get_state", "set_paused", "set_blocked_domains", "reconnect"]);
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || !POPUP_MSG_TYPES.has(msg.type)) return false;
  (async () => {
    try {
      if (msg.type === "get_state") {
        sendResponse({
          connected,
          lastError,
          clientCount,
          paused,
          blockedDomains,
          recentActions,
          extensionId: chrome.runtime.id,
          version: EXTENSION_VERSION,
        });
      } else if (msg.type === "set_paused") {
        paused = Boolean(msg.paused);
        await chrome.storage.local.set({ paused });
        updateBadge();
        sendResponse({ ok: true, paused });
      } else if (msg.type === "set_blocked_domains") {
        blockedDomains = Array.isArray(msg.domains) ? msg.domains.map((s) => s.trim()).filter(Boolean) : [];
        await chrome.storage.local.set({ blockedDomains });
        sendResponse({ ok: true, blockedDomains });
      } else if (msg.type === "reconnect") {
        if (port) {
          const old = port;
          port = null;
          try { old.disconnect(); } catch {}
        }
        reconnectDelayMs = 1000;
        connectNative();
        sendResponse({ ok: true, connected });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});

function ensureKeepaliveAlarm() {
  try {
    swallow(chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 }));
  } catch {}
}

let bootPromise = null;
function boot() {
  ensureKeepaliveAlarm();
  if (!bootPromise) {
    bootPromise = loadSettings().finally(() => {
      bootPromise = null;
      connectNative();
    });
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (!connected || !port) connectNative();
    else safePost({ type: "ping", ts: Date.now() });
  }
});

chrome.runtime.onInstalled.addListener(boot);
chrome.runtime.onStartup.addListener(boot);

boot();
