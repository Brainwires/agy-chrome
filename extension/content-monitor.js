// Lightweight MAIN-world passive ring buffer for console logs & fetch/XHR requests.
// Runs at document_start with zero debugger infobar and minimal overhead.
(() => {
  if (window.__agyMonitorInstalled) return;
  window.__agyMonitorInstalled = true;

  const MAX_ENTRIES = 200;
  const consoleLogs = [];
  const networkLogs = [];

  function pushBounded(arr, item) {
    arr.push(item);
    if (arr.length > MAX_ENTRIES) arr.shift();
  }

  function safeStringify(val) {
    if (typeof val === "string") return val;
    if (val instanceof Error) return `${val.name}: ${val.message}`;
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }

  // Wrap console methods
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[level];
    if (typeof orig !== "function") continue;
    console[level] = function (...args) {
      try {
        pushBounded(consoleLogs, {
          ts: Date.now(),
          level,
          text: args.map(safeStringify).join(" ").slice(0, 2000),
        });
      } catch {
        // never interfere with page console
      }
      return orig.apply(this, args);
    };
  }

  window.addEventListener("error", (ev) => {
    pushBounded(consoleLogs, {
      ts: Date.now(),
      level: "error",
      text: `${ev.message || "Uncaught error"} (${ev.filename || ""}:${ev.lineno || 0})`.slice(0, 2000),
    });
  });

  window.addEventListener("unhandledrejection", (ev) => {
    pushBounded(consoleLogs, {
      ts: Date.now(),
      level: "error",
      text: `UnhandledRejection: ${safeStringify(ev.reason)}`.slice(0, 2000),
    });
  });

  // Wrap fetch
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (input, init) {
      const start = Date.now();
      const url = typeof input === "string" ? input : (input && input.url) || String(input);
      const method = (init && init.method) || (input && input.method) || "GET";
      const entry = {
        ts: start,
        type: "fetch",
        method: String(method).toUpperCase(),
        url: String(url).slice(0, 1000),
        status: null,
        ok: null,
        durationMs: null,
        error: null,
      };
      pushBounded(networkLogs, entry);
      return origFetch.apply(this, arguments).then(
        (res) => {
          entry.status = res.status;
          entry.ok = res.ok;
          entry.durationMs = Date.now() - start;
          return res;
        },
        (err) => {
          entry.error = safeStringify(err).slice(0, 500);
          entry.durationMs = Date.now() - start;
          throw err;
        },
      );
    };
  }

  // Wrap XMLHttpRequest
  const OrigXHR = window.XMLHttpRequest;
  if (OrigXHR && OrigXHR.prototype) {
    const origOpen = OrigXHR.prototype.open;
    const origSend = OrigXHR.prototype.send;
    OrigXHR.prototype.open = function (method, url) {
      this.__agyReq = {
        method: String(method || "GET").toUpperCase(),
        url: String(url || "").slice(0, 1000),
      };
      return origOpen.apply(this, arguments);
    };
    OrigXHR.prototype.send = function () {
      if (this.__agyReq) {
        const start = Date.now();
        const entry = {
          ts: start,
          type: "xhr",
          method: this.__agyReq.method,
          url: this.__agyReq.url,
          status: null,
          ok: null,
          durationMs: null,
          error: null,
        };
        pushBounded(networkLogs, entry);
        this.addEventListener("loadend", () => {
          entry.status = this.status;
          entry.ok = this.status >= 200 && this.status < 400;
          entry.durationMs = Date.now() - start;
        });
        this.addEventListener("error", () => {
          entry.error = "XHR network error";
          entry.durationMs = Date.now() - start;
        });
      }
      return origSend.apply(this, arguments);
    };
  }

  Object.defineProperty(window, "__agyMonitor", {
    value: {
      getConsole(opts = {}) {
        const { level, limit = 50, clear = false } = opts;
        let out = level ? consoleLogs.filter((l) => l.level === level) : [...consoleLogs];
        if (limit > 0) out = out.slice(-limit);
        if (clear) consoleLogs.length = 0;
        return out;
      },
      getNetwork(opts = {}) {
        const { urlFilter, limit = 50, clear = false } = opts;
        let out = urlFilter
          ? networkLogs.filter((r) => r.url.toLowerCase().includes(String(urlFilter).toLowerCase()))
          : [...networkLogs];
        if (limit > 0) out = out.slice(-limit);
        if (clear) networkLogs.length = 0;
        return out;
      },
    },
    configurable: false,
    enumerable: false,
  });
})();
