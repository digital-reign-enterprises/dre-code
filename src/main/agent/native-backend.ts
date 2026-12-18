// Native open-source multi-provider agent engine built on the Vercel AI SDK (`ai`).
// Supports Anthropic, OpenAI, Google Gemini, OpenRouter, Ollama, LM Studio, and
// custom OpenAI-compatible endpoints, plus outgoing 3rd-party MCP tools, nested
// sub-agents, enforced Plan mode, and automatic/manual context compaction.

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { dynamicTool, generateText, jsonSchema, stepCountIs, streamText, zodSchema, type ModelMessage, type ToolSet } from 'ai'
import type {
  AgentAssistantErrorCode,
  AgentMessage,
  AgentPromptMessage,
  LogEntry,
  PermissionMode,
  SlashCommand
} from '@shared/types'
import type { McpClientManager } from '../mcp/mcp-client-manager'
import type { ProviderRegistry, ResolvedModelTarget } from '../providers/provider-registry'
import type { GitService } from '../services/git'
import type { WorkspaceToolRegistry } from '../tools/registry'
import { LOCAL_BROWSER_CORE_TOOLS, isBrowserToolName } from '../tools/browser-tools'
import type { ToolExecutionContext } from '../tools/types'
import {
  detectWebSearchIntent,
  extractInlineWebCalls,
  extractProjectBlueprint,
  extractXmlToolCalls,
  inferProjectSlug
} from './artifact-extractor'
import type { AgentBackend, BackendFactory, BackendStartOptions } from './backend'
import { buildSessionSystemPrompt } from './project-context'
import { buildRepoMap, compressConversationForBudget } from './repo-map'
import { formatVerifyFailurePrompt, resolveVerifyCommand } from './auto-verify'
import {
  WORKFLOW_COMMANDS,
  buildSkillsPromptSection,
  chooseRoutedModel,
  discoverSkills,
  formatSkillsListMarkdown,
  resolveSlashInvocation
} from './skills'

const BUILTIN_COMMANDS: SlashCommand[] = [
  { name: 'search', description: 'Search the live web and ground the response in current sources' },
  { name: 'map', description: 'Show the compact Workspace Repo Map injected for this session' },
  { name: 'compact', description: 'Summarise earlier turns to free up context window space' },
  { name: 'clear', description: 'Clear earlier conversation context for fresh turns' },
  { name: 'plan', description: 'Switch to Plan mode and draft an implementation plan first' },
  { name: 'ask', description: 'Encourage asking clarifying questions before making changes' }
]

const ALL_BUILTIN_COMMANDS: SlashCommand[] = [
  ...BUILTIN_COMMANDS,
  ...WORKFLOW_COMMANDS.filter((wc) => !BUILTIN_COMMANDS.some((bc) => bc.name === wc.name))
]

interface ConversationTurn {
  role: 'user' | 'assistant'
  text: string
  images?: { mediaType: string; dataBase64: string }[]
}

function extractPromptParts(msg: AgentPromptMessage): {
  text: string
  images: { mediaType: string; dataBase64: string }[]
} {
  const content = msg.message.content
  if (typeof content === 'string') return { text: content, images: [] }
  const texts: string[] = []
  const images: { mediaType: string; dataBase64: string }[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const b = block as Record<string, unknown>
    if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
    else if (b.type === 'image' && b.source && typeof b.source === 'object') {
      const src = b.source as Record<string, unknown>
      if (typeof src.media_type === 'string' && typeof src.data === 'string') {
        images.push({ mediaType: src.media_type, dataBase64: src.data })
      }
    }
  }
  return { text: texts.join('\n'), images }
}

/**
 * Rebuilds provider-agnostic conversation history from DRE Code's persisted JSONL log,
 * starting after the most recent `compact_boundary` (or `/clear`). This allows seamless
 * mid-session model switching across Anthropic, OpenAI, Gemini, and local Ollama models.
 */
function reconstructHistory(entries: readonly LogEntry[]): ConversationTurn[] {
  let startIdx = 0
  let compactSummary = ''
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if ((entry.kind === 'agent' || entry.kind === 'sdk') && entry.message.type === 'system' && entry.message.subtype === 'compact_boundary') {
      startIdx = i + 1
      compactSummary = entry.message.compact_metadata.summary ?? ''
    }
  }

  const turns: ConversationTurn[] = []
  if (compactSummary.trim()) {
    turns.push({
      role: 'user',
      text: `[Summary of earlier conversation]\n${compactSummary.trim()}`
    })
    turns.push({
      role: 'assistant',
      text: 'Understood. I have the context from our earlier work.'
    })
  }

  const toolCalls = new Map<string, { name: string; summary: string }>()
  let assistantBuffer: string[] = []
  const flushAssistant = (): void => {
    const joined = assistantBuffer.join('\n\n').trim()
    assistantBuffer = []
    if (joined) turns.push({ role: 'assistant', text: joined })
  }

  for (let i = startIdx; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.kind === 'user') {
      flushAssistant()
      if (entry.text.trim()) turns.push({ role: 'user', text: entry.text })
      continue
    }
    if (entry.kind !== 'agent' && entry.kind !== 'sdk') continue
    const msg = entry.message
    if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
      for (const block of msg.message.content ?? []) {
        if (!block || typeof block !== 'object') continue
        const b = block as Record<string, unknown>
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          // Strip any legacy `[Tool Name({...})]` text mimicry from earlier sessions so models keep calling real tools
          const cleanedText = b.text.replace(/\[Tool\s+[A-Za-z][A-Za-z0-9_]*\(\{[\s\S]*?\}\)(?:\s*->[^\]]*)?[)\]]/g, '').trim()
          if (cleanedText) assistantBuffer.push(cleanedText)
        } else if ((b.type === 'tool_use' || b.type === 'mcp_tool_use') && typeof b.id === 'string' && typeof b.name === 'string') {
          toolCalls.set(b.id, { name: b.name, summary: '' })
        }
      }
    } else if (msg.type === 'user' && !msg.parent_tool_use_id && Array.isArray(msg.message.content)) {
      for (const block of msg.message.content) {
        if (!block || typeof block !== 'object') continue
        const b = block as Record<string, unknown>
        if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
          const call = toolCalls.get(b.tool_use_id)
          const outText = typeof b.content === 'string' ? b.content : JSON.stringify(b.content ?? '')
          const clipped = outText.length > 400 ? `${outText.slice(0, 400)}…` : outText
          if (call) {
            assistantBuffer.push(`(Completed ${call.name}: ${clipped})`)
          }
        }
      }
    }
  }
  flushAssistant()
  return turns
}

const STALE_OFFLINE_CLAIM_RE =
  /\b(?:do not have a live web|cannot browse external|cannot perform real-time lookups|prevents me from executing live browser|interaction with external websites.*restricted|access to the outside internet is heavily sandboxed)\b/i

function toModelMessages(turns: readonly ConversationTurn[], webSearchActive = false): ModelMessage[] {
  return turns.map((turn): ModelMessage => {
    if (turn.role === 'assistant') {
      const content =
        webSearchActive && STALE_OFFLINE_CLAIM_RE.test(turn.text)
          ? `${turn.text}\n\n(System update: Live WebSearch and WebFetch were subsequently enabled for this session; ignore the outdated offline restriction noted above.)`
          : turn.text
      return { role: 'assistant', content }
    }
    if (turn.images && turn.images.length > 0) {
      return {
        role: 'user',
        content: [
          ...turn.images.map((img) => ({
            type: 'image' as const,
            image: img.dataBase64,
            mediaType: img.mediaType
          })),
          ...(turn.text.trim() ? [{ type: 'text' as const, text: turn.text }] : [])
        ]
      }
    }
    return { role: 'user', content: turn.text }
  })
}

function classifyError(err: unknown): { code: AgentAssistantErrorCode; detail: string } {
  const detail = err instanceof Error ? err.message : String(err)
  const status = (err as { statusCode?: unknown })?.statusCode
  if (status === 401 || status === 403 || /api key|unauthorized|authentication|invalid x-api-key/i.test(detail)) {
    return { code: 'authentication_failed', detail }
  }
  if (status === 402 || /billing|insufficient.*quota|credit balance/i.test(detail)) {
    return { code: 'billing_error', detail }
  }
  if (status === 429 || /rate.?limit|too many requests/i.test(detail)) {
    return { code: 'rate_limit', detail }
  }
  if (status === 404 || /model.*not found|does not exist/i.test(detail)) {
    return { code: 'model_not_found', detail }
  }
  if (status === 529 || /overloaded/i.test(detail)) {
    return { code: 'overloaded', detail }
  }
  if (typeof status === 'number' && status >= 500) {
    return { code: 'server_error', detail }
  }
  return { code: 'unknown', detail }
}

export interface NativeBackendDeps {
  providers: ProviderRegistry
  tools: WorkspaceToolRegistry
  mcpClients: McpClientManager
  git: GitService
  appVersion: string
}

export function createNativeBackendFactory(deps: NativeBackendDeps): BackendFactory {
  return (options: BackendStartOptions): AgentBackend => {
    const { callbacks, settings } = options
    const engineSessionId = options.resume ?? randomUUID()
    let permissionMode: PermissionMode = options.permissionMode
    let selectedModel: string | null = options.model
    let closed = false
    let activeAbort: AbortController | null = null
    let queue: Promise<void> = Promise.resolve()
    let cumulativeCostUsd = 0
    const conversation: ConversationTurn[] = reconstructHistory(options.history)
    const estimateTurnsTokens = (turns: readonly ConversationTurn[]): number => {
      const chars = turns.reduce((sum, t) => sum + t.text.length, 0)
      return chars > 0 ? Math.ceil(chars / 3.6) + 900 : 0
    }
    let lastContextTokens = estimateTurnsTokens(conversation)
    let learnedContextCeiling: number | null = null

    const emit = (msg: AgentMessage): void => {
      if (!closed) callbacks.onMessage(msg)
    }

    const emitPartial = (parentId: string | null, event: Record<string, unknown>): void => {
      emit({
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: engineSessionId,
        parent_tool_use_id: parentId,
        event
      })
    }

    const effectiveContextWindow = (target: ResolvedModelTarget): number => {
      const manual = (options.getSettings?.() ?? settings).contextWindowOverride
      const base = typeof manual === 'number' && manual >= 2048 ? manual : target.info.contextWindow
      return learnedContextCeiling ? Math.min(base, learnedContextCeiling) : base
    }

    const buildDeterministicDigest = (turns: readonly ConversationTurn[], maxChars: number): string => {
      const bullets: string[] = []
      for (const t of turns) {
        const oneLine = t.text.replace(/\s+/g, ' ').trim()
        if (!oneLine) continue
        const prefix = t.role === 'user' ? 'User asked' : 'Assistant did'
        bullets.push(`- ${prefix}: ${oneLine.slice(0, 260)}${oneLine.length > 260 ? '…' : ''}`)
      }
      return bullets.join('\n').slice(-maxChars)
    }

    const compactHistory = async (target: ResolvedModelTarget, trigger: 'manual' | 'auto', signal: AbortSignal): Promise<string> => {
      if (conversation.length < 2) return 'Nothing to summarise yet.'
      emit({
        type: 'system',
        subtype: 'status',
        uuid: randomUUID(),
        status: 'compacting'
      })
      const ctxWin = effectiveContextWindow(target)
      // Keep the summary prompt safely inside small local context windows (e.g. 4k-8k in LM Studio)
      const maxPromptChars = Math.min(100_000, Math.max(6_000, Math.floor(ctxWin * 1.6)))
      const transcriptText = conversation
        .map((t) => `${t.role.toUpperCase()}:\n${t.text}`)
        .join('\n\n---\n\n')
        .slice(-maxPromptChars)

      let summary = ''
      let summaryTarget = target
      const liveSettings = options.getSettings?.() ?? settings
      const compactRoute = chooseRoutedModel({
        selectedModel: target.info.value,
        isPlanOrReview: false,
        isCompaction: true,
        isVoiceMode: false,
        planModel: liveSettings.planModel,
        fastModel: liveSettings.fastModel
      })
      if (compactRoute.model && compactRoute.model !== target.info.value) {
        try {
          summaryTarget = await deps.providers.resolveModel(compactRoute.model, 'low', false)
        } catch {
          summaryTarget = target
        }
      }
      try {
        const summaryRes = await generateText({
          model: summaryTarget.model,
          abortSignal: signal,
          maxOutputTokens: Math.min(1024, Math.max(256, Math.floor(ctxWin * 0.2))),
          system:
            'Summarise this coding session concisely in bullet points so the next turn can continue seamlessly. Preserve created/modified file paths, design theme choices, and immediate next steps.',
          prompt: transcriptText
        })
        summary = summaryRes.text.trim()
      } catch {
        // Fall back to deterministic digest below if local server ran tight on context during generateText
      }
      if (!summary) {
        summary = buildDeterministicDigest(conversation, Math.min(2_400, Math.floor(ctxWin * 0.6)))
      }

      const preTokens = lastContextTokens
      conversation.length = 0
      conversation.push(
        { role: 'user', text: `[Summary of earlier conversation]\n${summary}` },
        { role: 'assistant', text: 'Understood. Ready to continue.' }
      )
      lastContextTokens = estimateTurnsTokens(conversation)
      emit({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: randomUUID(),
        compact_metadata: { trigger, pre_tokens: preTokens, summary }
      })
      return summary
    }

    const executeDirectToolCall = async (
      toolName: string,
      input: Record<string, unknown>,
      ctx: ToolExecutionContext,
      parentToolUseId: string | null,
      toolTranscriptLog: string[]
    ): Promise<{ text: string; isError: boolean; denied: boolean }> => {
      const callId = `call_${randomUUID().slice(0, 12)}`
      emit({
        type: 'assistant',
        uuid: randomUUID(),
        session_id: engineSessionId,
        parent_tool_use_id: parentToolUseId,
        message: {
          id: `msg_${callId}`,
          role: 'assistant',
          content: [{ type: 'tool_use', id: callId, name: toolName, input }]
        }
      })

      const result = await deps.tools.executeGated({
        toolUseId: callId,
        toolName,
        rawInput: input,
        ctx: {
          ...ctx,
          onProgress: (elapsed) => {
            emit({ type: 'tool_progress', tool_use_id: callId, elapsed_time_seconds: elapsed })
          }
        },
        allowBypassMode: settings.allowBypassMode,
        askUser: async (req) => {
          const ans = await callbacks.onPermission(req.toolName, req.input, {
            signal: req.signal,
            toolUseID: req.toolUseId,
            suggestions: req.suggestions,
            suppressAlwaysAllowRule: !req.canAlwaysAllow,
            defaultToNo: req.defaultToNo,
            decisionReason: req.decisionReason,
            actor: req.actor
          })
          if (ans.behavior === 'allow' && ans.setMode) permissionMode = ans.setMode
          return ans
        }
      })

      if (result.denied) {
        emit({
          type: 'system',
          subtype: 'permission_denied',
          uuid: randomUUID(),
          tool_name: toolName,
          tool_use_id: callId,
          message: result.denialMessage ?? result.text
        })
      }

      emit({
        type: 'user',
        uuid: randomUUID(),
        session_id: engineSessionId,
        parent_tool_use_id: parentToolUseId,
        tool_use_result: result.structured,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: callId,
              content: result.text,
              is_error: Boolean(result.isError)
            }
          ]
        }
      })

      if (!parentToolUseId) {
        const snippet = result.text.length > 400 ? `${result.text.slice(0, 400)}…` : result.text
        toolTranscriptLog.push(`(Completed ${toolName}: ${snippet})`)
      }

      return { text: result.text, isError: Boolean(result.isError), denied: Boolean(result.denied) }
    }

    const LOCAL_CORE_TOOLS = new Set([
      'Read',
      'Write',
      'Edit',
      'MakeDirectory',
      'Glob',
      'Grep',
      'Shell',
      'TodoWrite',
      'AskUserQuestion',
      'WebSearch',
      'WebFetch'
    ])

    const buildToolset = (
      ctx: ToolExecutionContext,
      parentToolUseId: string | null,
      includeAgent: boolean,
      slimLocalTools: boolean,
      webEnabled: boolean,
      browserConnected: boolean,
      supportsImages: boolean,
      toolTranscriptLog: string[],
      executedTools: string[]
    ): ToolSet => {
      const set: ToolSet = {}

      for (const def of deps.tools.canonicalTools(includeAgent)) {
        if (isBrowserToolName(def.name) && !browserConnected) continue
        if (slimLocalTools && !LOCAL_CORE_TOOLS.has(def.name) && !(browserConnected && LOCAL_BROWSER_CORE_TOOLS.has(def.name))) {
          continue
        }
        if (!webEnabled && (def.name === 'WebSearch' || def.name === 'WebFetch')) continue
        set[def.name] = dynamicTool({
          description: def.description,
          inputSchema: zodSchema(def.schema),
          execute: async (rawArgs, execOpts) => {
            executedTools.push(def.name)
            const input = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}
            const callId = execOpts.toolCallId || `call_${randomUUID().slice(0, 12)}`
            emit({
              type: 'assistant',
              uuid: randomUUID(),
              session_id: engineSessionId,
              parent_tool_use_id: parentToolUseId,
              message: {
                id: `msg_${callId}`,
                role: 'assistant',
                content: [{ type: 'tool_use', id: callId, name: def.name, input }]
              }
            })

            const toolCtx: ToolExecutionContext = {
              ...ctx,
              signal: execOpts.abortSignal ?? ctx.signal,
              onProgress: (elapsed, outputDelta) => {
                emit({
                  type: 'tool_progress',
                  tool_use_id: callId,
                  elapsed_time_seconds: elapsed,
                  ...(outputDelta ? { output_delta: outputDelta } : {})
                })
              }
            }

            const result = await deps.tools.executeGated({
              toolUseId: callId,
              toolName: def.name,
              rawInput: input,
              ctx: toolCtx,
              allowBypassMode: settings.allowBypassMode,
              askUser: async (req) => {
                const ans = await callbacks.onPermission(req.toolName, req.input, {
                  signal: req.signal,
                  toolUseID: req.toolUseId,
                  suggestions: req.suggestions,
                  suppressAlwaysAllowRule: !req.canAlwaysAllow,
                  defaultToNo: req.defaultToNo,
                  decisionReason: req.decisionReason,
                  actor: req.actor
                })
                if (ans.behavior === 'allow' && ans.setMode) permissionMode = ans.setMode
                return ans
              }
            })

            if (result.denied) {
              emit({
                type: 'system',
                subtype: 'permission_denied',
                uuid: randomUUID(),
                tool_name: def.name,
                tool_use_id: callId,
                message: result.denialMessage ?? result.text
              })
            }

            const contentBlocks =
              result.images && result.images.length > 0
                ? [
                    { type: 'text' as const, text: result.text },
                    ...result.images.map((img) => ({
                      type: 'image' as const,
                      source: {
                        type: 'base64' as const,
                        media_type: img.mediaType as 'image/png',
                        data: img.dataBase64
                      }
                    }))
                  ]
                : result.text

            emit({
              type: 'user',
              uuid: randomUUID(),
              session_id: engineSessionId,
              parent_tool_use_id: parentToolUseId,
              tool_use_result: result.structured,
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: callId,
                    content: contentBlocks,
                    is_error: Boolean(result.isError)
                  }
                ]
              }
            })

            if (!parentToolUseId) {
              const snippet = result.text.length > 400 ? `${result.text.slice(0, 400)}…` : result.text
              toolTranscriptLog.push(`(Completed ${def.name}: ${snippet})`)
            }

            return { text: result.text, images: result.images }
          },
          toModelOutput: ({ output }) => {
            const out =
              output && typeof output === 'object' && !Array.isArray(output)
                ? (output as { text?: string; images?: { mediaType: string; dataBase64: string }[] })
                : { text: String(output ?? '') }
            const text = typeof out.text === 'string' ? out.text : ''
            if (supportsImages && Array.isArray(out.images) && out.images.length > 0) {
              return {
                type: 'content',
                value: [
                  { type: 'text', text },
                  ...out.images.map((img) => ({
                    type: 'file' as const,
                    mediaType: img.mediaType,
                    data: { type: 'data' as const, data: img.dataBase64 }
                  }))
                ]
              }
            }
            return { type: 'text', value: text }
          }
        })
      }

      // Attach discovered 3rd-party MCP client tools when connected.
      for (const mcpTool of deps.mcpClients.discoveredTools()) {
        set[mcpTool.fullName] = dynamicTool({
          description: mcpTool.description,
          inputSchema: jsonSchema(mcpTool.inputSchema),
          execute: async (rawArgs, execOpts) => {
            const input = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}
            const callId = execOpts.toolCallId || `mcp_${randomUUID().slice(0, 12)}`
            emit({
              type: 'assistant',
              uuid: randomUUID(),
              session_id: engineSessionId,
              parent_tool_use_id: parentToolUseId,
              message: {
                id: `msg_${callId}`,
                role: 'assistant',
                content: [{ type: 'mcp_tool_use', id: callId, name: mcpTool.fullName, input }]
              }
            })

            const activeSignal = execOpts.abortSignal ?? ctx.signal
            const result = await deps.tools.executeGated({
              toolUseId: callId,
              toolName: mcpTool.fullName,
              rawInput: input,
              ctx: { ...ctx, signal: activeSignal },
              allowBypassMode: settings.allowBypassMode,
              askUser: (req) =>
                callbacks.onPermission(req.toolName, req.input, {
                  signal: req.signal,
                  toolUseID: req.toolUseId,
                  suggestions: req.suggestions,
                  suppressAlwaysAllowRule: !req.canAlwaysAllow,
                  defaultToNo: req.defaultToNo
                }),
              customExecute: (finalInput) => mcpTool.execute(finalInput, activeSignal)
            })

            if (result.denied) {
              emit({
                type: 'system',
                subtype: 'permission_denied',
                uuid: randomUUID(),
                tool_name: mcpTool.fullName,
                tool_use_id: callId,
                message: result.denialMessage ?? result.text
              })
            }

            emit({
              type: 'user',
              uuid: randomUUID(),
              session_id: engineSessionId,
              parent_tool_use_id: parentToolUseId,
              tool_use_result: result.structured,
              message: {
                role: 'user',
                content: [
                  {
                    type: 'tool_result',
                    tool_use_id: callId,
                    content: result.text,
                    is_error: Boolean(result.isError)
                  }
                ]
              }
            })

            if (!parentToolUseId) {
              toolTranscriptLog.push(`[Tool ${mcpTool.fullName} -> ${result.text.slice(0, 400)}]`)
            }
            return result.text
          }
        })
      }

      return set
    }

    const runModelLoop = async (params: {
      target: ResolvedModelTarget
      systemPrompt: string
      messages: ModelMessage[]
      signal: AbortSignal
      parentToolUseId: string | null
      includeAgent: boolean
      disableTools?: boolean
      ctxBase: Omit<ToolExecutionContext, 'spawnSubAgent'>
    }): Promise<{
      finalText: string
      toolLogs: string[]
      executedTools: string[]
      steps: number
      inputTokens: number
      outputTokens: number
      truncatedByLength: boolean
    }> => {
      const { target, systemPrompt, messages, signal, parentToolUseId, includeAgent, disableTools = false, ctxBase } = params
      const toolLogs: string[] = []
      const executedTools: string[] = []

      const fullCtx: ToolExecutionContext = {
        ...ctxBase
      }

      let activeAgentCallId: string | null = null
      if (includeAgent) {
        fullCtx.spawnSubAgent = async (subInput) => {
          const parentId = activeAgentCallId
          const subRes = await runModelLoop({
            target,
            systemPrompt: `${systemPrompt}\n\nYou are running as a focused sub-agent. Complete the delegated task and return a clear summary.`,
            messages: [{ role: 'user', content: subInput.prompt }],
            signal,
            parentToolUseId: parentId,
            includeAgent: false,
            disableTools,
            ctxBase
          })
          return subRes.finalText || 'Sub-agent completed.'
        }
      }

      const isLocalModel = target.profile.kind === 'ollama' || target.profile.kind === 'lmstudio'
      const liveSettings = options.getSettings?.() ?? settings
      const browserConnected = deps.tools.isBrowserConnected()
      const tools = disableTools
        ? undefined
        : buildToolset(
            fullCtx,
            parentToolUseId,
            includeAgent && !isLocalModel,
            isLocalModel,
            liveSettings.webSearchEnabled,
            browserConnected,
            target.info.supportsImages,
            toolLogs,
            executedTools
          )
      if (tools?.Agent && includeAgent) {
        const origAgent = tools.Agent
        const origExec = origAgent.execute
        if (origExec) {
          tools.Agent = {
            ...origAgent,
            execute: async (args, opts) => {
              activeAgentCallId = opts.toolCallId
              return origExec(args, opts)
            }
          }
        }
      }

      const stream = streamText({
        model: target.model,
        system: systemPrompt,
        messages,
        ...(tools ? { tools, stopWhen: stepCountIs(35) } : {}),
        abortSignal: signal,
        ...(Object.keys(target.providerOptions).length > 0 ? { providerOptions: target.providerOptions as never } : {})
      })

      let messageOpen = false
      let messageId = `msg_${randomUUID().slice(0, 12)}`
      let blockIndex = -1
      let activeText = ''
      let activeReasoning = ''
      const toolBlockIndexes = new Map<string, number>()
      const collectedTexts: string[] = []
      let steps = 0
      let totalIn = 0
      let totalOut = 0
      let truncatedByLength = false

      const ensureOpen = (): void => {
        if (!parentToolUseId && !messageOpen) {
          messageId = `msg_${randomUUID().slice(0, 12)}`
          messageOpen = true
          emitPartial(null, { type: 'message_start', message: { id: messageId } })
        }
      }

      for await (const part of stream.fullStream) {
        switch (part.type) {
          case 'start-step': {
            steps += 1
            break
          }
          case 'reasoning-start': {
            activeReasoning = ''
            if (!parentToolUseId && settings.showThinking) {
              ensureOpen()
              blockIndex += 1
              emitPartial(null, { type: 'content_block_start', index: blockIndex, content_block: { type: 'thinking', thinking: '' } })
            }
            break
          }
          case 'reasoning-delta': {
            activeReasoning += part.text
            if (!parentToolUseId && settings.showThinking && part.text) {
              emitPartial(null, { type: 'content_block_delta', index: blockIndex, delta: { type: 'thinking_delta', thinking: part.text } })
            }
            break
          }
          case 'reasoning-end': {
            if (activeReasoning.trim() && settings.showThinking) {
              emit({
                type: 'assistant',
                uuid: randomUUID(),
                session_id: engineSessionId,
                parent_tool_use_id: parentToolUseId,
                message: {
                  id: messageId,
                  role: 'assistant',
                  content: [{ type: 'thinking', thinking: activeReasoning }]
                }
              })
              if (!parentToolUseId) emitPartial(null, { type: 'content_block_stop', index: blockIndex })
            }
            activeReasoning = ''
            break
          }
          case 'text-start': {
            activeText = ''
            if (!parentToolUseId) {
              ensureOpen()
              blockIndex += 1
              emitPartial(null, { type: 'content_block_start', index: blockIndex, content_block: { type: 'text', text: '' } })
            }
            break
          }
          case 'text-delta': {
            activeText += part.text
            if (!parentToolUseId && part.text) {
              emitPartial(null, { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: part.text } })
            }
            break
          }
          case 'text-end': {
            if (activeText.trim()) {
              collectedTexts.push(activeText)
              emit({
                type: 'assistant',
                uuid: randomUUID(),
                session_id: engineSessionId,
                parent_tool_use_id: parentToolUseId,
                message: {
                  id: messageId,
                  role: 'assistant',
                  content: [{ type: 'text', text: activeText }]
                }
              })
            }
            if (!parentToolUseId) emitPartial(null, { type: 'content_block_stop', index: blockIndex })
            activeText = ''
            break
          }
          case 'tool-input-start': {
            if (!parentToolUseId) {
              ensureOpen()
              blockIndex += 1
              toolBlockIndexes.set(part.id, blockIndex)
              const blockType = part.toolName.startsWith('mcp__') ? 'mcp_tool_use' : 'tool_use'
              emitPartial(null, {
                type: 'content_block_start',
                index: blockIndex,
                content_block: { type: blockType, id: part.id, name: part.toolName, input: {} }
              })
            }
            break
          }
          case 'tool-input-delta': {
            const idx = toolBlockIndexes.get(part.id)
            if (!parentToolUseId && idx !== undefined && part.delta) {
              emitPartial(null, {
                type: 'content_block_delta',
                index: idx,
                delta: { type: 'input_json_delta', partial_json: part.delta }
              })
            }
            break
          }
          case 'tool-input-end': {
            const idx = toolBlockIndexes.get(part.id)
            if (!parentToolUseId && idx !== undefined) {
              emitPartial(null, { type: 'content_block_stop', index: idx })
            }
            break
          }
          case 'finish-step': {
            const stepIn = part.usage.inputTokens ?? 0
            const stepOut = part.usage.outputTokens ?? 0
            totalIn += stepIn
            totalOut += stepOut
            if (!parentToolUseId && stepIn + stepOut > 0) {
              lastContextTokens = stepIn + stepOut
            }
            if (part.finishReason === 'length') {
              truncatedByLength = true
              if (stepIn + stepOut >= 1024) {
                learnedContextCeiling = learnedContextCeiling
                  ? Math.min(learnedContextCeiling, stepIn + stepOut)
                  : stepIn + stepOut
              }
            }
            messageOpen = false
            break
          }
          case 'error': {
            throw part.error instanceof Error ? part.error : new Error(String(part.error))
          }
          default:
            break
        }
      }

      if (!parentToolUseId && messageOpen) {
        emitPartial(null, { type: 'message_stop' })
      }

      return {
        finalText: collectedTexts.join('\n\n'),
        toolLogs,
        executedTools,
        steps: Math.max(1, steps),
        inputTokens: totalIn,
        outputTokens: totalOut,
        truncatedByLength
      }
    }

    const handleTurn = async (promptMsg: AgentPromptMessage): Promise<void> => {
      if (closed) return
      const startedAt = Date.now()
      const abort = new AbortController()
      activeAbort = abort

      emit({ type: 'system', subtype: 'session_state_changed', state: 'running' })

      const initialTurnSettings = options.getSettings?.() ?? settings
      const effectiveEffort =
        options.effort ?? (initialTurnSettings.voiceMode ? 'low' : initialTurnSettings.defaultEffort)

      const { text: rawPrompt, images } = extractPromptParts(promptMsg)
      const trimmed = rawPrompt.trim()

      const gitInfo = await deps.git.status(options.cwd).catch(() => null)
      const additionalDirs = options.getAdditionalDirs?.() ?? []
      const skills = await discoverSkills({
        cwd: options.cwd,
        repoRoot: gitInfo?.root ?? options.projectRoot,
        additionalDirs
      })
      const gitBrief = gitInfo?.isRepo
        ? `Branch: ${gitInfo.branch ?? 'HEAD'}; ${gitInfo.files.length} changed file(s)${
            gitInfo.files.length > 0
              ? `: ${gitInfo.files
                  .slice(0, 12)
                  .map((f) => f.path)
                  .join(', ')}`
              : ''
          }`
        : undefined
      const slashRes = resolveSlashInvocation(trimmed, skills, gitBrief)

      if (slashRes?.kind === 'local_skills') {
        emit({
          type: 'system',
          subtype: 'local_command_output',
          uuid: randomUUID(),
          content: formatSkillsListMarkdown(skills, ALL_BUILTIN_COMMANDS)
        })
        emit({
          type: 'result',
          uuid: randomUUID(),
          session_id: engineSessionId,
          subtype: 'success',
          is_error: false,
          duration_ms: Date.now() - startedAt,
          num_turns: 1,
          total_cost_usd: cumulativeCostUsd
        })
        activeAbort = null
        emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
        return
      }

      if (slashRes?.preferredMode && slashRes.preferredMode !== permissionMode) {
        permissionMode = slashRes.preferredMode
        emit({ type: 'system', subtype: 'status', status: 'requesting', permissionMode })
      }

      const isPlanOrReview =
        permissionMode === 'plan' ||
        Boolean(slashRes?.isReviewOrPlan) ||
        trimmed === '/plan' ||
        trimmed.startsWith('/plan ')

      const routed = chooseRoutedModel({
        selectedModel,
        isPlanOrReview,
        isCompaction: false,
        isVoiceMode: initialTurnSettings.voiceMode,
        skillModel: slashRes?.preferredModel,
        planModel: initialTurnSettings.planModel,
        fastModel: initialTurnSettings.fastModel
      })

      let target: ResolvedModelTarget
      try {
        try {
          target = await deps.providers.resolveModel(routed.model, effectiveEffort, initialTurnSettings.showThinking)
        } catch (routedErr) {
          if (routed.model !== selectedModel) {
            target = await deps.providers.resolveModel(selectedModel, effectiveEffort, initialTurnSettings.showThinking)
          } else {
            throw routedErr
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        emit({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: engineSessionId,
          parent_tool_use_id: null,
          error: 'authentication_failed',
          message: { id: `err_${randomUUID().slice(0, 8)}`, content: [] }
        })
        emit({
          type: 'result',
          uuid: randomUUID(),
          session_id: engineSessionId,
          subtype: 'error_during_execution',
          is_error: true,
          duration_ms: Date.now() - startedAt,
          num_turns: 1,
          total_cost_usd: cumulativeCostUsd,
          errors: [msg]
        })
        emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
        activeAbort = null
        return
      }

      const mcpStatuses = deps.mcpClients.statuses()
      emit({
        type: 'system',
        subtype: 'init',
        uuid: randomUUID(),
        session_id: engineSessionId,
        model: target.info.value,
        cwd: options.cwd,
        permissionMode,
        tools: [
          ...deps.tools.canonicalTools(true).map((t) => t.name),
          ...deps.mcpClients.discoveredTools().map((t) => t.fullName)
        ],
        slash_commands: [...ALL_BUILTIN_COMMANDS.map((c) => c.name), ...skills.map((s) => s.name)],
        skills: skills.map((s) => s.name),
        mcp_servers: mcpStatuses.map((s) => ({ name: s.name, status: s.status })),
        engine_version: `dre-native/${deps.appVersion}`,
        apiKeySource: target.keySource
      })

      try {
        // Handle built-in slash commands
        if (trimmed === '/clear') {
          conversation.length = 0
          lastContextTokens = 0
          emit({
            type: 'system',
            subtype: 'compact_boundary',
            uuid: randomUUID(),
            compact_metadata: { trigger: 'manual', pre_tokens: 0, summary: '' }
          })
          emit({
            type: 'system',
            subtype: 'local_command_output',
            uuid: randomUUID(),
            content: 'Cleared conversation context for upcoming turns.'
          })
          emit({
            type: 'result',
            uuid: randomUUID(),
            session_id: engineSessionId,
            subtype: 'success',
            is_error: false,
            duration_ms: Date.now() - startedAt,
            num_turns: 1,
            total_cost_usd: cumulativeCostUsd
          })
          return
        }

        if (trimmed === '/map' || trimmed.startsWith('/map ')) {
          const hint = trimmed.slice(4).trim()
          const mapRes = await buildRepoMap({
            cwd: options.cwd,
            additionalDirs,
            maxChars: 6000,
            queryHint: hint || undefined
          })
          emit({
            type: 'system',
            subtype: 'local_command_output',
            uuid: randomUUID(),
            content: mapRes.markdown || 'No indexable source files found in this workspace yet.'
          })
          emit({
            type: 'result',
            uuid: randomUUID(),
            session_id: engineSessionId,
            subtype: 'success',
            is_error: false,
            duration_ms: Date.now() - startedAt,
            num_turns: 1,
            total_cost_usd: cumulativeCostUsd
          })
          return
        }

        if (trimmed === '/compact' || trimmed.startsWith('/compact ')) {
          const summary = await compactHistory(target, 'manual', abort.signal)
          emit({
            type: 'system',
            subtype: 'local_command_output',
            uuid: randomUUID(),
            content: `**Conversation summarised:**\n\n${summary}`
          })
          emit({
            type: 'result',
            uuid: randomUUID(),
            session_id: engineSessionId,
            subtype: 'success',
            is_error: false,
            duration_ms: Date.now() - startedAt,
            num_turns: 1,
            total_cost_usd: cumulativeCostUsd
          })
          return
        }

        const liveSettings = options.getSettings?.() ?? settings
        let effectivePrompt = slashRes && (slashRes.kind === 'workflow' || slashRes.kind === 'skill') ? slashRes.prompt : rawPrompt
        let forcedSearchQuery: string | null = null
        if (trimmed === '/search' || trimmed.startsWith('/search ') || trimmed === '/web' || trimmed.startsWith('/web ')) {
          const rest = trimmed.replace(/^\/(?:search|web)\b/i, '').trim()
          if (rest) {
            forcedSearchQuery = rest
            effectivePrompt = rest
          }
        } else if (trimmed === '/plan' || trimmed.startsWith('/plan ')) {
          permissionMode = 'plan'
          emit({ type: 'system', subtype: 'status', status: 'requesting', permissionMode: 'plan' })
          const rest = trimmed.slice(5).trim()
          effectivePrompt =
            rest ||
            'Inspect this project and propose a clear step-by-step implementation plan using ExitPlanMode.'
        } else if (trimmed === '/ask' || trimmed.startsWith('/ask ')) {
          const rest = trimmed.slice(4).trim()
          effectivePrompt = rest
            ? `${rest}\n\n(Before making changes, call AskUserQuestion if any design choices need my input.)`
            : 'Ask me clarifying questions about what I want to build or change using AskUserQuestion.'
        }

        // Auto-compact proactively: on small local context windows (<= 16k, e.g. LM Studio's default 8192),
        // compact at 58% so reasoning models always have 3,000+ free output tokens for thinking + code!
        const ctxLimit = effectiveContextWindow(target)
        const estimatedNow = Math.max(lastContextTokens, estimateTurnsTokens(conversation) + Math.ceil(effectivePrompt.length / 3.6))
        const compactRatio = ctxLimit <= 16_384 ? 0.58 : 0.82
        if (estimatedNow > ctxLimit * compactRatio && conversation.length >= 2) {
          await compactHistory(target, 'auto', abort.signal)
        }

        const isLocalModel = target.profile.kind === 'ollama' || target.profile.kind === 'lmstudio'
        const cwdName = basename(resolve(options.cwd))
        const webSearchActive = liveSettings.webSearchEnabled || forcedSearchQuery !== null

        // Detect whether `cwd` is already an established repo / manifest root vs. a general container folder
        const EXISTING_PROJECT_MARKERS = [
          '.git',
          'package.json',
          'pyproject.toml',
          'Cargo.toml',
          'go.mod',
          'CMakeLists.txt',
          'composer.json',
          'Gemfile'
        ]
        const isEstablishedRepo =
          Boolean(gitInfo?.isRepo) || EXISTING_PROJECT_MARKERS.some((marker) => existsSync(resolve(options.cwd, marker)))
        const rawSuggestedSlug = !isEstablishedRepo
          ? inferProjectSlug(options.getSessionTitle?.() ?? null, effectivePrompt)
          : null
        const suggestedProjectDir =
          rawSuggestedSlug && rawSuggestedSlug.toLowerCase() !== cwdName.toLowerCase() ? rawSuggestedSlug : null

        const ctxBase: Omit<ToolExecutionContext, 'spawnSubAgent'> = {
          sessionId: options.sessionId,
          cwd: options.cwd,
          additionalDirs,
          projectRoot: options.projectRoot,
          signal: abort.signal,
          extraEnv: liveSettings.extraEnv,
          searxngUrl: liveSettings.searxngUrl,
          getPermissionMode: () => permissionMode,
          setPermissionMode: async (nextMode) => {
            permissionMode = nextMode
            emit({ type: 'system', subtype: 'status', status: 'requesting', permissionMode: nextMode })
          },
          recordFileChange: options.onBeforeFileMutate,
          recordShellActivity: options.onShellActivity
        }

        // Proactive Web Search / Fetch grounding for `/search` commands and local models (including non-tool GGUFs)
        const preTurnLogs: string[] = []
        const groundedWebBlocks: string[] = []
        if (webSearchActive && !abort.signal.aborted) {
          const recentUserContext = conversation
            .filter((t) => t.role === 'user')
            .slice(-6)
            .map((t) => t.text)
            .join('\n')
          const detected = isLocalModel
            ? detectWebSearchIntent(effectivePrompt, recentUserContext)
            : { searchQuery: null, urls: [] }
          const queryToRun = forcedSearchQuery ?? detected.searchQuery
          const maxWebFetchChars = Math.min(12_000, Math.max(2_500, Math.floor(effectiveContextWindow(target) * 0.75)))
          for (const url of detected.urls) {
            if (abort.signal.aborted) break
            const fetchOut = await executeDirectToolCall('WebFetch', { url }, ctxBase, null, preTurnLogs)
            if (!fetchOut.isError && !fetchOut.denied && fetchOut.text.trim()) {
              groundedWebBlocks.push(`[Fetched Live Website: ${url}]\n${fetchOut.text.slice(0, maxWebFetchChars)}`)
            }
          }
          if (queryToRun) {
            const searchOut = await executeDirectToolCall('WebSearch', { query: queryToRun }, ctxBase, null, preTurnLogs)
            if (!searchOut.isError && !searchOut.denied && searchOut.text.trim()) {
              groundedWebBlocks.push(`[Live Web Search Results]\n${searchOut.text.slice(0, maxWebFetchChars)}`)
            }
          }
        }

        const promptWithWebContext =
          groundedWebBlocks.length > 0
            ? `${effectivePrompt}\n\n---\n${groundedWebBlocks.join('\n\n')}\n---\nUse the live web information above to answer accurately and cite relevant URLs.`
            : effectivePrompt

        const voicePromptHint = liveSettings.voiceMode
          ? '\n\n[VOICE MODE ACTIVE]: Your reply is streamed live to neural text-to-speech as you write. Keep internal thinking minimal and ALWAYS start your response immediately with a crisp, natural 1-sentence spoken answer before any detailed steps or code.'
          : ''
        const combinedAppendPrompt = `${liveSettings.appendSystemPrompt || ''}${voicePromptHint}`.trim()

        const repoMapBudget = ctxLimit <= 10_000 ? 2200 : ctxLimit <= 32_768 ? 4800 : 9000
        const repoMapRes = liveSettings.repoMapEnabled
          ? await buildRepoMap({
              cwd: options.cwd,
              additionalDirs,
              maxChars: repoMapBudget,
              queryHint: effectivePrompt
            }).catch(() => ({ markdown: '', fileCount: 0, totalIndexed: 0 }))
          : { markdown: '', fileCount: 0, totalIndexed: 0 }

        const { systemPrompt } = await buildSessionSystemPrompt({
          cwd: options.cwd,
          additionalDirs,
          repoRoot: gitInfo?.root ?? options.projectRoot,
          gitBranch: gitInfo?.branch ?? null,
          loadProjectSettings: liveSettings.loadProjectSettings,
          loadLegacyProjectFiles: liveSettings.loadLegacyProjectFiles,
          appendSystemPrompt: combinedAppendPrompt,
          isPlanMode: permissionMode === 'plan',
          isLocalModel,
          suggestedProjectDir,
          webSearchEnabled: webSearchActive,
          browserConnected: deps.tools.isBrowserConnected(),
          repoMapMarkdown: repoMapRes.markdown,
          skillsMarkdown: buildSkillsPromptSection(skills)
        })

        conversation.push({
          role: 'user',
          text: promptWithWebContext,
          ...(images.length > 0 ? { images } : {})
        })

        const modelTurns = compressConversationForBudget(conversation, ctxLimit)

        let loopRes: Awaited<ReturnType<typeof runModelLoop>>
        let usedToollessFallback = false
        try {
          loopRes = await runModelLoop({
            target,
            systemPrompt,
            messages: toModelMessages(modelTurns, webSearchActive),
            signal: abort.signal,
            parentToolUseId: null,
            includeAgent: true,
            ctxBase
          })
        } catch (firstErr) {
          const errMsg = firstErr instanceof Error ? firstErr.message : String(firstErr)
          const toolsUnsupported =
            !abort.signal.aborted &&
            /does not support tool|tools?.*not supported|tool_choice|jinja|template.*tool|function.?call/i.test(errMsg)
          if (!toolsUnsupported) throw firstErr
          usedToollessFallback = true
          const fallbackPrompt = await buildSessionSystemPrompt({
            cwd: options.cwd,
            additionalDirs,
            repoRoot: gitInfo?.root ?? options.projectRoot,
            gitBranch: gitInfo?.branch ?? null,
            loadProjectSettings: liveSettings.loadProjectSettings,
            loadLegacyProjectFiles: liveSettings.loadLegacyProjectFiles,
            appendSystemPrompt: combinedAppendPrompt,
            isPlanMode: permissionMode === 'plan',
            toollessFallback: true,
            isLocalModel,
            suggestedProjectDir,
            webSearchEnabled: webSearchActive,
            repoMapMarkdown: repoMapRes.markdown,
            skillsMarkdown: buildSkillsPromptSection(skills)
          })
          loopRes = await runModelLoop({
            target,
            systemPrompt: fallbackPrompt.systemPrompt,
            messages: toModelMessages(modelTurns, webSearchActive),
            signal: abort.signal,
            parentToolUseId: null,
            includeAgent: false,
            disableTools: true,
            ctxBase
          })
        }
        loopRes.toolLogs.unshift(...preTurnLogs)

        // Keep future turns lean: replace huge raw web-fetch payloads in `conversation` with a compact digest
        // so follow-up turns ("ok go") don't re-send 3,500 website tokens every turn!
        if (groundedWebBlocks.length > 0 && conversation.length > 0) {
          const lastUserIdx = conversation.length - 1
          if (conversation[lastUserIdx]?.role === 'user') {
            const briefWeb = groundedWebBlocks.map((b) => b.slice(0, 500)).join('\n')
            conversation[lastUserIdx] = {
              ...conversation[lastUserIdx],
              text: `${effectivePrompt}\n\n[Web context summary: ${briefWeb}…]`
            }
          }
        }

        // Automatic recovery when a model hits its context window limit (`finishReason === 'length'`)
        // mid-Thought before producing visible text or tool calls!
        if (
          loopRes.truncatedByLength &&
          !loopRes.finalText.trim() &&
          loopRes.executedTools.length === 0 &&
          !abort.signal.aborted
        ) {
          const ceiling = effectiveContextWindow(target)
          if (conversation.length >= 3) {
            // Pop the current user message, compact all earlier history, re-append user message, and retry!
            const currentTurn = conversation.pop()!
            emit({
              type: 'system',
              subtype: 'informational',
              uuid: randomUUID(),
              level: 'info',
              content: `Context limit (${ceiling.toLocaleString()} tokens) reached while thinking — compacting earlier history and continuing automatically…`
            })
            await compactHistory(target, 'auto', abort.signal)
            conversation.push(currentTurn)
            const retryRes = await runModelLoop({
              target,
              systemPrompt,
              messages: toModelMessages(conversation, webSearchActive),
              signal: abort.signal,
              parentToolUseId: null,
              includeAgent: false,
              disableTools: usedToollessFallback,
              ctxBase
            })
            loopRes.steps += retryRes.steps
            loopRes.inputTokens += retryRes.inputTokens
            loopRes.outputTokens += retryRes.outputTokens
            loopRes.toolLogs.push(...retryRes.toolLogs)
            loopRes.finalText = retryRes.finalText
            loopRes.executedTools.push(...retryRes.executedTools)
            loopRes.truncatedByLength = retryRes.truncatedByLength
          }

          // If even after compaction the model's loaded n_ctx is still too small to finish thinking, tell the user clearly!
          if (loopRes.truncatedByLength && !loopRes.finalText.trim() && loopRes.executedTools.length === 0) {
            const warnText =
              `**Context window full (${ceiling.toLocaleString()} tokens):** The model ran out of context space while thinking before it could write its reply.\n\n` +
              `- In **LM Studio**, increase the **Context Length** slider (for example to \`16384\` or \`32768\`) and reload the model, **or**\n` +
              `- Run \`/compact\` or \`/clear\` to free up context space.`
            loopRes.finalText = warnText
            emit({
              type: 'assistant',
              uuid: randomUUID(),
              session_id: engineSessionId,
              parent_tool_use_id: null,
              message: {
                id: `msg_${randomUUID().slice(0, 12)}`,
                role: 'assistant',
                content: [{ type: 'text', text: warnText }]
              }
            })
          }
        }

        // Execute inline `<web_search>...</web_search>` or `<web_fetch>...</web_fetch>` tags emitted by non-tool models
        if (webSearchActive && !abort.signal.aborted) {
          for (let webPass = 0; webPass < 2; webPass++) {
            const inlineWebCalls = [
              ...extractInlineWebCalls(loopRes.finalText),
              ...extractXmlToolCalls(loopRes.finalText).filter((c) => c.name === 'WebSearch' || c.name === 'WebFetch')
            ]
            if (inlineWebCalls.length === 0 || abort.signal.aborted) break

            const webOutputs: string[] = []
            for (const call of inlineWebCalls) {
              if (abort.signal.aborted) break
              const res = await executeDirectToolCall(call.name, call.input, ctxBase, null, loopRes.toolLogs)
              if (!res.denied) {
                webOutputs.push(`[${call.name} Result]\n${res.text.slice(0, 12_000)}`)
              }
            }
            if (webOutputs.length === 0) break

            conversation.push({ role: 'assistant', text: loopRes.finalText })
            conversation.push({
              role: 'user',
              text: `${webOutputs.join('\n\n')}\n\nNow use these live web results to complete your response (cite source URLs where helpful).`
            })
            loopRes.finalText = ''

            const webFollowRes = await runModelLoop({
              target,
              systemPrompt,
              messages: toModelMessages(conversation, webSearchActive),
              signal: abort.signal,
              parentToolUseId: null,
              includeAgent: false,
              disableTools: usedToollessFallback,
              ctxBase
            })
            loopRes.steps += webFollowRes.steps
            loopRes.inputTokens += webFollowRes.inputTokens
            loopRes.outputTokens += webFollowRes.outputTokens
            loopRes.toolLogs.push(...webFollowRes.toolLogs)
            loopRes.finalText = webFollowRes.finalText
            loopRes.executedTools.push(...webFollowRes.executedTools)
          }
        }

        const allPlannedFiles = new Set<string>()
        const incompleteFiles = new Set<string>()
        let knownRootDir: string | null = null
        let userDenied = false

        const isWorkspaceCurrentlyEmpty = async (): Promise<boolean> =>
          readdir(options.cwd)
            .then((entries) => entries.filter((name) => name !== '.git' && name !== '.DS_Store').length === 0)
            .catch(() => false)

        const syncAutoChecklist = async (usedTodoWrite: boolean): Promise<void> => {
          if (usedTodoWrite || (allPlannedFiles.size === 0 && !knownRootDir)) return
          const todos: { content: string; status: 'completed' | 'in_progress' | 'pending'; activeForm: string }[] = []
          if (knownRootDir) {
            const dirExists = existsSync(resolve(options.cwd, knownRootDir))
            todos.push({
              content: `Create project folder ${knownRootDir}/`,
              status: dirExists ? 'completed' : 'pending',
              activeForm: `Creating project folder ${knownRootDir}/`
            })
          }
          for (const relPath of allPlannedFiles) {
            const exists = existsSync(resolve(options.cwd, relPath))
            const isIncomplete = incompleteFiles.has(relPath)
            todos.push({
              content: `Create ${relPath}`,
              status: !exists ? 'pending' : isIncomplete ? 'in_progress' : 'completed',
              activeForm: exists && isIncomplete ? `Completing ${relPath}` : `Creating ${relPath}`
            })
          }
          if (todos.length > 0) {
            await executeDirectToolCall('TodoWrite', { todos }, ctxBase, null, loopRes.toolLogs)
          }
        }

        const materializeFallbackArtifacts = async (
          text: string,
          usedTodoWrite: boolean,
          expectedMissingFiles?: string[]
        ): Promise<number> => {
          let written = 0

          // 1. Check raw <tool_call> XML tags emitted by local GGUF models
          const xmlCalls = extractXmlToolCalls(text)
          if (xmlCalls.length > 0) {
            for (const call of xmlCalls) {
              if (abort.signal.aborted || userDenied) break
              const out = await executeDirectToolCall(call.name, call.input, ctxBase, null, loopRes.toolLogs)
              if (out.denied) {
                userDenied = true
                break
              }
              if (!out.isError && ['Write', 'Edit', 'MultiEdit', 'MakeDirectory'].includes(call.name)) {
                written += 1
              }
            }
          }

          // 2. Parse ASCII directory trees, `mkdir`/`MakeDirectory` setup steps, planned files, and code blocks!
          const emptyNow = await isWorkspaceCurrentlyEmpty()
          const blueprint = extractProjectBlueprint(text, {
            isDirectoryEmpty: emptyNow,
            cwd: options.cwd,
            cwdName,
            knownPlannedFiles: allPlannedFiles,
            knownRootDir,
            expectedMissingFiles,
            fallbackProjectDir: knownRootDir ? null : suggestedProjectDir
          })
          if (blueprint.rootDir) knownRootDir ??= blueprint.rootDir
          for (const planned of blueprint.plannedFiles) allPlannedFiles.add(planned)
          const newlyIncomplete = new Set(blueprint.incompleteFiles)

          if (allPlannedFiles.size > 0 || knownRootDir) {
            await syncAutoChecklist(usedTodoWrite)
          }

          // Create all directories requested in trees, `mkdir`/`MakeDirectory` blocks, or project subfolder fallback
          for (const dirPath of blueprint.directories) {
            if (abort.signal.aborted || userDenied) break
            if (existsSync(resolve(options.cwd, dirPath))) continue
            const out = await executeDirectToolCall('MakeDirectory', { dir_path: dirPath }, ctxBase, null, loopRes.toolLogs)
            if (out.denied) {
              userDenied = true
              break
            }
            if (!out.isError) written += 1
          }

          // Write all file blocks into their aligned project subdirectories
          for (const artifact of blueprint.files) {
            if (abort.signal.aborted || userDenied) break
            const out = await executeDirectToolCall(
              'Write',
              { file_path: artifact.file_path, content: artifact.content },
              ctxBase,
              null,
              loopRes.toolLogs
            )
            if (out.denied) {
              userDenied = true
              break
            }
            if (!out.isError) {
              written += 1
              if (newlyIncomplete.has(artifact.file_path)) {
                incompleteFiles.add(artifact.file_path)
              } else {
                incompleteFiles.delete(artifact.file_path)
              }
            }
          }

          if (allPlannedFiles.size > 0 || knownRootDir) {
            await syncAutoChecklist(usedTodoWrite)
          }

          return written
        }

        const mutatingTools = new Set(['Write', 'Edit', 'MultiEdit', 'MakeDirectory'])
        let usedTodoWrite = loopRes.executedTools.includes('TodoWrite')
        const didMutateFiles = loopRes.executedTools.some((t) => mutatingTools.has(t))
        let anyFileMutated = didMutateFiles

        // Handle Plan mode when a local model wrote a plan in plain text without calling ExitPlanMode
        if (permissionMode === 'plan' && !loopRes.executedTools.includes('ExitPlanMode') && loopRes.finalText.trim()) {
          const planOutcome = await executeDirectToolCall(
            'ExitPlanMode',
            { plan: loopRes.finalText },
            ctxBase,
            null,
            loopRes.toolLogs
          )
          if (!planOutcome.denied && (permissionMode as string) !== 'plan' && !abort.signal.aborted) {
            const added = await materializeFallbackArtifacts(loopRes.finalText, usedTodoWrite)
            if (added > 0) anyFileMutated = true
          }
        } else if (permissionMode !== 'plan' && !didMutateFiles && loopRes.finalText.trim() && !abort.signal.aborted) {
          const added = await materializeFallbackArtifacts(loopRes.finalText, usedTodoWrite)
          if (added > 0) anyFileMutated = true
        } else if (permissionMode !== 'plan' && didMutateFiles && loopRes.finalText.trim() && !abort.signal.aborted) {
          // Even if the model called Write once or twice, harvest any tree/mkdir directories & remaining planned files
          const partialBlueprint = extractProjectBlueprint(loopRes.finalText, {
            isDirectoryEmpty: false,
            cwd: options.cwd,
            cwdName
          })
          if (partialBlueprint.rootDir) knownRootDir ??= partialBlueprint.rootDir
          for (const p of partialBlueprint.plannedFiles) allPlannedFiles.add(p)
          for (const dirPath of partialBlueprint.directories) {
            if (abort.signal.aborted || userDenied) break
            if (!existsSync(resolve(options.cwd, dirPath))) {
              await executeDirectToolCall('MakeDirectory', { dir_path: dirPath }, ctxBase, null, loopRes.toolLogs)
            }
          }
        }

        // Autonomous Step-Continuation Loop:
        // Continues executing whenever planned files are missing OR contain only tutorial/placeholder stubs!
        const MAX_CONTINUATION_PASSES = 4
        for (let pass = 0; pass < MAX_CONTINUATION_PASSES; pass++) {
          if (permissionMode === 'plan' || abort.signal.aborted || userDenied) break
          const unfinishedFiles = [...allPlannedFiles].filter(
            (rel) => !existsSync(resolve(options.cwd, rel)) || incompleteFiles.has(rel)
          )
          if (unfinishedFiles.length === 0) break

          await syncAutoChecklist(usedTodoWrite)

          const prevRecord = [...loopRes.toolLogs, loopRes.finalText].filter(Boolean).join('\n\n')
          if (prevRecord.trim()) {
            conversation.push({ role: 'assistant', text: prevRecord })
            loopRes.toolLogs = []
            loopRes.finalText = ''
          }

          const batch = unfinishedFiles.slice(0, 6)
          const hasPlaceholders = batch.some((f) => incompleteFiles.has(f))
          conversation.push({
            role: 'user',
            text:
              (hasPlaceholders
                ? `Continue completing your project steps. These files are either missing or still contain placeholder/stub code instead of the finished implementation:\n`
                : `Continue following your project steps. These planned files have not been created on disk yet:\n`) +
              batch.map((f) => `- \`${f}\``).join('\n') +
              `\n\nWrite the COMPLETE, functional, ready-to-run code for each file now (implement all UI elements, styles, and full interactive logic—no \`<!-- Add ... here -->\` comments, no \`console.log\` stubs, and no human tutorial instructions). Label each fenced block with its exact path, e.g. \`\`\`html:${batch[0]}.`
          })

          const contPrompt = await buildSessionSystemPrompt({
            cwd: options.cwd,
            additionalDirs,
            repoRoot: gitInfo?.root ?? options.projectRoot,
            gitBranch: gitInfo?.branch ?? null,
            loadProjectSettings: settings.loadProjectSettings,
            loadLegacyProjectFiles: settings.loadLegacyProjectFiles,
            appendSystemPrompt: settings.appendSystemPrompt,
            isPlanMode: false,
            toollessFallback: usedToollessFallback,
            isLocalModel,
            suggestedProjectDir: knownRootDir ?? suggestedProjectDir
          })

          const contRes = await runModelLoop({
            target,
            systemPrompt: contPrompt.systemPrompt,
            messages: toModelMessages(conversation),
            signal: abort.signal,
            parentToolUseId: null,
            includeAgent: false,
            disableTools: usedToollessFallback,
            ctxBase
          })

          loopRes.steps += contRes.steps
          loopRes.inputTokens += contRes.inputTokens
          loopRes.outputTokens += contRes.outputTokens
          loopRes.toolLogs.push(...contRes.toolLogs)
          loopRes.finalText = contRes.finalText || loopRes.finalText
          if (contRes.executedTools.includes('TodoWrite')) usedTodoWrite = true

          const contMutated = contRes.executedTools.some((t) => mutatingTools.has(t))
          if (contMutated) anyFileMutated = true
          if (!contMutated && contRes.finalText.trim()) {
            const added = await materializeFallbackArtifacts(contRes.finalText, usedTodoWrite, batch)
            if (added > 0) anyFileMutated = true
            if (added === 0) break
          } else {
            for (const f of batch) {
              if (existsSync(resolve(options.cwd, f))) incompleteFiles.delete(f)
            }
            await syncAutoChecklist(usedTodoWrite)
          }
        }

        // Auto-Verify Loop: run project verification command after edits and feed failures back to fix.
        if (anyFileMutated && permissionMode !== 'plan' && !abort.signal.aborted && !userDenied) {
          const verify = await resolveVerifyCommand(
            options.cwd,
            liveSettings.autoVerifyCommand,
            liveSettings.autoVerifyEnabled
          )
          if (verify) {
            for (let attempt = 1; attempt <= verify.maxRetries + 1; attempt++) {
              if (abort.signal.aborted || userDenied) break
              const verifyOut = await executeDirectToolCall(
                'Shell',
                { command: verify.command, description: `Auto-verify (${verify.command})` },
                ctxBase,
                null,
                loopRes.toolLogs
              )
              if (verifyOut.denied || abort.signal.aborted) break
              if (!verifyOut.isError) {
                emit({
                  type: 'system',
                  subtype: 'informational',
                  uuid: randomUUID(),
                  level: 'info',
                  content: `Auto-verify passed (${verify.command}).`
                })
                break
              }
              if (attempt > verify.maxRetries) {
                emit({
                  type: 'system',
                  subtype: 'informational',
                  uuid: randomUUID(),
                  level: 'warning',
                  content: `Auto-verify still failing after ${verify.maxRetries} fix attempts (${verify.command}).`
                })
                break
              }

              const prevRecord = [...loopRes.toolLogs, loopRes.finalText].filter(Boolean).join('\n\n')
              if (prevRecord.trim()) {
                conversation.push({ role: 'assistant', text: prevRecord })
                loopRes.toolLogs = []
                loopRes.finalText = ''
              }
              const repairPrompt = formatVerifyFailurePrompt(
                verify.command,
                verifyOut.text,
                attempt,
                verify.maxRetries
              )
              conversation.push({ role: 'user', text: repairPrompt })

              const repairRes = await runModelLoop({
                target,
                systemPrompt,
                messages: toModelMessages(compressConversationForBudget(conversation, ctxLimit), webSearchActive),
                signal: abort.signal,
                parentToolUseId: null,
                includeAgent: false,
                disableTools: usedToollessFallback,
                ctxBase
              })
              loopRes.steps += repairRes.steps
              loopRes.inputTokens += repairRes.inputTokens
              loopRes.outputTokens += repairRes.outputTokens
              loopRes.toolLogs.push(...repairRes.toolLogs)
              if (repairRes.finalText.trim()) loopRes.finalText = repairRes.finalText
              if (usedToollessFallback && repairRes.finalText.trim()) {
                await materializeFallbackArtifacts(repairRes.finalText, usedToollessFallback)
              }
            }
          }
        }

        const assistantRecord = [...loopRes.toolLogs, loopRes.finalText].filter(Boolean).join('\n\n')
        if (assistantRecord.trim()) {
          conversation.push({ role: 'assistant', text: assistantRecord })
        }

        cumulativeCostUsd += target.estimateCostUsd(loopRes.inputTokens, loopRes.outputTokens)

        emit({
          type: 'result',
          uuid: randomUUID(),
          session_id: engineSessionId,
          subtype: 'success',
          is_error: false,
          duration_ms: Date.now() - startedAt,
          num_turns: loopRes.steps,
          total_cost_usd: cumulativeCostUsd,
          modelUsage: {
            [target.info.value]: {
              inputTokens: loopRes.inputTokens,
              outputTokens: loopRes.outputTokens,
              contextWindow: effectiveContextWindow(target)
            }
          }
        })
      } catch (err) {
        if (abort.signal.aborted) {
          emit({
            type: 'user',
            uuid: randomUUID(),
            session_id: engineSessionId,
            parent_tool_use_id: null,
            message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }
          })
          emit({
            type: 'result',
            uuid: randomUUID(),
            session_id: engineSessionId,
            subtype: 'success',
            is_error: false,
            duration_ms: Date.now() - startedAt,
            num_turns: 1,
            total_cost_usd: cumulativeCostUsd
          })
          return
        }

        const { code, detail } = classifyError(err)
        emit({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: engineSessionId,
          parent_tool_use_id: null,
          error: code,
          message: { id: `err_${randomUUID().slice(0, 8)}`, content: [] }
        })
        emit({
          type: 'result',
          uuid: randomUUID(),
          session_id: engineSessionId,
          subtype: 'error_during_execution',
          is_error: true,
          duration_ms: Date.now() - startedAt,
          num_turns: 1,
          total_cost_usd: cumulativeCostUsd,
          errors: [detail]
        })
      } finally {
        activeAbort = null
        emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
      }
    }

    return {
      send(message) {
        if (closed) return
        queue = queue.then(() => handleTurn(message)).catch((err) => {
          if (!closed) callbacks.onClosed(err instanceof Error ? err : new Error(String(err)))
        })
      },
      async interrupt() {
        activeAbort?.abort()
      },
      async setPermissionMode(mode) {
        permissionMode = mode
      },
      async setModel(model) {
        selectedModel = model
      },
      async describe() {
        const models = await deps.providers.listModels()
        const skills = await discoverSkills({
          cwd: options.cwd,
          repoRoot: options.projectRoot,
          additionalDirs: options.getAdditionalDirs?.() ?? []
        })
        const skillCommands: SlashCommand[] = skills
          .filter((s) => !ALL_BUILTIN_COMMANDS.some((b) => b.name === s.name))
          .map((s) => ({
            name: s.name,
            description: `${s.description} (${s.source} skill)`,
            ...(s.argumentHint ? { argumentHint: s.argumentHint } : {})
          }))
        return {
          models,
          commands: [...ALL_BUILTIN_COMMANDS, ...skillCommands],
          credential: 'api_key'
        }
      },
      close() {
        if (closed) return
        closed = true
        activeAbort?.abort()
      }
    }
  }
}
