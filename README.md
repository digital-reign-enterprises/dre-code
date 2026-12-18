# DRE Code

**An open-source, provider-agnostic desktop workspace and bidirectional MCP hub for AI coding agents.**

Pick a project folder, choose any cloud or local AI model—or connect an external AI app over MCP—and watch the agent read, edit, search, and run commands on your machine with live diffs, embedded preview, isolated Git worktrees, and human-in-the-loop approvals.

---

## Highlights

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
- **Per-Turn Checkpoints & Rewind**: Content-addressed snapshots before file mutations let you restore files, rewind chat, or both in one click.
- **Integrated Git & Parallel Worktrees**: Porcelain v2 status, unified diffs, **per-hunk staging and revert**, commit message drafting, **Push / Pull / GitHub PR** bar, and **Fork in worktree** isolated branches (`dre/<short-id>`) with safe merge-back.
- **Command Palette & Prompt Library**: Press `Ctrl+K` / `Ctrl+Shift+P` for instant actions, or save and reuse categorized prompt templates.
- **Workspace Repo Map & Auto-Verify**: Automatic symbol indexing, context compression, and post-edit verification loops (`.dre/verify.json`).
- **Integrated Side Panes**: Closable tabs for **Preview**, **Output**, **Changes**, **Terminal** (`node-pty` + `xterm.js`), **Files** (with multi-folder attach and `@`-mentions), and **Tasks & Usage**.
- **Local Neural Voice & Zero-Key Web Search**: Built-in **Whisper** speech-to-text + **Kokoro-82M** neural TTS (plus optional ElevenLabs/Groq/OpenAI API overrides), and built-in zero-key web search/fetch (DuckDuckGo, Wikipedia, StackOverflow, Hacker News, GitHub, plus optional SearXNG/Tavily/Brave).
- **Universal Project Instructions**: Automatically loads `AGENTS.md` and `.dre/instructions.md` (with optional compatibility for `CLAUDE.md` and `.cursorrules`), plus `.dre/skills/` and `~/.dre-code/skills/` slash commands.
- **Cross-Machine Profile Sync & Release Checker**: Export/import a secret-free JSON bundle of settings, providers, MCP configs, prompt templates, and global skills, and check **GitHub Releases** for newer versions.
- **Chrome Browser Control Extension**: Pair the bundled Manifest V3 extension (`chrome-extension/`) over a token-authenticated localhost WebSocket bridge so agents can list tabs, read DOM refs, capture vision screenshots, inspect console/network logs, click, type, and navigate Chrome—or push pages, elements, and errors directly from Chrome into DRE Code.

---

## Quick Start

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

- **100% Local-First, Zero Telemetry**: DRE Code has no proprietary backend, analytics, or account system. Conversations, attachments, checkpoints, and settings stay strictly on your machine.
- **Bring Your Own Keys (BYOK)**: API keys saved in **Settings → Providers** are encrypted at rest with your operating system's native keystore (`Electron safeStorage`: Windows DPAPI, macOS Keychain, Linux Secret Service) and are never exposed to the renderer process. Environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`) are also detected automatically, and local **Ollama** / **LM Studio** servers require no key or internet access.
- **Use Responsibly**: Software is provided `"AS IS"` under the [MIT License](./LICENSE). AI agents can edit files and execute shell commands on your machine—always review diffs and permission prompts carefully before approving destructive operations.

---

## Security Architecture

- **Sandboxed Renderer**: Runs with `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, and a strict Content-Security-Policy.
- **Sender-Verified, Path-Jailed IPC**: Every IPC request checks `isTrustedSender` and runtime argument bounds. The renderer never supplies raw filesystem paths—all file, Git, and terminal calls resolve relative to a registered `sessionId` via `realpathSync.native` symlink-escape checks.
- **SSRF-Protected Web Fetch**: Blocks private, loopback, link-local, and `.local` hosts and validates redirects before fetching.
- **Authenticated Localhost MCP Server**: Binds exclusively to `127.0.0.1` and requires a timing-safe random bearer token per request.

---

## Contributing & License

Contributions are welcome—see [CONTRIBUTING.md](./CONTRIBUTING.md) and our [Code of Conduct](./CODE_OF_CONDUCT.md). Security issues can be reported privately per [SECURITY.md](./SECURITY.md).

Released under the [MIT License](./LICENSE).
