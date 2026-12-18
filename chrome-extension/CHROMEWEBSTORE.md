# Chrome Web Store Listing — DRE Code Browser Bridge

> Last Updated: 2026-12-17

## Store Listing

**Extension Name** [REQUIRED]
DRE Code Browser Bridge

**Short Description** [REQUIRED]
Connect Chrome to your local DRE Code workspace to inspect pages, capture screenshots, and automate browser testing.

**Detailed Description** [REQUIRED]
DRE Code Browser Bridge connects your Chrome browser to your local DRE Code desktop workspace so you can test web apps, capture screenshots, inspect page elements, and troubleshoot console or network errors without switching windows.

Key features:
Send any webpage, selected text, or screenshot straight to your local DRE Code session
Pick any element on a page with the visual element inspector to share its selector, dimensions, and styles
Capture console logs, uncaught errors, and failed network requests for quick debugging
Allow or pause live browser automation (clicking, typing, scrolling, and navigating) with a single toggle in the side panel
Works exclusively with your local DRE Code desktop app over an authenticated localhost connection

How to use:
1. Open DRE Code on your computer and go to Settings → Browser.
2. Copy your Pairing Code from DRE Code.
3. Click the DRE Code Browser Bridge icon in Chrome to open the side panel, paste your Pairing Code, and click Connect.
4. Use the side panel buttons or right-click menu to send pages, screenshots, elements, or errors to DRE Code, or pause agent control at any time.

Privacy & Security:
Everything runs locally between Chrome and your own DRE Code desktop application on 127.0.0.1 using a private pairing token. No browsing history, page content, or telemetry is ever sent to external servers.

**Category** [REQUIRED]
Developer Tools

**Single Purpose** [REQUIRED]
Connects Chrome tabs to the user's local DRE Code desktop workspace for web app inspection, screenshot capture, and developer testing.

**Primary Language** [REQUIRED]
English

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
| --- | --- | --- | --- |
| Store Icon [REQUIRED] | 128×128 PNG | ✅ Ready | `icons/icon-128.png` |
| Screenshot 1 [REQUIRED] | 1280×800 or 640×400 | ⬜ Not created | |
| Small Promo Tile [RECOMMENDED] | 440×280 | ⬜ Not created | |

## Permissions Justification

| Permission | Type | Justification |
| --- | --- | --- |
| `tabs` | permissions | Reads active tab titles and URLs, lists open tabs in the side panel, and opens or navigates tabs when the user initiates or approves a browser test action. |
| `scripting` | permissions | Injects the on-demand page reader, element picker overlay, and console/network error listener into the tab being inspected. |
| `debugger` | permissions | Evaluates developer-approved JavaScript expressions in the active tab via Chrome's Debugger Runtime when debugging web applications. |
| `storage` | permissions | Stores the user's local pairing port, pairing token, pause state, and recent session activity log locally in Chrome. |
| `alarms` | permissions | Maintains periodic connection heartbeat and reconnect checks for the local DRE Code bridge. |
| `contextMenus` | permissions | Adds right-click menu actions to send the current page, pick an element, or snap a screenshot to DRE Code. |
| `sidePanel` | permissions | Displays the DRE Code Browser Bridge side panel for pairing, pausing/resuming control, and sending page context. |
| `<all_urls>` | host_permissions | Allows developers to inspect, screenshot, and test any website or localhost development server they open in Chrome. |

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** No

All communication occurs strictly between Chrome and the user's local DRE Code desktop application on `127.0.0.1`. No data is collected, transmitted off-device, or shared with third parties.

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used or transferred for purposes unrelated to the item's core functionality
- [x] Data is NOT used or transferred to determine creditworthiness or for lending purposes
