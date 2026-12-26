const dot = document.getElementById("dot");
const statusPill = document.getElementById("statusPill");
const clients = document.getElementById("clients");
const errBox = document.getElementById("errBox");
const pauseBtn = document.getElementById("pauseBtn");
const reconnectBtn = document.getElementById("reconnectBtn");
const domainsEl = document.getElementById("domains");
const saveDomainsBtn = document.getElementById("saveDomainsBtn");
const logsEl = document.getElementById("logs");
const extIdEl = document.getElementById("extId");
const verEl = document.getElementById("ver");

let currentPaused = false;

function render(state) {
  if (!state) return;
  currentPaused = Boolean(state.paused);
  dot.className = "dot " + (state.paused ? "paused" : state.connected ? "ok" : "");
  statusPill.textContent = state.paused
    ? "Paused"
    : state.connected
    ? "Bridge Active"
    : "Disconnected";
  clients.textContent = String(state.clientCount || 0);
  pauseBtn.textContent = state.paused ? "Resume" : "Pause";
  pauseBtn.className = state.paused ? "primary" : "warn";

  if (state.lastError && !state.connected) {
    errBox.style.display = "block";
    errBox.textContent = state.lastError;
  } else {
    errBox.style.display = "none";
  }

  if (document.activeElement !== domainsEl) {
    domainsEl.value = (state.blockedDomains || []).join("\n");
  }

  extIdEl.textContent = `ID: ${(state.extensionId || "").slice(0, 12)}...`;
  verEl.textContent = `v${state.version || "1.0.0"}`;

  const items = state.recentActions || [];
  if (items.length === 0) {
    logsEl.innerHTML = `<div class="muted" style="font-size:11px; padding:4px 0;">No actions yet.</div>`;
  } else {
    logsEl.innerHTML = "";
    for (const item of items.slice(0, 15)) {
      const row = document.createElement("div");
      row.className = `log-item ${item.ok ? "ok" : "fail"}`;
      const left = document.createElement("span");
      left.textContent = item.tool;
      const right = document.createElement("span");
      right.className = "log-detail";
      right.textContent = item.detail || "";
      row.append(left, right);
      logsEl.appendChild(row);
    }
  }
}

function sendBg(msg, cb) {
  try {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) return;
      if (cb) cb(res);
    });
  } catch {
    // popup closing or extension reloading
  }
}

function refresh() {
  sendBg({ type: "get_state" }, render);
}

pauseBtn.addEventListener("click", () => {
  sendBg({ type: "set_paused", paused: !currentPaused }, refresh);
});

reconnectBtn.addEventListener("click", () => {
  sendBg({ type: "reconnect" }, () => setTimeout(refresh, 400));
});

saveDomainsBtn.addEventListener("click", () => {
  const domains = domainsEl.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  sendBg({ type: "set_blocked_domains", domains }, () => {
    saveDomainsBtn.textContent = "Saved";
    setTimeout(() => (saveDomainsBtn.textContent = "Save"), 1000);
    refresh();
  });
});

refresh();
const pollId = setInterval(refresh, 2000);
window.addEventListener("pagehide", () => clearInterval(pollId));
