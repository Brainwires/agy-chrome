# Antigravity for Chrome (`agy-chrome`)

Native browser automation for Antigravity (`agy`), built as a Chrome MV3 Extension + Native Messaging Bridge + MCP Server.

- **No `--remote-debugging-port`** and **no `chrome://inspect/#remote-debugging`**
- **No spawned blank Chrome windows**: operates directly on your live, logged-in tabs
- **No per-connection permission prompts**: persistent Native Messaging bridge multiplexed over a user-only `0600` Unix socket (`~/.cache/agy-chrome/bridge.sock`)
- **No debugger infobar** for DOM reading, clicking, form filling, screenshots, console logs, or fetch/XHR monitoring
- **Master Pause/Resume toggle + Domain Blocklist** right in the extension popup

## Architecture

```
agy (1..N sessions)  ──stdio MCP──▶  mcp-server/server.mjs
                                            │
                                  ~/.cache/agy-chrome/bridge.sock (0600)
                                            │
                                     native-host/host.mjs
                                            │  (Chrome Native Messaging stdio)
                                            ▼
                              Chrome MV3 Extension (background.js)
                           (tabs, scripting, captureVisibleTab, monitor)
```

## Quick Setup

1. Clone the repository and run the installer (registers the Native Messaging host for Chrome/Chromium/Brave/Edge and installs `~/.gemini/config/plugins/agy-chrome`):
   ```bash
   git clone https://github.com/Brainwires/agy-chrome.git
   cd agy-chrome
   ./install.sh
   ```
2. Load the extension in Chrome once:
   - Open `chrome://extensions`
   - Turn on **Developer mode**
   - Click **Load unpacked** and select the `extension/` folder inside your `agy-chrome` clone
   - Because `manifest.json` embeds a deterministic public `"key"`, Chrome assigns ID `dkndofglieailkekmlfibkgdkjnebebo` automatically, matching the registered Native Messaging manifest with zero copy-pasting.
3. Restart `agy` (or open a new `agy` session) to pick up the `agy_chrome` MCP tools, or use `~/.local/bin/agy-chrome-cli` directly from any shell.

## Tools (`20` MCP tools)

`tabs_list`, `tabs_create`, `tabs_activate`, `tabs_close`, `navigate`, `read_page`, `find`, `get_page_text`, `click`, `hover`, `form_input`, `type_text`, `scroll`, `wait_for`, `screenshot`, `javascript_exec`, `console_messages`, `network_requests`, `cookies_get`, `extension_status`.

## Testing

```bash
node test/test_bridge.mjs
```

## License

MIT
