// Central registry of workspace tools shared by:
//  1. DRE Code's built-in multi-provider AI engine (`native-backend.ts`), and
//  2. DRE Code's incoming MCP Workspace Server (`mcp-workspace-server.ts`).
// Every call runs through `PermissionRuleEngine` + the session's human approval gate.

import type { PermissionMode, PermissionSuggestion } from '@shared/types'
import type { PermissionRuleEngine } from '../permissions/rule-engine'
import type { BrowserBridgeService } from '../services/browser-bridge'
import type { FileService } from '../services/files'
import type { BackgroundProcessService } from '../services/processes'
import { createBrowserTools } from './browser-tools'
import { createFileTools } from './file-tools'
import { createSearchTools } from './search-tools'
import { createShellTool } from './shell-tool'
import type { ToolExecutionContext, WorkspaceToolDefinition, WorkspaceToolResult } from './types'
import { createWebTools } from './web-tools'
import { createWorkflowTools } from './workflow-tools'

export interface ApprovalGateInput {
  toolUseId: string
  toolName: string
  input: Record<string, unknown>
  signal: AbortSignal
  suggestions: PermissionSuggestion[]
  canAlwaysAllow: boolean
  defaultToNo: boolean
  decisionReason?: string
  actor?: string
}

export type ApprovalGateResult =
  | {
      behavior: 'allow'
      scope: 'once' | 'session' | 'project' | 'always'
      updatedInput?: Record<string, unknown>
      setMode?: PermissionMode
    }
  | {
      behavior: 'deny'
      message: string
      interrupt?: boolean
    }

export type ApprovalGate = (request: ApprovalGateInput) => Promise<ApprovalGateResult>

export class WorkspaceToolRegistry {
  private readonly byName = new Map<string, WorkspaceToolDefinition>()

  constructor(
    files: FileService,
    private readonly rules: PermissionRuleEngine,
    processes?: BackgroundProcessService,
    private readonly browserBridge?: BrowserBridgeService
  ) {
    const all = [
      ...createFileTools(files),
      ...createSearchTools(files),
      createShellTool(processes),
      ...createWorkflowTools(),
      ...createWebTools(),
      ...(browserBridge ? createBrowserTools(browserBridge) : [])
    ]
    for (const toolDef of all) this.byName.set(toolDef.name, toolDef)
    // Convenient aliases for callers using Bash / PowerShell names
    const shell = this.byName.get('Shell')
    if (shell) {
      this.byName.set('Bash', { ...shell, name: 'Bash' })
      this.byName.set('PowerShell', { ...shell, name: 'PowerShell' })
    }
  }

  isBrowserConnected(): boolean {
    return Boolean(this.browserBridge?.isConnected())
  }

  /** Canonical list of tools exposed to LLM providers (without duplicate Bash/PowerShell aliases). */
  canonicalTools(includeAgent = true): WorkspaceToolDefinition[] {
    const skip = new Set(['Bash', 'PowerShell', ...(includeAgent ? [] : ['Agent'])])
    return [...this.byName.values()].filter((toolDef) => !skip.has(toolDef.name))
  }

  get(name: string): WorkspaceToolDefinition | undefined {
    return this.byName.get(name)
  }

  /**
   * Evaluates rules/permissions, asks the user in `PermissionDock` if needed, persists
   * standing session/project rules when chosen, and executes the tool.
   */
  async executeGated(params: {
    toolUseId: string
    toolName: string
    rawInput: Record<string, unknown>
    ctx: ToolExecutionContext
    allowBypassMode: boolean
    askUser: ApprovalGate
    actor?: string
    /** Optional custom executor (used for external 3rd-party MCP client tools `mcp__*`). */
    customExecute?: (finalInput: Record<string, unknown>) => Promise<WorkspaceToolResult>
  }): Promise<WorkspaceToolResult & { denied?: boolean; denialMessage?: string }> {
    const { toolUseId, toolName, rawInput, ctx, allowBypassMode, askUser, actor, customExecute } = params
    const definition = customExecute ? undefined : this.byName.get(toolName)
    if (!definition && !customExecute) {
      return { text: `Unknown tool: ${toolName}`, isError: true }
    }

    const evaluation = this.rules.evaluate({
      sessionId: ctx.sessionId,
      cwd: ctx.cwd,
      projectRoot: ctx.projectRoot,
      permissionMode: ctx.getPermissionMode(),
      allowBypassMode,
      toolName,
      input: rawInput
    })

    if (evaluation.action === 'deny') {
      return { text: evaluation.message, isError: true, denied: true, denialMessage: evaluation.message }
    }

    let finalInput = rawInput
    if (evaluation.action === 'ask') {
      const decision = await askUser({
        toolUseId,
        toolName,
        input: rawInput,
        signal: ctx.signal,
        suggestions: evaluation.suggestions,
        canAlwaysAllow: evaluation.canAlwaysAllow,
        defaultToNo: evaluation.defaultToNo,
        decisionReason: evaluation.decisionReason,
        actor
      })

      if (decision.behavior === 'deny') {
        return {
          text: decision.message || 'The user declined this action.',
          isError: true,
          denied: true,
          denialMessage: decision.message || 'The user declined this action.'
        }
      }

      if (decision.updatedInput) finalInput = decision.updatedInput
      if (decision.setMode) await ctx.setPermissionMode(decision.setMode)

      if (decision.scope === 'session' || decision.scope === 'project' || decision.scope === 'always') {
        const targetScope = decision.scope === 'session' ? 'session' : 'project'
        await this.rules.addFromSuggestions(targetScope, ctx.sessionId, ctx.projectRoot, evaluation.suggestions)
      }
    }

    try {
      if (customExecute) return await customExecute(finalInput)
      return await (definition as WorkspaceToolDefinition).execute(finalInput, ctx)
    } catch (err) {
      return { text: err instanceof Error ? err.message : String(err), isError: true }
    }
  }
}
