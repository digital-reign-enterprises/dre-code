// Evaluates whether a tool call may run immediately, must ask the user in
// PermissionDock, or is blocked outright (e.g. mutations while in Plan mode).
// Shared by both the native AI engine and DRE Code's incoming MCP Workspace Server.

import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { toolCategory } from '@shared/tools'
import type { PermissionMode, PermissionRule, PermissionSuggestion } from '@shared/types'

export type RuleEvaluation =
  | { action: 'allow'; matchedRuleId?: string }
  | { action: 'deny'; message: string }
  | {
      action: 'ask'
      suggestions: PermissionSuggestion[]
      canAlwaysAllow: boolean
      defaultToNo: boolean
      decisionReason?: string
    }

const BROWSER_READ_TOOLS = new Set([
  'BrowserListTabs',
  'BrowserReadPage',
  'BrowserScreenshot',
  'BrowserConsoleLogs',
  'BrowserWait'
])

const BROWSER_ACTION_TOOLS = new Set([
  'BrowserNavigate',
  'BrowserNewTab',
  'BrowserCloseTab',
  'BrowserClick',
  'BrowserType',
  'BrowserPressKey',
  'BrowserScroll',
  'BrowserEvaluate'
])

const ALWAYS_SAFE_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'WebSearch',
  'TodoWrite',
  'TaskCreate',
  'TaskUpdate',
  'TaskGet',
  'TaskList',
  'EnterPlanMode',
  ...BROWSER_READ_TOOLS
])

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'MakeDirectory', 'NotebookEdit'])
const SHELL_TOOLS = new Set(['Shell', 'Bash', 'PowerShell'])

/** Shell metacharacters that chain, pipe, redirect or substitute commands. */
const SHELL_CHAIN_CHARS = /[;&|`$><\r\n]/

/** Read-only shell prefixes allowed automatically in `auto` mode when unchained. */
const AUTO_SAFE_SHELL_PREFIXES = [
  'git status',
  'git diff',
  'git log',
  'git branch',
  'git show',
  'npm test',
  'npm run test',
  'npm run typecheck',
  'npx vitest run',
  'npx tsc --noEmit'
]

/** Destructive command patterns that default focus away from accidental Enter approval. */
const RISKY_SHELL = /\b(rm\s+-rf|Remove-Item\b.*-Recurse|git\s+reset\s+--hard|git\s+push\s+--force|del\s+\/[fsq]|format\s+[a-z]:)/i

export function normalizeTargetPath(folder: string): string {
  const abs = resolve(folder).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' || process.platform === 'darwin' ? abs.toLowerCase() : abs
}

/**
 * Extracts a safe command prefix (like `npm test` or `git status`) from a single
 * unchained shell command. Returns null if the command chains, pipes, or redirects.
 */
export function extractShellPrefix(command: string): string | null {
  const trimmed = command.trim()
  if (!trimmed || SHELL_CHAIN_CHARS.test(trimmed)) return null
  const tokens = trimmed.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null
  const first = tokens[0].replace(/^['"]|['"]$/g, '')
  if (!/^[A-Za-z0-9._-]+$/.test(first)) return null

  // Common multi-subcommand CLIs where the 2nd (or 3rd) word defines the action.
  const multiWord = new Set(['npm', 'npx', 'pnpm', 'yarn', 'git', 'cargo', 'go', 'python', 'pytest', 'dotnet', 'docker'])
  if (multiWord.has(first.toLowerCase()) && tokens.length >= 2) {
    const second = tokens[1]
    if (/^[A-Za-z0-9._:-]+$/.test(second)) {
      if ((first.toLowerCase() === 'npm' || first.toLowerCase() === 'pnpm') && second === 'run' && tokens[2] && /^[A-Za-z0-9._:-]+$/.test(tokens[2])) {
        return `${first} run ${tokens[2]}`
      }
      return `${first} ${second}`
    }
  }
  return first
}

function matchesShellPattern(command: string, pattern: string): boolean {
  const trimmed = command.trim()
  if (!trimmed || SHELL_CHAIN_CHARS.test(trimmed)) return false
  const normCmd = trimmed.replace(/\s+/g, ' ')
  const normPat = pattern.trim().replace(/\s+/g, ' ')
  if (!normPat) return false
  return normCmd === normPat || normCmd.startsWith(`${normPat} `)
}

function extractUrlHost(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null
  try {
    const parsed = new URL(rawUrl)
    return parsed.hostname.toLowerCase() || null
  } catch {
    return null
  }
}

function ruleMatchesTool(toolName: string, ruleTool: string): boolean {
  if (ruleTool === toolName) return true
  // Treat Shell / Bash / PowerShell interchangeably for shell prefix rules.
  if (SHELL_TOOLS.has(toolName) && SHELL_TOOLS.has(ruleTool)) return true
  return false
}

export function matchesRule(rule: PermissionRule, toolName: string, input: Record<string, unknown>, cwd: string): boolean {
  if (!ruleMatchesTool(toolName, rule.toolName)) return false
  if (rule.pattern === null || rule.pattern === '') return true

  if (SHELL_TOOLS.has(toolName)) {
    const command = typeof input.command === 'string' ? input.command : ''
    return matchesShellPattern(command, rule.pattern)
  }

  if (EDIT_TOOLS.has(toolName)) {
    const rawPath =
      typeof input.file_path === 'string'
        ? input.file_path
        : typeof input.dir_path === 'string'
          ? input.dir_path
          : typeof input.path === 'string'
            ? input.path
            : ''
    if (!rawPath) return false
    const normRoot = normalizeTargetPath(cwd)
    const normFull = normalizeTargetPath(resolve(cwd, rawPath))
    const rel = normFull.startsWith(`${normRoot}/`) ? normFull.slice(normRoot.length + 1) : normFull
    const pat = rule.pattern.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    return rel === pat || rel.startsWith(`${pat}/`)
  }

  if (toolName === 'WebFetch' || toolName === 'BrowserNavigate' || toolName === 'BrowserNewTab') {
    const host = extractUrlHost(input.url)
    return host !== null && host === rule.pattern.toLowerCase()
  }

  return false
}

export function buildSuggestions(toolName: string, input: Record<string, unknown>): PermissionSuggestion[] {
  if (toolName === 'AskUserQuestion' || toolName === 'ExitPlanMode') return []

  if (SHELL_TOOLS.has(toolName)) {
    const command = typeof input.command === 'string' ? input.command : ''
    const prefix = extractShellPrefix(command)
    if (!prefix) return []
    return [
      { scope: 'session', toolName: 'Shell', pattern: prefix, label: `Allow "${prefix}" in this session` },
      { scope: 'project', toolName: 'Shell', pattern: prefix, label: `Always allow "${prefix}" in this project` }
    ]
  }

  if (EDIT_TOOLS.has(toolName)) {
    return [
      { scope: 'session', toolName, pattern: null, label: `Allow ${toolName} in this session` },
      { scope: 'project', toolName, pattern: null, label: `Always allow ${toolName} in this project` }
    ]
  }

  if (toolName === 'WebFetch') {
    const host = extractUrlHost(input.url)
    if (host) {
      return [
        { scope: 'session', toolName: 'WebFetch', pattern: host, label: `Allow fetching from ${host} in this session` },
        { scope: 'project', toolName: 'WebFetch', pattern: host, label: `Always allow fetching from ${host} in this project` }
      ]
    }
  }

  if (toolName === 'BrowserNavigate' || toolName === 'BrowserNewTab') {
    const host = extractUrlHost(input.url)
    if (host) {
      return [
        { scope: 'session', toolName, pattern: host, label: `Allow navigating to ${host} in this session` },
        { scope: 'project', toolName, pattern: host, label: `Always allow navigating to ${host} in this project` }
      ]
    }
  }

  if (BROWSER_ACTION_TOOLS.has(toolName)) {
    return [
      { scope: 'session', toolName, pattern: null, label: `Allow ${toolName} in this session` },
      { scope: 'project', toolName, pattern: null, label: `Always allow ${toolName} in this project` }
    ]
  }

  if (toolName === 'WebSearch' || toolCategory(toolName) === 'mcp' || toolName === 'Agent') {
    return [
      { scope: 'session', toolName, pattern: null, label: `Allow ${toolName} in this session` },
      { scope: 'project', toolName, pattern: null, label: `Always allow ${toolName} in this project` }
    ]
  }

  return [{ scope: 'session', toolName, pattern: null, label: `Allow ${toolName} in this session` }]
}

export class PermissionRuleEngine {
  private readonly sessionRules = new Map<string, PermissionRule[]>()

  constructor(
    private readonly getProjectRules: () => PermissionRule[],
    private readonly saveProjectRules: (rules: PermissionRule[]) => Promise<void>
  ) {}

  listAll(sessionId?: string): PermissionRule[] {
    const project = this.getProjectRules()
    if (!sessionId) {
      const allSession = [...this.sessionRules.values()].flat()
      return [...allSession, ...project]
    }
    return [...(this.sessionRules.get(sessionId) ?? []), ...project]
  }

  clearSession(sessionId: string): void {
    this.sessionRules.delete(sessionId)
  }

  async deleteRule(ruleId: string): Promise<PermissionRule[]> {
    for (const [sid, rules] of this.sessionRules.entries()) {
      const filtered = rules.filter((r) => r.id !== ruleId)
      if (filtered.length !== rules.length) {
        if (filtered.length === 0) this.sessionRules.delete(sid)
        else this.sessionRules.set(sid, filtered)
      }
    }
    const existing = this.getProjectRules()
    const next = existing.filter((r) => r.id !== ruleId)
    if (next.length !== existing.length) {
      await this.saveProjectRules(next)
    }
    return this.listAll()
  }

  async addFromSuggestions(
    scope: 'session' | 'project',
    sessionId: string,
    projectRoot: string,
    suggestions: PermissionSuggestion[]
  ): Promise<PermissionRule[]> {
    const relevant = suggestions.filter((s) => s.scope === scope)
    const fallback = relevant.length > 0 ? relevant : suggestions.slice(0, 1).map((s) => ({ ...s, scope }))
    if (fallback.length === 0) return []

    const created: PermissionRule[] = []
    if (scope === 'session') {
      const list = [...(this.sessionRules.get(sessionId) ?? [])]
      for (const item of fallback) {
        if (list.some((r) => r.toolName === item.toolName && r.pattern === item.pattern)) continue
        const rule: PermissionRule = {
          id: randomUUID(),
          scope: 'session',
          target: sessionId,
          toolName: item.toolName,
          pattern: item.pattern,
          label: item.label,
          createdAt: Date.now()
        }
        list.push(rule)
        created.push(rule)
      }
      this.sessionRules.set(sessionId, list)
      return created
    }

    const normTarget = normalizeTargetPath(projectRoot)
    const existing = [...this.getProjectRules()]
    for (const item of fallback) {
      if (existing.some((r) => r.target === normTarget && r.toolName === item.toolName && r.pattern === item.pattern)) continue
      const rule: PermissionRule = {
        id: randomUUID(),
        scope: 'project',
        target: normTarget,
        toolName: item.toolName,
        pattern: item.pattern,
        label: item.label,
        createdAt: Date.now()
      }
      existing.push(rule)
      created.push(rule)
    }
    if (created.length > 0) await this.saveProjectRules(existing)
    return created
  }

  evaluate(params: {
    sessionId: string
    cwd: string
    projectRoot: string
    permissionMode: PermissionMode
    allowBypassMode: boolean
    toolName: string
    input: Record<string, unknown>
  }): RuleEvaluation {
    const { sessionId, cwd, projectRoot, permissionMode, allowBypassMode, toolName, input } = params

    // Questions and plan exits always ask the user (unless bypass is active for non-question tools).
    if (toolName === 'AskUserQuestion') {
      return { action: 'ask', suggestions: [], canAlwaysAllow: false, defaultToNo: false }
    }
    if (toolName === 'ExitPlanMode') {
      return { action: 'ask', suggestions: [], canAlwaysAllow: false, defaultToNo: false }
    }

    // Plan mode strictly prohibits file mutations and shell execution until ExitPlanMode is approved.
    if (permissionMode === 'plan') {
      if (ALWAYS_SAFE_TOOLS.has(toolName) || toolName === 'WebFetch' || toolName === 'WebSearch') {
        return { action: 'allow' }
      }
      return {
        action: 'deny',
        message:
          'Session is currently in Plan mode (read-only). Explore the codebase, then call ExitPlanMode with your proposed markdown plan so the user can approve it before making edits or running commands.'
      }
    }

    if (permissionMode === 'bypassPermissions' && allowBypassMode) {
      return { action: 'allow' }
    }

    if (ALWAYS_SAFE_TOOLS.has(toolName)) {
      return { action: 'allow' }
    }

    // Check session-scoped standing rules first, then project-scoped rules.
    const sessRules = this.sessionRules.get(sessionId) ?? []
    for (const rule of sessRules) {
      if (matchesRule(rule, toolName, input, cwd)) return { action: 'allow', matchedRuleId: rule.id }
    }

    const normRoot = normalizeTargetPath(projectRoot)
    for (const rule of this.getProjectRules()) {
      if (rule.target === normRoot && matchesRule(rule, toolName, input, cwd)) {
        return { action: 'allow', matchedRuleId: rule.id }
      }
    }

    // Mode-specific auto-approvals.
    if (permissionMode === 'acceptEdits' && (EDIT_TOOLS.has(toolName) || toolName === 'WebFetch')) {
      return { action: 'allow' }
    }

    if (permissionMode === 'auto') {
      if (
        EDIT_TOOLS.has(toolName) ||
        toolName === 'WebFetch' ||
        toolName === 'WebSearch' ||
        (BROWSER_ACTION_TOOLS.has(toolName) && toolName !== 'BrowserEvaluate')
      ) {
        return { action: 'allow' }
      }
      if (SHELL_TOOLS.has(toolName)) {
        const command = typeof input.command === 'string' ? input.command : ''
        if (AUTO_SAFE_SHELL_PREFIXES.some((prefix) => matchesShellPattern(command, prefix))) {
          return { action: 'allow' }
        }
      }
    }

    if (permissionMode === 'dontAsk') {
      return {
        action: 'deny',
        message: `Tool "${toolName}" is not pre-approved in dontAsk mode.`
      }
    }

    const suggestions = buildSuggestions(toolName, input)
    const command = SHELL_TOOLS.has(toolName) && typeof input.command === 'string' ? input.command : ''
    const isBrowserEval = toolName === 'BrowserEvaluate'
    const defaultToNo = command ? RISKY_SHELL.test(command) : isBrowserEval

    return {
      action: 'ask',
      suggestions,
      canAlwaysAllow: suggestions.length > 0,
      defaultToNo,
      decisionReason: isBrowserEval
        ? 'Runs JavaScript inside the live browser tab.'
        : defaultToNo
          ? 'Destructive command pattern detected.'
          : undefined
    }
  }
}
