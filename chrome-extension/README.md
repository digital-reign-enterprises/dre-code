# DRE Code Browser Bridge (Chrome Extension)

Connect Google Chrome (or Edge, Brave, Arc) to **DRE Code** on `127.0.0.1` so AI coding agents can inspect live tabs, read interactive DOM elements, capture screenshots, check console/network errors, and click, type, or navigate — with every action gated by DRE Code's **PermissionDock** and an instant **Pause / Resume** switch in Chrome.

## Install (Unpacked — 3 Steps)

1. Open **Settings → Browser** in DRE Code and click **Open Extension Folder** (or locate the `chrome-extension/` folder).
2. Open `chrome://extensions` in Chrome and toggle **Developer mode** ON (top right).
3. Click **Load unpacked**, select the `chrome-extension` folder, then click the **DRE Code** icon in Chrome's toolbar, paste your **Pairing Code**, and click **Connect**.

## Features

- **13 Agent Browser Tools**: `BrowserListTabs`, `BrowserReadPage` (numbered `e1`, `e2`… refs), `BrowserScreenshot` (vision-ready), `BrowserConsoleLogs` (console + failed fetch/XHR), `BrowserWait`, `BrowserNavigate`, `BrowserNewTab`, `BrowserCloseTab`, `BrowserClick`, `BrowserType`, `BrowserPressKey`, `BrowserScroll`, and `BrowserEvaluate`.
- **Push Context from Chrome**: Send the active page/selection, capture a screenshot, pick any DOM element with the visual **Click-to-Edit** crosshair, or send captured console/network errors straight into DRE Code's composer.
- **Localhost-Only & Token-Authenticated**: Connects exclusively to `ws://127.0.0.1:<port>/ws` using a random 48-char hex pairing token stored in your OS keystore.
