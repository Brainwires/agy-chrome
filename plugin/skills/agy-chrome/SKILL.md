---
name: agy-chrome
description: >-
  Control the user's live, logged-in Google Chrome browser through the
  Antigravity for Chrome MV3 extension (agy_chrome MCP server) with zero
  remote-debugging ports, zero blank windows, and zero permission popups.
  Always prefer agy_chrome tools over chrome-devtools whenever interacting with
  the user's existing Chrome tabs.
---

# Antigravity for Chrome (`agy_chrome`)

Use the `agy_chrome` MCP tools whenever the user wants you to view, navigate,
read, click, fill forms, screenshot, or debug pages in their live Chrome browser.

## Recommended Workflow

1. Call `tabs_list` to find the user's open tab (never open a duplicate tab if
   the target site is already open).
2. Call `read_page` (or `find`) on `tabId` to get stable `ref_N` IDs for all
   interactive elements.
3. Interact using `click`, `form_input`, `type_text`, `scroll`, and `wait_for`
   with those `ref` IDs.
   - `form_input` natively handles React/Vue inputs, native `<select>`,
     checkboxes, ARIA `switch` toggles, and custom ARIA `combobox` dropdowns
     (Base UI, Radix, MUI).
4. Call `screenshot`, `console_messages`, or `network_requests` to inspect
   visual state or diagnose frontend issues without triggering Chrome's
   debugger infobar.

## Troubleshooting

- If a call returns `Cannot connect to Antigravity for Chrome bridge`, ask the
  user to verify Chrome is running and the **Antigravity for Chrome (agy)**
  extension is enabled at `chrome://extensions` (and not paused in its popup).
- Never fall back to launching a separate Chrome window unless explicitly asked.
