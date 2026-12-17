// Connects to user-configured external MCP servers (`stdio` and `Streamable HTTP`)
// so DRE Code's native multi-provider engine can discover and call 3rd-party MCP tools.

import { EventEmitter } from 'node:events'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { McpClientServerConfig, McpClientStatus } from '@shared/types'
import type { WorkspaceToolResult } from '../tools/types'

export interface DiscoveredMcpTool {
  /** Namespaced tool id `mcp__<server>__<tool>`. */
  fullName: string
  serverId: string
  serverName: string
  toolName: string
  description: string
  inputSchema: Record<string, unknown>
  execute(args: Record<string, unknown>, signal: AbortSignal): Promise<WorkspaceToolResult>
}

interface LiveClient {
  config: McpClientServerConfig
  status: McpClientStatus
  client: Client | null
  tools: DiscoveredMcpTool[]
}

function safeSlug(name: string): string {
  return name.trim().replace(/[^A-Za-z0-9_-]/g, '_') || 'server'
}

export class McpClientManager extends EventEmitter<{ change: [McpClientStatus[]] }> {
  private readonly clients = new Map<string, LiveClient>()
  private syncing: Promise<void> = Promise.resolve()

  statuses(): McpClientStatus[] {
    return [...this.clients.values()].map((c) => c.status)
  }

  discoveredTools(): DiscoveredMcpTool[] {
    const out: DiscoveredMcpTool[] = []
    for (const live of this.clients.values()) {
      if (live.status.status === 'connected') out.push(...live.tools)
    }
    return out
  }

  sync(configs: readonly McpClientServerConfig[]): Promise<void> {
    this.syncing = this.syncing.then(() => this.applyConfigs(configs)).catch(() => {})
    return this.syncing
  }

  async reconnectAll(configs: readonly McpClientServerConfig[]): Promise<McpClientStatus[]> {
    await this.dispose()
    await this.sync(configs)
    return this.statuses()
  }

  async dispose(): Promise<void> {
    const closing = [...this.clients.values()].map(async (live) => {
      try {
        await live.client?.close()
      } catch {
        // ignore close errors
      }
    })
    this.clients.clear()
    await Promise.all(closing)
    this.emit('change', [])
  }

  private async applyConfigs(configs: readonly McpClientServerConfig[]): Promise<void> {
    const nextIds = new Set(configs.map((c) => c.id))
    for (const [id, live] of [...this.clients.entries()]) {
      const incoming = configs.find((c) => c.id === id)
      if (!nextIds.has(id) || JSON.stringify(incoming) !== JSON.stringify(live.config)) {
        try {
          await live.client?.close()
        } catch {
          // ignore
        }
        this.clients.delete(id)
      }
    }

    await Promise.all(
      configs.map(async (config) => {
        if (this.clients.has(config.id)) return
        if (!config.enabled) {
          this.clients.set(config.id, {
            config,
            status: { id: config.id, name: config.name, status: 'disabled', toolCount: 0 },
            client: null,
            tools: []
          })
          return
        }

        const live: LiveClient = {
          config,
          status: { id: config.id, name: config.name, status: 'connecting', toolCount: 0 },
          client: null,
          tools: []
        }
        this.clients.set(config.id, live)
        this.emit('change', this.statuses())

        try {
          const client = new Client({ name: 'dre-code', version: '0.2.0' }, { capabilities: {} })
          const transport =
            config.transport === 'stdio'
              ? new StdioClientTransport({
                  command: config.command ?? '',
                  args: config.args ?? [],
                  ...(config.env ? { env: { ...(process.env as Record<string, string>), ...config.env } } : {}),
                  stderr: 'ignore'
                })
              : new StreamableHTTPClientTransport(new URL(config.url ?? 'http://127.0.0.1'), {
                  ...(config.headers ? { requestInit: { headers: config.headers } } : {})
                })

          await client.connect(transport)
          const listed = await client.listTools()
          const serverSlug = safeSlug(config.name)

          const tools: DiscoveredMcpTool[] = (listed.tools ?? []).map((t) => {
            const schemaObj =
              t.inputSchema && typeof t.inputSchema === 'object'
                ? (t.inputSchema as Record<string, unknown>)
                : { type: 'object', properties: {} }
            return {
              fullName: `mcp__${serverSlug}__${safeSlug(t.name)}`,
              serverId: config.id,
              serverName: config.name,
              toolName: t.name,
              description: t.description ?? `MCP tool ${t.name} from ${config.name}`,
              inputSchema: schemaObj,
              execute: async (args, signal) => {
                const res = await client.callTool({ name: t.name, arguments: args }, undefined, { signal })
                const content = Array.isArray(res.content) ? res.content : []
                const texts: string[] = []
                const images: { mediaType: string; dataBase64: string }[] = []
                for (const block of content) {
                  if (!block || typeof block !== 'object') continue
                  const b = block as Record<string, unknown>
                  if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
                  else if (b.type === 'image' && typeof b.data === 'string' && typeof b.mimeType === 'string') {
                    images.push({ mediaType: b.mimeType, dataBase64: b.data })
                  } else {
                    texts.push(JSON.stringify(block))
                  }
                }
                return {
                  text: texts.join('\n') || '(completed with no text output)',
                  isError: res.isError === true,
                  structured: res.structuredContent,
                  ...(images.length > 0 ? { images } : {})
                }
              }
            }
          })

          live.client = client
          live.tools = tools
          live.status = {
            id: config.id,
            name: config.name,
            status: 'connected',
            toolCount: tools.length
          }
        } catch (err) {
          live.status = {
            id: config.id,
            name: config.name,
            status: 'error',
            toolCount: 0,
            error: err instanceof Error ? err.message : String(err)
          }
        }
      })
    )

    this.emit('change', this.statuses())
  }
}
