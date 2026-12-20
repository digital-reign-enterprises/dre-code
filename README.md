<div align="center">

<img src="resources/icon.svg" width="84" height="84" alt="DRE Code" />

# DRE Code

**An open-source, provider-agnostic desktop workspace, bidirectional MCP hub, and Chrome browser-control bridge for AI coding agents.**

[![Latest Release](https://img.shields.io/github/v/release/digital-reign-enterprises/dre-code?style=flat-square&color=1cc585)](https://github.com/digital-reign-enterprises/dre-code/releases/latest)
[![License: MIT](https://img.shields.io/github/license/digital-reign-enterprises/dre-code?style=flat-square&color=2b3748)](./LICENSE)
[![CI](https://img.shields.io/github/actions/workflow/status/digital-reign-enterprises/dre-code/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/digital-reign-enterprises/dre-code/actions/workflows/ci.yml)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-38bdf8?style=flat-square)](#download)

[Download](#download) · [Screenshots](#screenshots) · [Highlights](#highlights) · [Chrome Extension](#chrome-extension) · [Quick Start](#quick-start) · [Security](#security)

<br />

<img src="docs/screenshots/hero-workspace.png" width="100%" alt="DRE Code workspace showing clean agent transcript alongside an embedded Live Preview dashboard" />

</div>

---

Pick a project folder, choose any cloud or local AI model—or connect an external AI app over MCP—and watch the agent read, edit, search, and run commands on your machine with **auto-popping live diffs**, **embedded browser preview**, **isolated Git worktrees**, and **human-in-the-loop approvals**.

## <a id="download"></a>Download Desktop App

Grab the latest pre-built installers from [**GitHub Releases**](https://github.com/digital-reign-enterprises/dre-code/releases/latest):

| Platform | Installer / Package | Notes |
| --- | --- | --- |
| **Windows (x64)** | `DRE.Code.Setup.<version>.exe` | NSIS installer with Start Menu shortcut & system tray |
| **macOS (Apple Silicon)** | `DRE.Code-<version>-arm64.dmg` · `-arm64-mac.zip` | Universal workspace app bundle |
| **Linux (x64)** | `DRE.Code-<version>.AppImage` · `dre-code_<version>_amd64.deb` | Portable AppImage or Debian/Ubuntu package |
| **Chrome Extension** *(Optional)* | `dre-code-chrome-extension.zip` | Optional browser companion — **requires the DRE Code desktop app** |

> [!NOTE]
> **`dre-code-chrome-extension.zip` does not run standalone.** It is an optional Manifest V3 companion extension that pairs with a running **DRE Code** desktop app over `127.0.0.1` so agents can inspect tabs, capture screenshots, read console logs, and interact with Chrome pages. The desktop installers above also include a copy under **Settings → Browser → Open Extension Folder**.

---

## <a id="screenshots"></a>Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/output-diff.png" alt="Clean collapsed transcript steps paired with the auto-popped Output side pane diff viewer" />
      <br />
      <strong>Clean Chat &amp; Auto-Pop Output Diffs</strong> — Produced file edits auto-open in the side pane without flooding the conversation.
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/command-palette.png" alt="Keyboard-first Command Palette triggered with Ctrl+K over the live workspace" />
      <br />
      <strong>Command Palette (<code>Ctrl+K</code>)</strong> — Jump to actions, panes, files, sessions, models, and saved prompts in milliseconds.
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/settings-providers.png" alt="Multi-Provider configuration supporting Anthropic, OpenAI, Google Gemini, OpenRouter, Ollama, and LM Studio" />
      <br />
      <strong>Cloud + Local AI Providers</strong> — Encrypted BYOK keys alongside zero-key local Ollama and LM Studio auto-discovery.
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/settings-mcp.png" alt="Bidirectional MCP Hub displaying live Streamable HTTP server configuration" />
      <br />
      <strong>Bidirectional MCP Hub</strong> — Connect Claude Desktop, Cursor, or ChatGPT to DRE Code, or attach external MCP servers.
    </td>
  </tr>
</table>

---

## <a id="highlights"></a>Highlights

### 1. Universal Multi-Provider Engine (Cloud + Local)
- **Flagship Cloud Presets**: **Anthropic** (`Claude Sonnet 5.5`, `Claude Opus 5.5`, `Claude Haiku 5.5`, `Claude Fable 5.2`, plus 4.x series), **OpenAI** (`GPT-6.3 Astra`, `GPT-6.2 Sol`, `GPT-6.1 Terra`, `GPT-6 Luna`, plus GPT-5 / o3 / 4.1), **Google Gemini** (`Gemini 4 Carbon`, `Gemini 4 Neon`, `Gemini 4 Hydrogen`, `Gemini 4 Argon`, `Gemini 3.8 Flash`, plus 2.5 series), and **OpenRouter**.
- **Live Model Auto-Discovery**: Automatically fetches available models from configured cloud provider APIs and detects running **Ollama** (`127.0.0.1:11434`) and **LM Studio** (`127.0.0.1:1234`) servers with zero API keys.
- **Custom OpenAI-Compatible Endpoints**: Connect **vLLM**, **Groq**, **DeepSeek**, **Together**, or self-hosted gateways in **Settings → Providers**.
- **Smart Routing & Mid-Session Switching**: Route planning/review turns and fast compaction/voice turns to dedicated models, or switch models mid-conversation without losing session history.

### 2. Bidirectional MCP Hub
- **DRE Code as an MCP Workspace Server (Incoming)**: Let external AI apps (**Claude Desktop**, **ChatGPT Desktop**, **Cursor**, **Windsurf**, **VS Code**, etc.) connect to DRE Code via one-click copyable **Stdio Bridge** or **Streamable HTTP** configs. External AI tool calls stream live into DRE Code's transcript, respect Git worktree isolation, and pause on **PermissionDock** for your Allow / Deny decision.
- **DRE Code as an MCP Client (Outgoing)**: Attach any 3rd-party `stdio` or `http` MCP servers in **Settings → MCP Hub** so DRE Code's native models can discover and invoke external MCP tools (`mcp__<server>__<tool>`).

### 3. Developer Workspace, Live Preview & Git Workflows
- **Embedded Live Preview & Multi-Monitor Pop-Out**: Multi-tab preview for workspace `.html` files and `localhost` dev servers with Desktop/Tablet/Mobile viewports, **Click-to-Edit** element picker, **Snap Preview** vision screenshots, live console error capture (**Send errors to agent**), and a detachable **Pop-Out Window**.
- **Clean Transcript & Auto-Pop Output Side Pane**: `Write`, `Edit`, `MultiEdit`, and shell calls stay tidy inline while automatically opening unified colorized diffs and live logs in the **Output** side pane.
- **Per-Turn Checkpoints & Rewind**: Content-addressed snapshots before file mutations let you restore files, rewind chat, or both in one click.
- **Integrated Git & Parallel Worktrees**: Porcelain v2 status, unified diffs, **per-hunk staging and revert**, commit message drafting, **Push / Pull / GitHub PR** bar, and **Fork in worktree** isolated branches (`dre/<short-id>`) with safe merge-back.
- **Command Palette & Prompt Library**: Press `Ctrl+K` / `Ctrl+Shift+P` for instant actions, or save and reuse categorized prompt templates.
- **Workspace Repo Map & Auto-Verify**: Automatic symbol indexing, context compression, and post-edit verification loops (`.dre/verify.json`).
- **Integrated Side Panes**: Closable tabs for **Preview**, **Output**, **Changes**, **Terminal** (`node-pty` + `xterm.js`), **Files** (with multi-folder attach and `@`-mentions), and **Tasks & Usage**.
- **Offline Neural Voice & Zero-Key Web Search**: Built-in **Whisper** speech-to-text + **Kokoro-82M** neural TTS (plus optional ElevenLabs/Groq/OpenAI API overrides), and built-in zero-key web search/fetch (DuckDuckGo, Wikipedia, StackOverflow, Hacker News, GitHub, plus optional SearXNG/Tavily/Brave).
- **Universal Project Instructions**: Automatically loads `AGENTS.md` and `.dre/instructions.md` (with optional compatibility for `CLAUDE.md` and `.cursorrules`), plus `.dre/skills/` and `~/.dre-code/skills/` slash commands.
- **Built-in Updater, Diagnostics & Crash Recovery**: Check **GitHub Releases** directly from **Settings → About** or the tray menu, recover cleanly via React `ErrorBoundary`, and export secret-redacted local rotating logs (`logs/dre-code.log`).

---

## <a id="chrome-extension"></a>Chrome Browser Control Extension *(Optional Companion)*

Pair Google Chrome (or Edge, Brave, or Arc) with your running DRE Code desktop app to give agents 13 permission-gated browser tools (`BrowserListTabs`, `BrowserReadPage`, `BrowserScreenshot`, `BrowserConsoleLogs`, `BrowserClick`, `BrowserType`, `BrowserNavigate`, `BrowserEvaluate`, and more) — plus push pages, DOM elements, screenshots, and console errors straight from Chrome into DRE Code.

1. Open **Settings → Browser** in DRE Code and click **Open Extension Folder** (or unzip `dre-code-chrome-extension.zip`).
2. Open `chrome://extensions` in Chrome and toggle **Developer mode** ON.
3. Click **Load unpacked**, select `chrome-extension`, open the extension side panel, paste your one-time **Pairing Code**, and click **Connect**.

Full details: [`chrome-extension/README.md`](./chrome-extension/README.md).

---

## <a id="quick-start"></a>Quick Start (Build from Source)

Requires **Node.js 22+** and **Git**.

```bash
npm install
npm run icons      # rasterise resources/icon.svg (once)
npm run dev        # launch with hot reload
```

### Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start Electron + Vite dev server with HMR |
| `npm run build` | Production build into `out/` |
| `npm start` | Preview the production build |
| `npm run typecheck` | Typecheck main, preload, shared, renderer, and tests |
| `npm test` | Run Vitest unit & MCP server integration tests |
| `npm run test:e2e` | Build and run Playwright UI E2E suite (`DRE_CODE_MOCK=1`) |
| `npm run test:engine` | Build and smoke-test the real native engine + MCP stdio bridge against a local mock server (zero network/cost) |
| `npm run package` | Build unpacked app directory in `release/` |
| `npm run pack:extension` | Package `chrome-extension/` into `release/dre-code-chrome-extension.zip` |
| `npm run dist:win` / `dist:mac` / `dist:linux` | Package OS-specific installers (NSIS, DMG/ZIP, AppImage/deb) |

---

## Privacy, Credentials & Disclaimer

- **100% Local-First, Zero Telemetry**: DRE Code has no proprietary backend, analytics, or account system. Conversations, attachments, checkpoints, diagnostics, and settings stay strictly on your machine.
- **Bring Your Own Keys (BYOK)**: API keys saved in **Settings → Providers** are encrypted at rest with your operating system's native keystore (`Electron safeStorage`: Windows DPAPI, macOS Keychain, Linux Secret Service) and are never exposed to the renderer process. Environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`) are also detected automatically, and local **Ollama** / **LM Studio** servers require no key or internet access.
- **Use Responsibly**: Software is provided `"AS IS"` under the [MIT License](./LICENSE). AI agents can edit files and execute shell commands on your machine—always review diffs and permission prompts carefully before approving destructive operations.

---

## <a id="security"></a>Security Architecture

- **Sandboxed Renderer**: Runs with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and a strict Content-Security-Policy.
- **Sender-Verified, Path-Jailed IPC**: Every IPC request checks `isTrustedSender` and runtime argument bounds. The renderer never supplies raw filesystem paths—all file, Git, and terminal calls resolve relative to a registered `sessionId` via `realpathSync.native` symlink-escape checks.
- **SSRF-Protected Web Fetch**: Blocks private, loopback, link-local, and `.local` hosts and validates redirects before fetching.
- **Authenticated Localhost MCP & Browser Bridges**: Both bind exclusively to `127.0.0.1`, verify extension origins (`chrome-extension://`, `edge-extension://`, `moz-extension://`), enforce timing-safe bearer/pairing tokens stored in OS keystore, and apply granular read/interact/domain policies.
- **Redacted Local Diagnostics**: Rotating local error logs automatically scrub API keys, bearer tokens, auth headers, and user home directory paths before saving or exporting.

---

## Contributing & License

Contributions are welcome—see [CONTRIBUTING.md](./CONTRIBUTING.md) and our [Code of Conduct](./CODE_OF_CONDUCT.md). Security issues can be reported privately per [SECURITY.md](./SECURITY.md).

Released under the [MIT License](./LICENSE).
