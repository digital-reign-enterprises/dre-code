// Turns the session log (user prompts, agent messages, permission decisions,
// notices) plus live streaming deltas into the view model the transcript renders.
//
// `applyEntry` and `applyPartial` return a new state whenever something visible
// changed, sharing every untouched item with the previous state, so React can
// memoise per item. Bookkeeping that is never rendered lives in `internal` and is
// mutated in place; a state is therefore only ever advanced forwards, in order.

import type { AgentMessage, AgentPartialMessage, ContextBadge, ImageAttachmentRef, LogEntry } from './types'

// ---------------------------------------------------------------- view model

export type ToolStatus = 'streaming' | 'running' | 'done' | 'error' | 'denied' | 'interrupted'
export type ToolDecision = 'allow' | 'allow_session' | 'allow_always' | 'deny' | 'cancelled'

export interface ToolResultView {
  text: string
  isError: boolean
  imageCount: number
  images?: { mediaType: string; dataUrl: string }[]
  /** The tool's structured output object, when attached. */
  structured: unknown
}

export interface UserItem {
  kind: 'user'
  id: string
  ts: number
  text: string
  images: ImageAttachmentRef[]
  attachments?: ContextBadge[]
}

export interface TextItem {
  kind: 'text'
  id: string
  ts: number
  text: string
  streaming: boolean
}

export interface ThinkingItem {
  kind: 'thinking'
  id: string
  ts: number
  text: string
  streaming: boolean
}

export interface ToolItem {
  kind: 'tool'
  /** The tool call id assigned by the model or MCP caller. */
  id: string
  ts: number
  name: string
  input: Record<string, unknown>
  /** Raw JSON received so far while the call is still streaming in. */
  inputJson: string
  status: ToolStatus
  result: ToolResultView | null
  liveOutput?: string
  elapsedSec: number | null
  decision: ToolDecision | null
  /** Optional external caller label (e.g. "MCP Client"). */
  actor: string | null
  /** Messages produced inside a sub-agent started by this call. */
  children: TranscriptItem[]
}

export interface NoticeItem {
  kind: 'notice'
  id: string
  ts: number
  level: 'info' | 'warn' | 'error'
  text: string
}

export interface ResultItem {
  kind: 'result'
  id: string
  ts: number
  ok: boolean
  subtype: string
  /** Error text; empty on success because the answer is already in the transcript. */
  text: string
  durationMs: number
  costUsd: number
  turns: number
}

export interface CompactItem {
  kind: 'compact'
  id: string
  ts: number
  trigger: 'manual' | 'auto'
  preTokens: number
}

export type TranscriptItem =
  | UserItem
  | TextItem
  | ThinkingItem
  | ToolItem
  | NoticeItem
  | ResultItem
  | CompactItem

export interface TaskEntry {
  id: string
  subject: string
  status: 'pending' | 'in_progress' | 'completed'
  activeForm: string | null
}

export interface BackgroundTask {
  taskId: string
  description: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  summary: string | null
  type: string | null
}

export interface InitInfo {
  model: string
  cwd: string
  permissionMode: string
  tools: string[]
  slashCommands: string[]
  skills: string[]
  mcpServers: { name: string; status: string }[]
  engineVersion: string
  apiKeySource: string
}

export type Activity = 'idle' | 'thinking' | 'responding' | 'tool' | 'compacting' | 'retrying'

interface StreamBlock {
  itemId: string
  type: 'text' | 'thinking' | 'tool'
  finalized: boolean
}

interface Internal {
  /** item id -> id of the tool item that contains it (null for top level). */
  parents: Map<string, string | null>
  /** Engine message uuids already applied, to drop duplicates. */
  seen: Set<string>
  stream: { messageId: string; blocks: Map<number, StreamBlock> } | null
  /** TaskCreate call id -> subject, until the result supplies the task id. */
  pendingTaskSubjects: Map<string, { subject: string; activeForm: string | null }>
  /** The notice the current run of API retries updates; each new run gets its own. */
  retryNoticeId: string | null
  counter: number
}

export interface TranscriptState {
  items: TranscriptItem[]
  tasks: TaskEntry[]
  backgroundTasks: BackgroundTask[]
  init: InitInfo | null
  activity: Activity
  /** A follow-up prompt suggested by the engine, if any. */
  suggestion: string | null
  lastSeq: number
  internal: Internal
}

export function createTranscript(): TranscriptState {
  return {
    items: [],
    tasks: [],
    backgroundTasks: [],
    init: null,
    activity: 'idle',
    suggestion: null,
    lastSeq: 0,
    internal: {
      parents: new Map(),
      seen: new Set(),
      stream: null,
      pendingTaskSubjects: new Map(),
      retryNoticeId: null,
      counter: 0
    }
  }
}

export function buildTranscript(entries: readonly LogEntry[]): TranscriptState {
  let state = createTranscript()
  for (const entry of entries) state = applyEntry(state, entry)
  return state
}

// ---------------------------------------------------------------- small helpers

type Obj = Record<string, unknown>

function isObj(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function indexFromEnd(items: readonly TranscriptItem[], id: string): number {
  for (let i = items.length - 1; i >= 0; i--) if (items[i].id === id) return i
  return -1
}

function pathTo(internal: Internal, id: string): string[] {
  const path = [id]
  let current = internal.parents.get(id) ?? null
  let guard = 0
  while (current && guard++ < 32) {
    path.unshift(current)
    current = internal.parents.get(current) ?? null
  }
  return path
}

function mapItem(
  items: TranscriptItem[],
  path: string[],
  depth: number,
  fn: (item: TranscriptItem) => TranscriptItem
): TranscriptItem[] {
  const index = indexFromEnd(items, path[depth])
  if (index < 0) return items
  const current = items[index]
  let next: TranscriptItem
  if (depth === path.length - 1) {
    next = fn(current)
  } else {
    if (current.kind !== 'tool') return items
    const children = mapItem(current.children, path, depth + 1, fn)
    if (children === current.children) return items
    next = { ...current, children }
  }
  if (next === current) return items
  const copy = items.slice()
  copy[index] = next
  return copy
}

function updateItem(
  state: TranscriptState,
  id: string,
  fn: (item: TranscriptItem) => TranscriptItem
): TranscriptState {
  if (!state.internal.parents.has(id)) return state
  const items = mapItem(state.items, pathTo(state.internal, id), 0, fn)
  return items === state.items ? state : { ...state, items }
}

function updateTool(
  state: TranscriptState,
  id: string,
  fn: (tool: ToolItem) => ToolItem
): TranscriptState {
  return updateItem(state, id, (item) => (item.kind === 'tool' ? fn(item) : item))
}

function appendItem(
  state: TranscriptState,
  item: TranscriptItem,
  parentId: string | null
): TranscriptState {
  const { internal } = state
  if (internal.parents.has(item.id)) return state
  if (parentId && internal.parents.has(parentId)) {
    internal.parents.set(item.id, parentId)
    return updateTool(state, parentId, (tool) => ({ ...tool, children: [...tool.children, item] }))
  }
  internal.parents.set(item.id, null)
  return { ...state, items: [...state.items, item] }
}

function removeTopLevel(state: TranscriptState, id: string): TranscriptState {
  const index = indexFromEnd(state.items, id)
  if (index < 0) return state
  state.internal.parents.delete(id)
  const items = state.items.slice()
  items.splice(index, 1)
  return { ...state, items }
}

function nextId(state: TranscriptState, prefix: string): string {
  state.internal.counter += 1
  return `${prefix}-${state.internal.counter}`
}

function hasItem(state: TranscriptState, id: string): boolean {
  return state.internal.parents.has(id)
}

/** Flattens a tool_result `content` value into display text and optional image data URLs. */
export function toolResultText(content: unknown): {
  text: string
  imageCount: number
  images?: { mediaType: string; dataUrl: string }[]
} {
  if (typeof content === 'string') return { text: content, imageCount: 0 }
  if (!Array.isArray(content)) return { text: '', imageCount: 0 }
  const parts: string[] = []
  const images: { mediaType: string; dataUrl: string }[] = []
  let imageCount = 0
  for (const block of content) {
    if (!isObj(block)) continue
    if (block.type === 'text') parts.push(str(block.text))
    else if (block.type === 'image') {
      imageCount += 1
      const src = isObj(block.source) ? block.source : null
      if (src && src.type === 'base64' && typeof src.data === 'string' && images.length < 2) {
        const mediaType = typeof src.media_type === 'string' ? src.media_type : 'image/png'
        images.push({ mediaType, dataUrl: `data:${mediaType};base64,${src.data}` })
      }
    } else if (typeof block.type === 'string') parts.push(`[${block.type}]`)
  }
  return { text: parts.join('\n'), imageCount, ...(images.length > 0 ? { images } : {}) }
}

const ASSISTANT_ERRORS: Record<string, string> = {
  authentication_failed: 'Authentication failed. Check the API key in Settings.',
  oauth_org_not_allowed: 'This account is not allowed to use the engine here.',
  account_on_hold: 'The account is on hold.',
  verification_required: 'The account needs verification before it can be used.',
  billing_error: 'There is a billing problem on the provider account.',
  rate_limit: 'Rate limit reached. The request will work again once the limit resets.',
  overloaded: 'The model provider API is overloaded right now. Try again in a moment.',
  invalid_request: 'The provider rejected the request as invalid.',
  model_not_found: 'The selected model is not available for this provider.',
  server_error: 'The provider API returned a server error.',
  max_output_tokens: 'The reply hit the output limit and was cut short.',
  cloud_credential_error: 'The provider credentials were rejected.',
  unknown: 'The request failed for an unknown reason.'
}

// ---------------------------------------------------------------- tasks

/** Converts a TodoWrite `todos` input into task entries; null when it is not a list. */
export function tasksFromTodos(todos: unknown): TaskEntry[] | null {
  if (!Array.isArray(todos)) return null
  const tasks: TaskEntry[] = []
  todos.forEach((todo, index) => {
    if (!isObj(todo)) return
    const status = todo.status
    tasks.push({
      id: `todo-${index}`,
      subject: str(todo.content),
      status: status === 'in_progress' || status === 'completed' ? status : 'pending',
      activeForm: typeof todo.activeForm === 'string' ? todo.activeForm : null
    })
  })
  return tasks
}

function applyToolCallSideEffects(state: TranscriptState, tool: ToolItem, parentId: string | null): TranscriptState {
  const { name, input } = tool
  if (name === 'TodoWrite') {
    if (parentId) return state
    const tasks = tasksFromTodos(input.todos)
    return tasks ? { ...state, tasks } : state
  }
  if (name === 'TaskCreate') {
    state.internal.pendingTaskSubjects.set(tool.id, {
      subject: str(input.subject),
      activeForm: typeof input.activeForm === 'string' ? input.activeForm : null
    })
    return state
  }
  if (name === 'TaskUpdate') {
    const taskId = str(input.taskId)
    if (!taskId) return state
    if (input.status === 'deleted') {
      const tasks = state.tasks.filter((task) => task.id !== taskId)
      return tasks.length === state.tasks.length ? state : { ...state, tasks }
    }
    let changed = false
    const tasks = state.tasks.map((task) => {
      if (task.id !== taskId) return task
      changed = true
      const status = input.status
      return {
        ...task,
        subject: typeof input.subject === 'string' ? input.subject : task.subject,
        activeForm: typeof input.activeForm === 'string' ? input.activeForm : task.activeForm,
        status:
          status === 'pending' || status === 'in_progress' || status === 'completed'
            ? status
            : task.status
      }
    })
    return changed ? { ...state, tasks } : state
  }
  return state
}

function applyToolResultSideEffects(
  state: TranscriptState,
  toolId: string,
  structured: unknown
): TranscriptState {
  const pending = state.internal.pendingTaskSubjects.get(toolId)
  if (!pending) return state
  state.internal.pendingTaskSubjects.delete(toolId)
  const task = isObj(structured) && isObj(structured.task) ? structured.task : null
  const id = task ? str(task.id) : ''
  if (!id || state.tasks.some((existing) => existing.id === id)) return state
  return {
    ...state,
    tasks: [
      ...state.tasks,
      {
        id,
        subject: str(task?.subject, pending.subject),
        status: 'pending',
        activeForm: pending.activeForm
      }
    ]
  }
}

// ---------------------------------------------------------------- engine messages

function applyToolUseBlock(
  state: TranscriptState,
  block: Obj,
  parentId: string | null,
  ts: number
): TranscriptState {
  const id = str(block.id)
  if (!id) return state
  const input = isObj(block.input) ? block.input : {}
  const name = str(block.name, 'tool')
  const actor = typeof block.actor === 'string' && block.actor ? block.actor : null
  let next = state
  if (hasItem(next, id)) {
    next = updateTool(next, id, (tool) => ({
      ...tool,
      name,
      input,
      inputJson: '',
      actor: actor ?? tool.actor,
      status: tool.status === 'streaming' ? 'running' : tool.status
    }))
  } else {
    next = appendItem(
      next,
      {
        kind: 'tool',
        id,
        ts,
        name,
        input,
        inputJson: '',
        status: 'running',
        result: null,
        elapsedSec: null,
        decision: null,
        actor,
        children: []
      },
      parentId
    )
  }
  const stream = next.internal.stream
  if (stream) {
    for (const draft of stream.blocks.values()) if (draft.itemId === id) draft.finalized = true
  }
  return applyToolCallSideEffects(
    next,
    {
      kind: 'tool',
      id,
      ts,
      name,
      input,
      inputJson: '',
      status: 'running',
      result: null,
      elapsedSec: null,
      decision: null,
      actor,
      children: []
    },
    parentId
  )
}

/** Results written for a tool call that was cut off by Stop. */
const INTERRUPTED_RESULT = /^\[(request|tool call|tool use) interrupted/i

function applyToolResult(
  state: TranscriptState,
  toolId: string,
  content: unknown,
  isError: boolean,
  structured: unknown
): TranscriptState {
  if (!hasItem(state, toolId)) return state
  const { text, imageCount, images } = toolResultText(content)
  const next = updateTool(state, toolId, (tool) => {
    let status: ToolStatus = 'done'
    if (isError) {
      if (tool.status === 'denied' || tool.decision === 'deny') status = 'denied'
      else if (tool.decision === 'cancelled' || INTERRUPTED_RESULT.test(text.trim())) status = 'interrupted'
      else status = 'error'
    }
    return {
      ...tool,
      status,
      result: { text, isError, imageCount, ...(images ? { images } : {}), structured: structured ?? null }
    }
  })
  return isError ? next : applyToolResultSideEffects(next, toolId, structured)
}

function applyAssistant(
  state: TranscriptState,
  msg: Extract<AgentMessage, { type: 'assistant' }>,
  ts: number
): TranscriptState {
  const parentId = msg.parent_tool_use_id ?? null
  const message = msg.message as unknown as Obj
  const content = Array.isArray(message.content) ? (message.content as unknown[]) : []
  let next = state
  let lastKind: Activity = next.activity

  content.forEach((raw, index) => {
    if (!isObj(raw)) return
    const type = str(raw.type)
    if (type === 'text' || type === 'thinking') {
      const text = type === 'text' ? str(raw.text) : str(raw.thinking)
      const stream = next.internal.stream
      let draft: StreamBlock | undefined
      if (!parentId && stream) {
        const wanted = type === 'text' ? 'text' : 'thinking'
        const indexes = [...stream.blocks.keys()].sort((a, b) => a - b)
        for (const blockIndex of indexes) {
          const candidate = stream.blocks.get(blockIndex)
          if (candidate && !candidate.finalized && candidate.type === wanted) {
            draft = candidate
            break
          }
        }
      }
      if (draft) {
        draft.finalized = true
        const draftId = draft.itemId
        if (text.trim().length === 0) {
          next = removeTopLevel(next, draftId)
        } else {
          next = updateItem(next, draftId, (item) =>
            item.kind === 'text' || item.kind === 'thinking' ? { ...item, text, streaming: false } : item
          )
        }
      } else if (text.trim().length > 0) {
        next = appendItem(
          next,
          type === 'text'
            ? { kind: 'text', id: `${msg.uuid}:${index}`, ts, text, streaming: false }
            : { kind: 'thinking', id: `${msg.uuid}:${index}`, ts, text, streaming: false },
          parentId
        )
      }
      lastKind = type === 'text' ? 'responding' : 'thinking'
    } else if (type === 'tool_use' || type === 'server_tool_use' || type === 'mcp_tool_use') {
      next = applyToolUseBlock(next, raw, parentId, ts)
      lastKind = 'tool'
    } else if (type.endsWith('_tool_result') && typeof raw.tool_use_id === 'string') {
      const inner = raw.content
      const failed = isObj(inner) && typeof inner.error_code === 'string'
      next = applyToolResult(
        next,
        raw.tool_use_id,
        failed ? `Error: ${str((inner as Obj).error_code)}` : summariseServerResult(inner),
        failed,
        inner
      )
    }
  })

  if (msg.error) {
    next = appendItem(
      next,
      {
        kind: 'notice',
        id: `${msg.uuid}:error`,
        ts,
        level: 'error',
        text: ASSISTANT_ERRORS[msg.error] ?? ASSISTANT_ERRORS.unknown
      },
      null
    )
  }
  return lastKind === next.activity ? next : { ...next, activity: lastKind }
}

function summariseServerResult(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const lines: string[] = []
    for (const entry of content) {
      if (!isObj(entry)) continue
      if (typeof entry.title === 'string' && typeof entry.url === 'string') {
        lines.push(`${entry.title} - ${entry.url}`)
      } else if (entry.type === 'text') {
        lines.push(str(entry.text))
      }
    }
    return lines.join('\n')
  }
  if (isObj(content)) {
    if (typeof content.stdout === 'string' || typeof content.stderr === 'string') {
      return [str(content.stdout), str(content.stderr)].filter(Boolean).join('\n')
    }
    if (typeof content.url === 'string') return content.url
  }
  return ''
}

function applyUser(
  state: TranscriptState,
  msg: Extract<AgentMessage, { type: 'user' }>,
  ts: number
): TranscriptState {
  const message = msg.message as unknown as Obj
  const content = message.content
  const topLevel = !msg.parent_tool_use_id
  let next = state

  const interruptNotice = (text: string): void => {
    if (topLevel && text.startsWith('[Request interrupted')) {
      next = appendItem(
        next,
        { kind: 'notice', id: nextId(next, 'interrupt'), ts, level: 'info', text: 'Stopped by you.' },
        null
      )
    }
  }

  if (typeof content === 'string') {
    interruptNotice(content)
    return next
  }
  if (!Array.isArray(content)) return next

  for (const raw of content) {
    if (!isObj(raw)) continue
    if (raw.type === 'tool_result' && typeof raw.tool_use_id === 'string') {
      next = applyToolResult(next, raw.tool_use_id, raw.content, raw.is_error === true, msg.tool_use_result)
    } else if (raw.type === 'text') {
      interruptNotice(str(raw.text))
    }
  }
  return next
}

/**
 * Stops whatever is still marked in flight: streaming text ends and unfinished tool
 * calls become "Stopped". With `deep`, everything nested is settled too (the engine is
 * gone). Without it, a finished call's nested items are left alone, because a
 * sub-agent started in the background keeps working after its parent's turn ends.
 */
function settleItems(items: TranscriptItem[], deep: boolean): TranscriptItem[] {
  let copy: TranscriptItem[] | null = null
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    let next: TranscriptItem = item
    if ((item.kind === 'text' || item.kind === 'thinking') && item.streaming) {
      next = { ...item, streaming: false }
    } else if (item.kind === 'tool') {
      const open = item.status === 'streaming' || item.status === 'running'
      const children = (deep || open) && item.children.length > 0 ? settleItems(item.children, deep) : item.children
      if (open || children !== item.children) next = { ...item, children, ...(open ? { status: 'interrupted' as const } : {}) }
    }
    if (next !== item) {
      copy ??= items.slice()
      copy[i] = next
    }
  }
  return copy ?? items
}

function finishTurn(state: TranscriptState, deep = false): TranscriptState {
  state.internal.stream = null
  state.internal.retryNoticeId = null
  const items = settleItems(state.items, deep)
  return items !== state.items || state.activity !== 'idle' ? { ...state, items, activity: 'idle' } : state
}

/** The engine stopped without finishing: settle everything, background work included. */
function applyEnd(state: TranscriptState): TranscriptState {
  const next = finishTurn(state, true)
  if (!next.backgroundTasks.some((task) => task.status === 'running')) return next
  return {
    ...next,
    backgroundTasks: next.backgroundTasks.map((task) => (task.status === 'running' ? { ...task, status: 'stopped' } : task))
  }
}

function applyResult(
  state: TranscriptState,
  msg: Extract<AgentMessage, { type: 'result' }>,
  ts: number
): TranscriptState {
  let next = finishTurn(state)
  const ok = msg.subtype === 'success' && !msg.is_error
  let text = ''
  if (!ok) {
    if (msg.subtype === 'success' && typeof msg.result === 'string') text = msg.result
    else if (Array.isArray(msg.errors) && msg.errors.length > 0) text = msg.errors.join('\n')
    else if (msg.subtype === 'error_max_turns') text = 'Stopped after reaching the turn limit.'
    else if (msg.subtype === 'error_max_budget_usd') text = 'Stopped after reaching the spending limit.'
    else text = 'The turn ended with an error.'
  }
  next = appendItem(
    next,
    {
      kind: 'result',
      id: `${msg.uuid}:result`,
      ts,
      ok,
      subtype: msg.subtype,
      text,
      durationMs: num(msg.duration_ms),
      costUsd: num(msg.total_cost_usd),
      turns: num(msg.num_turns)
    },
    null
  )
  return next
}

function upsertBackgroundTask(
  state: TranscriptState,
  taskId: string,
  patch: Partial<BackgroundTask>
): TranscriptState {
  const index = state.backgroundTasks.findIndex((task) => task.taskId === taskId)
  const backgroundTasks = state.backgroundTasks.slice()
  if (index >= 0) backgroundTasks[index] = { ...backgroundTasks[index], ...patch }
  else {
    backgroundTasks.push({
      taskId,
      description: patch.description ?? 'Background task',
      status: patch.status ?? 'running',
      summary: patch.summary ?? null,
      type: patch.type ?? null
    })
  }
  return { ...state, backgroundTasks }
}

function applySystem(
  state: TranscriptState,
  msg: Extract<AgentMessage, { type: 'system' }>,
  ts: number
): TranscriptState {
  switch (msg.subtype) {
    case 'init':
      return {
        ...state,
        init: {
          model: msg.model,
          cwd: msg.cwd,
          permissionMode: msg.permissionMode,
          tools: msg.tools ?? [],
          slashCommands: msg.slash_commands ?? [],
          skills: msg.skills ?? [],
          mcpServers: (msg.mcp_servers ?? []).map((server) => ({ name: server.name, status: server.status })),
          engineVersion: msg.engine_version ?? '',
          apiKeySource: String(msg.apiKeySource ?? '')
        }
      }
    case 'status': {
      const activity: Activity =
        msg.status === 'compacting' ? 'compacting' : msg.status === 'requesting' ? 'thinking' : state.activity
      return activity === state.activity ? state : { ...state, activity }
    }
    case 'compact_boundary':
      return appendItem(
        state,
        {
          kind: 'compact',
          id: `${msg.uuid}:compact`,
          ts,
          trigger: msg.compact_metadata.trigger,
          preTokens: num(msg.compact_metadata.pre_tokens)
        },
        null
      )
    case 'api_retry': {
      const attempt = `attempt ${msg.attempt} of ${msg.max_retries}`
      const text =
        typeof msg.error_status === 'number'
          ? `The API returned an error (${msg.error_status}); retrying (${attempt}).`
          : `The API did not respond; retrying (${attempt}).`
      const current = state.internal.retryNoticeId
      let next: TranscriptState
      if (current && hasItem(state, current)) {
        next = updateItem(state, current, (item) => (item.kind === 'notice' ? { ...item, text, ts } : item))
      } else {
        const id = nextId(state, 'api-retry')
        state.internal.retryNoticeId = id
        next = appendItem(state, { kind: 'notice', id, ts, level: 'warn', text }, null)
      }
      return { ...next, activity: 'retrying' }
    }
    case 'informational':
      if (msg.level === 'info') return state
      return appendItem(
        state,
        {
          kind: 'notice',
          id: `${msg.uuid}:info`,
          ts,
          level: msg.level === 'warning' ? 'warn' : 'info',
          text: msg.content
        },
        null
      )
    case 'local_command_output':
      return appendItem(
        state,
        { kind: 'text', id: `${msg.uuid}:local`, ts, text: msg.content, streaming: false },
        null
      )
    case 'notification':
      return appendItem(
        state,
        { kind: 'notice', id: `${msg.uuid}:note`, ts, level: 'info', text: msg.text },
        null
      )
    case 'permission_denied':
      return updateTool(state, msg.tool_use_id, (tool) => ({
        ...tool,
        status: 'denied',
        result: tool.result ?? { text: msg.message, isError: true, imageCount: 0, structured: null }
      }))
    case 'task_started':
      if (msg.skip_transcript || msg.ambient) return state
      return upsertBackgroundTask(state, msg.task_id, {
        description: msg.description,
        status: 'running',
        type: msg.task_type ?? null
      })
    case 'task_progress':
      return state.backgroundTasks.some((task) => task.taskId === msg.task_id)
        ? upsertBackgroundTask(state, msg.task_id, {
            description: msg.description,
            summary: msg.summary ?? null
          })
        : state
    case 'task_notification':
      return state.backgroundTasks.some((task) => task.taskId === msg.task_id)
        ? upsertBackgroundTask(state, msg.task_id, { status: msg.status, summary: msg.summary })
        : state
    default:
      return state
  }
}

function applyAgentMessage(state: TranscriptState, msg: AgentMessage, ts: number): TranscriptState {
  const uuid = (msg as { uuid?: string }).uuid
  if (typeof uuid === 'string' && msg.type !== 'stream_event') {
    if (state.internal.seen.has(uuid)) return state
    state.internal.seen.add(uuid)
  }
  switch (msg.type) {
    case 'assistant':
      return applyAssistant(state, msg, ts)
    case 'user':
      return applyUser(state, msg, ts)
    case 'result':
      return applyResult(state, msg, ts)
    case 'system':
      return applySystem(state, msg, ts)
    case 'stream_event':
      return applyPartial(state, msg)
    case 'tool_progress':
      return updateTool(state, msg.tool_use_id, (tool) => {
        const nextElapsed = msg.elapsed_time_seconds
        const delta = typeof msg.output_delta === 'string' ? msg.output_delta : ''
        const nextLive = delta ? ((tool.liveOutput ?? '') + delta).slice(-60_000) : tool.liveOutput
        if (tool.elapsedSec === nextElapsed && nextLive === tool.liveOutput) return tool
        return {
          ...tool,
          elapsedSec: nextElapsed,
          ...(nextLive !== undefined ? { liveOutput: nextLive } : {})
        }
      })
    case 'prompt_suggestion':
      return { ...state, suggestion: msg.suggestion }
    case 'auth_status':
      return msg.error
        ? appendItem(
            state,
            { kind: 'notice', id: `${msg.uuid}:auth`, ts, level: 'error', text: msg.error },
            null
          )
        : state
    default:
      return state
  }
}

// ---------------------------------------------------------------- public reducers

export function applyEntry(state: TranscriptState, entry: LogEntry): TranscriptState {
  let next: TranscriptState
  switch (entry.kind) {
    case 'user':
      state.internal.retryNoticeId = null
      next = appendItem(
        state,
        {
          kind: 'user',
          id: entry.id,
          ts: entry.ts,
          text: entry.text,
          images: entry.images,
          ...(entry.attachments ? { attachments: entry.attachments } : {})
        },
        null
      )
      next = { ...next, activity: 'thinking', suggestion: null }
      break
    case 'end':
      next = applyEnd(state)
      break
    case 'agent':
    case 'sdk':
      next = applyAgentMessage(state, entry.message, entry.ts)
      break
    case 'permission':
      next = updateTool(state, entry.toolUseId, (tool) => ({ ...tool, decision: entry.decision }))
      break
    case 'notice':
      next = appendItem(
        state,
        { kind: 'notice', id: `notice-${entry.seq}`, ts: entry.ts, level: entry.level, text: entry.text },
        null
      )
      break
    default:
      next = state
  }
  if (entry.seq > next.lastSeq) next = next === state ? { ...state, lastSeq: entry.seq } : { ...next, lastSeq: entry.seq }
  return next
}

/** Applies one live streaming delta. Deltas are never persisted. */
export function applyPartial(state: TranscriptState, msg: AgentPartialMessage): TranscriptState {
  if (msg.parent_tool_use_id) return state
  const event = msg.event as unknown as Obj
  const type = str(event.type)
  const { internal } = state
  const ts = Date.now()

  if (type === 'message_start') {
    const message = isObj(event.message) ? event.message : {}
    internal.stream = { messageId: str(message.id), blocks: new Map() }
    return state.activity === 'thinking' ? state : { ...state, activity: 'thinking' }
  }
  const stream = internal.stream
  if (!stream) return state

  if (type === 'content_block_start') {
    const index = num(event.index, -1)
    const block = isObj(event.content_block) ? event.content_block : {}
    const blockType = str(block.type)
    if (index < 0) return state
    if (blockType === 'text' || blockType === 'thinking') {
      let itemId = `stream:${stream.messageId}:${index}`
      if (internal.parents.has(itemId)) itemId = nextId(state, `stream:${stream.messageId}:${index}`)
      stream.blocks.set(index, { itemId, type: blockType, finalized: false })
      const initial = blockType === 'text' ? str(block.text) : str(block.thinking)
      const next = appendItem(
        state,
        blockType === 'text'
          ? { kind: 'text', id: itemId, ts, text: initial, streaming: true }
          : { kind: 'thinking', id: itemId, ts, text: initial, streaming: true },
        null
      )
      return { ...next, activity: blockType === 'text' ? 'responding' : 'thinking' }
    }
    if (blockType === 'tool_use' || blockType === 'server_tool_use' || blockType === 'mcp_tool_use') {
      const itemId = str(block.id)
      if (!itemId) return state
      stream.blocks.set(index, { itemId, type: 'tool', finalized: false })
      const actor = typeof block.actor === 'string' && block.actor ? block.actor : null
      const next = appendItem(
        state,
        {
          kind: 'tool',
          id: itemId,
          ts,
          name: str(block.name, 'tool'),
          input: {},
          inputJson: '',
          status: 'streaming',
          result: null,
          elapsedSec: null,
          decision: null,
          actor,
          children: []
        },
        null
      )
      return { ...next, activity: 'tool' }
    }
    return state
  }

  if (type === 'content_block_delta') {
    const draft = stream.blocks.get(num(event.index, -1))
    if (!draft || draft.finalized) return state
    const delta = isObj(event.delta) ? event.delta : {}
    const deltaType = str(delta.type)
    if (deltaType === 'text_delta' && draft.type === 'text') {
      const chunk = str(delta.text)
      return chunk
        ? updateItem(state, draft.itemId, (item) => (item.kind === 'text' ? { ...item, text: item.text + chunk } : item))
        : state
    }
    if (deltaType === 'thinking_delta' && draft.type === 'thinking') {
      const chunk = str(delta.thinking)
      return chunk
        ? updateItem(state, draft.itemId, (item) =>
            item.kind === 'thinking' ? { ...item, text: item.text + chunk } : item
          )
        : state
    }
    if (deltaType === 'input_json_delta' && draft.type === 'tool') {
      const chunk = str(delta.partial_json)
      return chunk
        ? updateTool(state, draft.itemId, (tool) => ({ ...tool, inputJson: tool.inputJson + chunk }))
        : state
    }
    return state
  }

  if (type === 'content_block_stop') {
    const draft = stream.blocks.get(num(event.index, -1))
    if (!draft || draft.finalized || draft.type === 'tool') return state
    draft.finalized = true
    return updateItem(state, draft.itemId, (item) =>
      (item.kind === 'text' || item.kind === 'thinking') && item.streaming ? { ...item, streaming: false } : item
    )
  }

  if (type === 'message_stop') {
    internal.stream = null
  }
  return state
}

// ---------------------------------------------------------------- selectors

export function countTools(items: readonly TranscriptItem[]): number {
  let count = 0
  for (const item of items) if (item.kind === 'tool') count += 1 + countTools(item.children)
  return count
}

export function findTool(items: readonly TranscriptItem[], id: string): ToolItem | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind !== 'tool') continue
    if (item.id === id) return item
    const nested = findTool(item.children, id)
    if (nested) return nested
  }
  return null
}
