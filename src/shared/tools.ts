// Display helpers for tool calls: a category (drives the icon) and a one-line
// summary of what the call does. Pure functions shared by renderer and main.

export type ToolCategory =
  | 'shell'
  | 'read'
  | 'edit'
  | 'search'
  | 'web'
  | 'agent'
  | 'tasks'
  | 'question'
  | 'plan'
  | 'skill'
  | 'mcp'
  | 'other'

const CATEGORY: Record<string, ToolCategory> = {
  Shell: 'shell',
  Bash: 'shell',
  PowerShell: 'shell',
  Monitor: 'shell',
  TaskStop: 'shell',
  Read: 'read',
  NotebookEdit: 'edit',
  Edit: 'edit',
  MultiEdit: 'edit',
  Write: 'edit',
  MakeDirectory: 'edit',
  Glob: 'search',
  Grep: 'search',
  LSP: 'search',
  ToolSearch: 'search',
  WebFetch: 'web',
  WebSearch: 'web',
  BrowserListTabs: 'web',
  BrowserReadPage: 'web',
  BrowserScreenshot: 'web',
  BrowserConsoleLogs: 'web',
  BrowserWait: 'web',
  BrowserNavigate: 'web',
  BrowserNewTab: 'web',
  BrowserCloseTab: 'web',
  BrowserClick: 'web',
  BrowserType: 'web',
  BrowserPressKey: 'web',
  BrowserScroll: 'web',
  BrowserEvaluate: 'web',
  Agent: 'agent',
  Task: 'agent',
  Workflow: 'agent',
  SendMessage: 'agent',
  TodoWrite: 'tasks',
  TaskCreate: 'tasks',
  TaskUpdate: 'tasks',
  TaskGet: 'tasks',
  TaskList: 'tasks',
  AskUserQuestion: 'question',
  EnterPlanMode: 'plan',
  ExitPlanMode: 'plan',
  Skill: 'skill'
}

export function toolCategory(name: string): ToolCategory {
  if (name.startsWith('mcp__')) return 'mcp'
  return CATEGORY[name] ?? 'other'
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function oneLine(value: string, max = 140): string {
  const flat = value.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** Shortens an absolute path for display by making it relative to `cwd` when possible. */
export function displayPath(path: string, cwd?: string | null): string {
  if (!path) return ''
  const norm = path.replace(/\\/g, '/')
  if (cwd) {
    const base = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
    if (norm.toLowerCase().startsWith(`${base.toLowerCase()}/`)) return norm.slice(base.length + 1)
    if (norm.toLowerCase() === base.toLowerCase()) return '.'
  }
  return norm
}

/** The file a tool call reads or changes, when it has one. */
export function toolFilePath(name: string, input: Record<string, unknown>): string | null {
  if (name === 'Read' || name === 'Edit' || name === 'MultiEdit' || name === 'Write') {
    return text(input.file_path) || text(input.path) || null
  }
  if (name === 'MakeDirectory') return text(input.dir_path) || text(input.file_path) || text(input.path) || null
  if (name === 'NotebookEdit') return text(input.notebook_path) || null
  return null
}

/** A readable name for an MCP tool id such as `mcp__server__tool`. */
export function toolDisplayName(name: string): string {
  if (!name.startsWith('mcp__')) return name
  const [, server, ...rest] = name.split('__')
  return rest.length > 0 ? `${rest.join('__')} (${server})` : name
}

/** One line describing what a tool call does, for the collapsed tool row. */
export function toolSummary(name: string, input: Record<string, unknown>, cwd?: string | null): string {
  switch (name) {
    case 'Shell':
    case 'Bash':
    case 'PowerShell':
      return oneLine(text(input.description) || text(input.command))
    case 'Read':
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
      return displayPath(text(input.file_path) || text(input.path), cwd)
    case 'MakeDirectory':
      return displayPath(text(input.dir_path) || text(input.file_path) || text(input.path), cwd)
    case 'NotebookEdit':
      return displayPath(text(input.notebook_path), cwd)
    case 'Glob':
      return oneLine(text(input.pattern))
    case 'Grep': {
      const where = text(input.path) ? ` in ${displayPath(text(input.path), cwd)}` : ''
      return oneLine(`${text(input.pattern)}${where}`)
    }
    case 'WebFetch':
      return oneLine(text(input.url))
    case 'WebSearch':
      return oneLine(text(input.query))
    case 'BrowserListTabs':
      return 'List open Chrome tabs'
    case 'BrowserReadPage':
      return oneLine(text(input.selector) || (input.tabId ? `Tab ${input.tabId}` : 'Active Chrome tab'))
    case 'BrowserScreenshot':
      return input.tabId ? `Capture tab ${input.tabId}` : 'Capture active Chrome tab'
    case 'BrowserConsoleLogs':
      return oneLine(text(input.level) ? `Console (${text(input.level)})` : 'Console & network logs')
    case 'BrowserWait':
      return oneLine(text(input.selector) || text(input.text) || (input.ms ? `${input.ms}ms` : 'Wait'))
    case 'BrowserNavigate':
      return oneLine(text(input.url) || text(input.action))
    case 'BrowserNewTab':
      return oneLine(text(input.url) || 'Blank tab')
    case 'BrowserCloseTab':
      return `Close tab ${input.tabId ?? ''}`.trim()
    case 'BrowserClick':
      return oneLine(text(input.ref) || text(input.selector) || text(input.text) || (input.x !== undefined ? `${input.x},${input.y}` : 'Click'))
    case 'BrowserType':
      return oneLine(text(input.selectOption) || text(input.text))
    case 'BrowserPressKey':
      return oneLine(text(input.key))
    case 'BrowserScroll':
      return oneLine(text(input.direction) || 'down')
    case 'BrowserEvaluate':
      return oneLine(text(input.expression))
    case 'Agent':
    case 'Task':
      return oneLine(text(input.description) || text(input.prompt))
    case 'TodoWrite':
      return 'Update the task list'
    case 'TaskCreate':
      return oneLine(text(input.subject))
    case 'TaskUpdate':
      return oneLine(`Task ${text(input.taskId)}${text(input.status) ? ` → ${text(input.status)}` : ''}`)
    case 'AskUserQuestion':
      return 'Ask a question'
    case 'ExitPlanMode':
      return 'Present the plan'
    case 'EnterPlanMode':
      return 'Switch to planning'
    case 'Skill':
      return oneLine(text(input.skill) || text(input.name))
    default: {
      for (const key of ['description', 'command', 'query', 'path', 'file_path', 'url', 'prompt', 'name']) {
        if (typeof input[key] === 'string' && input[key]) return oneLine(input[key] as string)
      }
      return ''
    }
  }
}

/** Short verb phrase for a prompt asking permission to run this tool. */
export function permissionHeadline(name: string): string {
  switch (toolCategory(name)) {
    case 'shell':
      return 'Run a command'
    case 'read':
      return 'Read a file'
    case 'edit':
      return name === 'MakeDirectory' ? 'Create a folder' : name === 'Write' ? 'Write a file' : 'Edit a file'
    case 'search':
      return 'Search the project'
    case 'web':
      if (name === 'WebSearch') return 'Search the web'
      if (name === 'WebFetch') return 'Fetch a web page'
      if (name === 'BrowserEvaluate') return 'Run JavaScript in Chrome'
      if (name === 'BrowserNavigate' || name === 'BrowserNewTab') return 'Open a page in Chrome'
      return 'Control the Chrome browser'
    case 'agent':
      return 'Start a sub-agent'
    case 'mcp':
      return `Use ${toolDisplayName(name)}`
    default:
      return `Use ${name}`
  }
}
