// Lightweight MAIN-world passive ring buffer for console logs & fetch/XHR requests.
// Runs at document_start with zero debugger infobar and minimal overhead.
// NOTE: The trailing //# sourceURL comment keeps the V8 stack frame URL off
// chrome-extension:// so Chrome's Extension Error Console does not blame
// websites' own console.warn / console.error calls on this extension.
(() => {
  try {
    if (window.__agyMonitorInstalled) return;
    window.__agyMonitorInstalled = true;
  } catch {
    return;
  }

  const MAX_ENTRIES = 200;
  const consoleLogs = [];
  const networkLogs = [];

  function pushBounded(arr, item) {
    arr.push(item);
    if (arr.length > MAX_ENTRIES) arr.shift();
  }

  function safeStringify(val) {
    if (typeof val === "string") return val;
    if (val instanceof Error) {
      try {
        return `${val.name}: ${val.message}`;
      } catch {
        return "Error";
      }
    }
    try {
      const json = JSON.stringify(val);
      if (json !== undefined) return json;
    } catch {
      // fall through
    }
    try {
      return String(val);
    } catch {
      return "[unserializable]";
    }
  }

  // Wrap console methods defensively
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    try {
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
    } catch {
      // console or method may be frozen/non-writable on hardened sites
    }
  }

  try {
    window.addEventListener("error", (ev) => {
      try {
        pushBounded(consoleLogs, {
          ts: Date.now(),
          level: "error",
          text: `${ev.message || "Uncaught error"} (${ev.filename || ""}:${ev.lineno || 0})`.slice(0, 2000),
        });
      } catch {}
    });

    window.addEventListener("unhandledrejection", (ev) => {
      try {
        pushBounded(consoleLogs, {
          ts: Date.now(),
          level: "error",
          text: `UnhandledRejection: ${safeStringify(ev.reason)}`.slice(0, 2000),
        });
      } catch {}
    });
  } catch {}

  // Wrap fetch passively without altering or rethrowing the returned Promise
  try {
    const origFetch = window.fetch;
    if (typeof origFetch === "function") {
      window.fetch = function (input, init) {
        const start = Date.now();
        let entry = null;
        try {
          const rawUrl = typeof input === "string" ? input : (input && input.url) || safeStringify(input);
          const method = (init && init.method) || (input && input.method) || "GET";
          entry = {
            ts: start,
            type: "fetch",
            method: String(method).toUpperCase(),
            url: String(rawUrl).slice(0, 1000),
            status: null,
            ok: null,
            durationMs: null,
            error: null,
          };
          pushBounded(networkLogs, entry);
        } catch {}

        const promise = origFetch.apply(this, arguments);
        if (entry && promise && typeof promise.then === "function") {
          promise.then(
            (res) => {
              try {
                entry.status = res.status;
                entry.ok = res.ok;
                entry.durationMs = Date.now() - start;
              } catch {}
            },
            (err) => {
              try {
                entry.error = safeStringify(err).slice(0, 500);
                entry.durationMs = Date.now() - start;
              } catch {}
            },
          );
        }
        return promise;
      };
    }
  } catch {}

  // Wrap XMLHttpRequest defensively
  try {
    const OrigXHR = window.XMLHttpRequest;
    if (OrigXHR && OrigXHR.prototype) {
      const origOpen = OrigXHR.prototype.open;
      const origSend = OrigXHR.prototype.send;
      OrigXHR.prototype.open = function (method, url) {
        try {
          this.__agyReq = {
            method: String(method || "GET").toUpperCase(),
            url: safeStringify(url || "").slice(0, 1000),
          };
        } catch {}
        return origOpen.apply(this, arguments);
      };
      OrigXHR.prototype.send = function () {
        try {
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
              try {
                entry.status = this.status;
                entry.ok = this.status >= 200 && this.status < 400;
                entry.durationMs = Date.now() - start;
              } catch {}
            });
            this.addEventListener("error", () => {
              try {
                entry.error = "XHR network error";
                entry.durationMs = Date.now() - start;
              } catch {}
            });
          }
        } catch {}
        return origSend.apply(this, arguments);
      };
    }
  } catch {}

  try {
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
  } catch {}
})();
//# sourceURL=agy-page-monitor.js
