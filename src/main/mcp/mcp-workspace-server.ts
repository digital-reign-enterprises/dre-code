// DRE Code's incoming localhost MCP Workspace Server.
// Lets any external AI client (Claude Desktop, ChatGPT, Cursor, Windsurf, etc.)
// execute workspace tools inside a bound DRE Code session/worktree while streaming
// every action into the live Transcript and gating risky calls on PermissionDock.

import { timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { McpConfigSnippet, McpWorkspaceServerStatus } from '@shared/types'
import type { SessionManager } from '../agent/session-manager'
import type { GitService } from '../services/git'
import type { SettingsStore } from '../settings'

function resolveBridgeScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  // Dev/build layout: out/main -> ../../scripts/mcp-stdio-bridge.mjs
  const candidate = resolve(here, '..', '..', 'scripts', 'mcp-stdio-bridge.mjs').replace(
    /app\.asar([\\/])/,
    'app.asar.unpacked$1'
  )
  return candidate
}

function safeTokenEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export class McpWorkspaceServer extends EventEmitter<{ change: [McpWorkspaceServerStatus] }> {
  private httpServer: Server | null = null
  private port: number | null = null
  private activeConnections = 0
  private lastError: string | null = null
  private activeSessionGetter: () => string | null = () => null
  private readonly bridgeScriptPath = resolveBridgeScriptPath()

  constructor(
    private readonly settings: SettingsStore,
    private readonly sessions: SessionManager,
    private readonly git: GitService
  ) {
    super()
  }

  setActiveSessionGetter(fn: () => string | null): void {
    this.activeSessionGetter = fn
  }

  status(): McpWorkspaceServerStatus {
    const enabled = this.settings.get().mcpWorkspaceServerEnabled
    const running = this.httpServer !== null && this.port !== null
    return {
      enabled,
      running,
      port: this.port,
      url: running ? `http://127.0.0.1:${this.port}/mcp` : null,
      bridgeScriptPath: this.bridgeScriptPath,
      activeConnections: this.activeConnections,
      error: this.lastError
    }
  }

  snippet(sessionId: string | null): McpConfigSnippet {
    const st = this.status()
    const token = this.settings.mcpServerToken()
    const session = sessionId ? this.sessions.list().find((s) => s.id === sessionId) ?? null : null
    const targetLabel = session ? `Session "${session.title}" (${session.cwd})` : 'Currently active DRE Code session'

    const baseUrl = st.url ?? 'http://127.0.0.1:<PORT>/mcp'
    const endpointUrl = session ? `${baseUrl}?sessionId=${encodeURIComponent(session.id)}` : baseUrl
    const nodeCmd = process.platform === 'win32' ? 'node.exe' : 'node'
    const bridgePath = existsSync(this.bridgeScriptPath)
      ? this.bridgeScriptPath
      : join(process.cwd(), 'scripts', 'mcp-stdio-bridge.mjs')

    const stdioConfig = {
      mcpServers: {
        'dre-code': {
          command: nodeCmd,
          args: [bridgePath],
          env: {
            DRE_MCP_URL: endpointUrl,
            DRE_MCP_TOKEN: token
          }
        }
      }
    }

    const httpConfig = {
      mcpServers: {
        'dre-code': {
          type: 'http',
          url: endpointUrl,
          headers: {
            Authorization: `Bearer ${token}`
          }
        }
      }
    }

    return {
      targetLabel,
      httpUrl: st.running ? endpointUrl : null,
      stdioConfigJson: JSON.stringify(stdioConfig, null, 2),
      httpConfigJson: JSON.stringify(httpConfig, null, 2)
    }
  }

  async sync(): Promise<void> {
    const cfg = this.settings.get()
    if (!cfg.mcpWorkspaceServerEnabled) {
      await this.stop()
      return
    }
    const wantedPort = cfg.mcpWorkspaceServerPort
    if (this.httpServer && (wantedPort === 0 || wantedPort === this.port)) {
      return
    }
    await this.stop()
    await this.start(wantedPort)
  }

  private async start(requestedPort: number): Promise<void> {
    this.lastError = null
    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res)
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(requestedPort, '127.0.0.1', () => {
          server.removeListener('error', rejectListen)
          resolveListen()
        })
      })
      const addr = server.address()
      this.port = typeof addr === 'object' && addr ? addr.port : requestedPort
      this.httpServer = server
      this.emit('change', this.status())
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.httpServer = null
      this.port = null
      try {
        server.close()
      } catch {
        // ignore
      }
      this.emit('change', this.status())
    }
  }

  async stop(): Promise<void> {
    const srv = this.httpServer
    this.httpServer = null
    this.port = null
    if (srv) {
      await new Promise<void>((done) => srv.close(() => done()))
    }
    this.emit('change', this.status())
  }

  private resolveTargetSessionId(url: URL): string {
    const explicit = url.searchParams.get('sessionId')?.trim()
    if (explicit) {
      // Validates that the session exists.
      this.sessions.cwdOf(explicit)
      return explicit
    }
    const active = this.activeSessionGetter()
    if (active) {
      try {
        this.sessions.cwdOf(active)
        return active
      } catch {
        // fall through
      }
    }
    const latest = this.sessions.list().find((s) => !s.archived)
    if (latest) return latest.id
    throw new Error('No open session in DRE Code. Create or select a project session in DRE Code first.')
  }

  private createRequestMcpServer(url: URL, actorLabel: string): McpServer {
    const mcp = new McpServer(
      { name: 'dre-code-workspace', version: '0.2.0' },
      { capabilities: { tools: {} } }
    )

    const runGated = async (toolName: string, input: Record<string, unknown>, signal: AbortSignal) => {
      const sessionId = this.resolveTargetSessionId(url)
      const res = await this.sessions.executeExternalToolCall({
        sessionId,
        toolName,
        input,
        actor: actorLabel,
        signal
      })
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: res.text }
      ]
      if (res.images && res.images.length > 0) {
        for (const img of res.images) {
          content.push({ type: 'image', data: img.dataBase64, mimeType: img.mediaType })
        }
      }
      return {
        content,
        isError: Boolean(res.isError)
      }
    }

    mcp.registerTool(
      'read_file',
      {
        description: 'Read a file inside the bound DRE Code session workspace.',
        inputSchema: {
          file_path: z.string().describe('Relative path to the file inside the workspace.'),
          offset: z.number().int().min(1).optional(),
          limit: z.number().int().min(1).max(2000).optional()
        }
      },
      async (args, extra) => runGated('Read', args, extra.signal)
    )

    mcp.registerTool(
      'write_file',
      {
        description: 'Create or overwrite a file in the DRE Code workspace (subject to user approval rules).',
        inputSchema: {
          file_path: z.string().describe('Relative path to the file inside the workspace.'),
          content: z.string().describe('Full text content to write.')
        }
      },
      async (args, extra) => runGated('Write', args, extra.signal)
    )

    mcp.registerTool(
      'edit_file',
      {
        description: 'Replace an exact text snippet in a workspace file (shows live diff in DRE Code).',
        inputSchema: {
          file_path: z.string(),
          old_string: z.string(),
          new_string: z.string(),
          replace_all: z.boolean().optional()
        }
      },
      async (args, extra) => runGated('Edit', args, extra.signal)
    )

    mcp.registerTool(
      'glob',
      {
        description: 'Find workspace files matching a glob pattern.',
        inputSchema: {
          pattern: z.string(),
          path: z.string().optional()
        }
      },
      async (args, extra) => runGated('Glob', args, extra.signal)
    )

    mcp.registerTool(
      'grep',
      {
        description: 'Search workspace file contents with a regular expression.',
        inputSchema: {
          pattern: z.string(),
          path: z.string().optional(),
          glob: z.string().optional(),
          ignore_case: z.boolean().optional()
        }
      },
      async (args, extra) => runGated('Grep', args, extra.signal)
    )

    mcp.registerTool(
      'run_command',
      {
        description: 'Run a shell command in the session folder (gated by DRE Code PermissionDock).',
        inputSchema: {
          command: z.string(),
          description: z.string().optional(),
          timeout_ms: z.number().int().min(1000).max(600_000).optional()
        }
      },
      async (args, extra) => runGated('Shell', args, extra.signal)
    )

    mcp.registerTool(
      'git_status',
      {
        description: 'Return current git branch and modified/untracked file status for the session workspace.',
        inputSchema: {}
      },
      async () => {
        const sessionId = this.resolveTargetSessionId(url)
        const status = await this.git.status(this.sessions.cwdOf(sessionId))
        return { content: [{ type: 'text' as const, text: JSON.stringify(status, null, 2) }] }
      }
    )

    mcp.registerTool(
      'git_diff',
      {
        description: 'Return unified diff hunks for a changed file in the session workspace.',
        inputSchema: {
          path: z.string().describe('Path relative to repository root.')
        }
      },
      async (args) => {
        const sessionId = this.resolveTargetSessionId(url)
        const diff = await this.git.fileDiff(this.sessions.cwdOf(sessionId), args.path)
        return { content: [{ type: 'text' as const, text: JSON.stringify(diff, null, 2) }] }
      }
    )

    mcp.registerTool(
      'todo_write',
      {
        description: 'Update the task checklist displayed in DRE Code\'s Tasks pane.',
        inputSchema: {
          todos: z.array(
            z.object({
              content: z.string(),
              status: z.enum(['pending', 'in_progress', 'completed']),
              activeForm: z.string().optional()
            })
          )
        }
      },
      async (args, extra) => runGated('TodoWrite', args, extra.signal)
    )

    mcp.registerTool(
      'web_search',
      {
        description: 'Search the live web and return titles, URLs, and summary snippets.',
        inputSchema: {
          query: z.string().describe('Search query string.')
        }
      },
      async (args, extra) => runGated('WebSearch', args, extra.signal)
    )

    mcp.registerTool(
      'web_fetch',
      {
        description: 'Fetch a public http:// or https:// web page or API endpoint and return readable text.',
        inputSchema: {
          url: z.string().describe('Public http:// or https:// URL.'),
          prompt: z.string().optional()
        }
      },
      async (args, extra) => runGated('WebFetch', args, extra.signal)
    )

    mcp.registerTool(
      'ask_user',
      {
        description: 'Display an interactive multiple-choice question card in DRE Code and return the user\'s answer.',
        inputSchema: {
          question: z.string(),
          header: z.string().optional(),
          options: z
            .array(
              z.object({
                label: z.string(),
                description: z.string().optional()
              })
            )
            .min(2)
            .optional()
        }
      },
      async (args, extra) =>
        runGated(
          'AskUserQuestion',
          {
            questions: [
              {
                question: args.question,
                ...(args.header ? { header: args.header } : {}),
                ...(args.options ? { options: args.options } : {})
              }
            ]
          },
          extra.signal
        )
    )

    mcp.registerTool(
      'browser_list_tabs',
      {
        description: 'List open tabs in the connected Chrome browser.',
        inputSchema: {
          windowId: z.number().int().optional()
        }
      },
      async (args, extra) => runGated('BrowserListTabs', args, extra.signal)
    )

    mcp.registerTool(
      'browser_navigate',
      {
        description: 'Navigate a Chrome tab to an http:// or https:// URL or trigger back/forward/reload.',
        inputSchema: {
          tabId: z.number().int().optional(),
          url: z.string().optional(),
          action: z.enum(['back', 'forward', 'reload']).optional(),
          waitUntilLoad: z.boolean().optional()
        }
      },
      async (args, extra) => runGated('BrowserNavigate', args, extra.signal)
    )

    mcp.registerTool(
      'browser_read_page',
      {
        description: 'Read title, URL, visible text, and numbered interactive refs (e1, e2, ...) from a Chrome tab.',
        inputSchema: {
          tabId: z.number().int().optional(),
          selector: z.string().optional(),
          maxChars: z.number().int().min(200).max(50000).optional(),
          includeHidden: z.boolean().optional()
        }
      },
      async (args, extra) => runGated('BrowserReadPage', args, extra.signal)
    )

    mcp.registerTool(
      'browser_screenshot',
      {
        description: 'Capture a screenshot of the active or specified Chrome tab.',
        inputSchema: {
          tabId: z.number().int().optional(),
          format: z.enum(['jpeg', 'png']).optional(),
          quality: z.number().int().min(10).max(100).optional(),
          maxWidth: z.number().int().min(320).max(2560).optional()
        }
      },
      async (args, extra) => runGated('BrowserScreenshot', args, extra.signal)
    )

    mcp.registerTool(
      'browser_click',
      {
        description: 'Click an element in a Chrome tab by ref, selector, visible text, or coordinates.',
        inputSchema: {
          tabId: z.number().int().optional(),
          ref: z.string().optional(),
          selector: z.string().optional(),
          text: z.string().optional(),
          x: z.number().optional(),
          y: z.number().optional(),
          doubleClick: z.boolean().optional()
        }
      },
      async (args, extra) => runGated('BrowserClick', args, extra.signal)
    )

    mcp.registerTool(
      'browser_type',
      {
        description: 'Type text into an input or select an option in a Chrome tab.',
        inputSchema: {
          tabId: z.number().int().optional(),
          ref: z.string().optional(),
          selector: z.string().optional(),
          text: z.string(),
          clear: z.boolean().optional(),
          pressEnter: z.boolean().optional(),
          selectOption: z.string().optional()
        }
      },
      async (args, extra) => runGated('BrowserType', args, extra.signal)
    )

    mcp.registerTool(
      'browser_console_logs',
      {
        description: 'Read buffered console logs and failed network requests from a Chrome tab.',
        inputSchema: {
          tabId: z.number().int().optional(),
          level: z.enum(['all', 'error', 'warn', 'log', 'network']).optional(),
          clear: z.boolean().optional()
        }
      },
      async (args, extra) => runGated('BrowserConsoleLogs', args, extra.signal)
    )

    return mcp
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/'
    const url = new URL(rawUrl, `http://127.0.0.1:${this.port ?? 0}`)
    if (url.pathname !== '/mcp') {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
      return
    }

    // Authenticate bearer token or ?token= query parameter.
    const expected = this.settings.mcpServerToken()
    const authHeader = req.headers.authorization ?? ''
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : ''
    const queryToken = url.searchParams.get('token')?.trim() ?? ''
    const provided = bearer || queryToken

    if (!provided || !safeTokenEquals(expected, provided)) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized: invalid or missing DRE Code MCP token.' }))
      return
    }

    this.activeConnections += 1
    this.emit('change', this.status())

    const actor = String(req.headers['x-mcp-client'] || 'External MCP').slice(0, 48)
    const mcp = this.createRequestMcpServer(url, actor)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })

    res.on('close', () => {
      this.activeConnections = Math.max(0, this.activeConnections - 1)
      void transport.close().catch(() => {})
      void mcp.close().catch(() => {})
      this.emit('change', this.status())
    })

    try {
      await mcp.connect(transport)
      await transport.handleRequest(req, res)
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }))
      }
    }
  }
}
