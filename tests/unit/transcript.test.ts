import { describe, expect, it } from 'vitest'
import {
  applyEntry,
  applyPartial,
  buildTranscript,
  createTranscript,
  findTool,
  type ToolItem,
  type TranscriptState
} from '../../src/shared/transcript'
import type { AgentMessage, AgentPartialMessage, LogEntry } from '../../src/shared/types'

let seq = 0
let uuid = 0
const nextUuid = (): string => `00000000-0000-4000-8000-${String(++uuid).padStart(12, '0')}`

function agentEntry(message: Record<string, unknown>): LogEntry {
  return {
    seq: ++seq,
    ts: 1000 + seq,
    kind: 'agent',
    message: { uuid: nextUuid(), session_id: 'engine-1', ...message } as unknown as AgentMessage
  }
}

function userEntry(text: string): LogEntry {
  return { seq: ++seq, ts: 1000 + seq, kind: 'user', id: `u-${seq}`, text, images: [] }
}

function assistant(messageId: string, block: Record<string, unknown>, parent: string | null = null): LogEntry {
  return agentEntry({
    type: 'assistant',
    parent_tool_use_id: parent,
    message: { id: messageId, type: 'message', role: 'assistant', content: [block], usage: {} }
  })
}

function toolResult(toolUseId: string, content: unknown, isError = false, structured?: unknown, parent: string | null = null): LogEntry {
  return agentEntry({
    type: 'user',
    parent_tool_use_id: parent,
    tool_use_result: structured,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }] }
  })
}

function result(ok = true): LogEntry {
  return agentEntry({
    type: 'result',
    subtype: ok ? 'success' : 'error_during_execution',
    is_error: !ok,
    duration_ms: 1500,
    duration_api_ms: 1200,
    num_turns: 2,
    stop_reason: 'end_turn',
    total_cost_usd: 0.25,
    usage: {},
    modelUsage: {},
    ...(ok ? { result: 'done' } : { errors: ['boom'] })
  })
}

function partial(event: Record<string, unknown>): AgentPartialMessage {
  return { type: 'stream_event', event, parent_tool_use_id: null, uuid: nextUuid(), session_id: 'engine-1' } as unknown as AgentPartialMessage
}

function run(entries: LogEntry[], start: TranscriptState = createTranscript()): TranscriptState {
  return entries.reduce(applyEntry, start)
}

function tool(state: TranscriptState, id: string): ToolItem {
  const found = findTool(state.items, id)
  if (!found) throw new Error(`no tool ${id}`)
  return found
}

describe('transcript reducer', () => {
  it('turns a streamed reply into one finished text item', () => {
    let state = run([userEntry('Hi')])
    expect(state.activity).toBe('thinking')
    state = applyPartial(state, partial({ type: 'message_start', message: { id: 'm1' } }))
    state = applyPartial(state, partial({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
    for (const word of ['Hello ', 'there, ', 'friend.']) {
      state = applyPartial(state, partial({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } }))
    }
    const streaming = state.items.at(-1)
    expect(streaming).toMatchObject({ kind: 'text', text: 'Hello there, friend.', streaming: true })
    expect(state.activity).toBe('responding')

    state = applyEntry(state, assistant('m1', { type: 'text', text: 'Hello there, friend.' }))
    state = applyPartial(state, partial({ type: 'content_block_stop', index: 0 }))
    const texts = state.items.filter((item) => item.kind === 'text')
    expect(texts).toHaveLength(1)
    expect(texts[0]).toMatchObject({ text: 'Hello there, friend.', streaming: false })
  })

  it('never streams a later message into an earlier item, even without message_start', () => {
    let state = run([userEntry('Go')])
    state = applyPartial(state, partial({ type: 'message_start', message: { id: 'mA' } }))
    state = applyPartial(state, partial({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
    state = applyPartial(state, partial({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'First.' } }))
    state = applyEntry(state, assistant('mA', { type: 'text', text: 'First.' }))
    state = applyPartial(state, partial({ type: 'content_block_stop', index: 0 }))
    state = applyPartial(state, partial({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
    state = applyPartial(state, partial({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Second.' } }))
    state = applyEntry(state, assistant('mB', { type: 'text', text: 'Second.' }))
    state = applyPartial(state, partial({ type: 'content_block_stop', index: 0 }))
    const texts = state.items.flatMap((item) => (item.kind === 'text' ? [item.text] : []))
    expect(texts).toEqual(['First.', 'Second.'])
    expect(state.items.every((item) => item.kind !== 'text' || !item.streaming)).toBe(true)
  })

  it('keeps unchanged items identical so they can be memoised', () => {
    let state = run([userEntry('Hi')])
    const user = state.items[0]
    state = applyPartial(state, partial({ type: 'message_start', message: { id: 'm2' } }))
    state = applyPartial(state, partial({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
    state = applyPartial(state, partial({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'a' } }))
    expect(state.items[0]).toBe(user)
    const before = state
    state = applyPartial(state, partial({ type: 'content_block_delta', index: 7, delta: { type: 'text_delta', text: 'x' } }))
    expect(state).toBe(before)
  })

  it('pairs a tool call with its result and preserves external MCP actor labels', () => {
    const state = run([
      userEntry('List files'),
      assistant('m3', { type: 'tool_use', id: 'toolu_1', name: 'Shell', input: { command: 'ls' }, actor: 'External MCP' }),
      toolResult('toolu_1', 'a.txt\nb.txt')
    ])
    const sh = tool(state, 'toolu_1')
    expect(sh.status).toBe('done')
    expect(sh.actor).toBe('External MCP')
    expect(sh.input).toEqual({ command: 'ls' })
    expect(sh.result).toMatchObject({ text: 'a.txt\nb.txt', isError: false })
  })

  it('streams tool input and then settles it from the complete message', () => {
    let state = run([userEntry('Edit')])
    state = applyPartial(state, partial({ type: 'message_start', message: { id: 'm4' } }))
    state = applyPartial(state, partial({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_2', name: 'Edit', input: {} } }))
    state = applyPartial(state, partial({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"file_path":' } }))
    expect(tool(state, 'toolu_2')).toMatchObject({ status: 'streaming', inputJson: '{"file_path":' })
    state = applyEntry(state, assistant('m4', { type: 'tool_use', id: 'toolu_2', name: 'Edit', input: { file_path: '/x' } }))
    expect(tool(state, 'toolu_2')).toMatchObject({ status: 'running', inputJson: '', input: { file_path: '/x' } })
    expect(state.items.filter((item) => item.kind === 'tool')).toHaveLength(1)
  })

  it('fills the task list from TodoWrite and from TaskCreate / TaskUpdate', () => {
    let state = run([
      userEntry('Plan'),
      assistant('m5', {
        type: 'tool_use',
        id: 'toolu_3',
        name: 'TodoWrite',
        input: {
          todos: [
            { content: 'One', status: 'completed', activeForm: 'Doing one' },
            { content: 'Two', status: 'in_progress', activeForm: 'Doing two' }
          ]
        }
      })
    ])
    expect(state.tasks.map((task) => [task.subject, task.status])).toEqual([
      ['One', 'completed'],
      ['Two', 'in_progress']
    ])

    state = createTranscript()
    state = run(
      [
        assistant('m6', { type: 'tool_use', id: 'toolu_4', name: 'TaskCreate', input: { subject: 'Write tests', description: 'd' } }),
        toolResult('toolu_4', 'Task #7 created', false, { task: { id: '7', subject: 'Write tests' } }),
        assistant('m7', { type: 'tool_use', id: 'toolu_5', name: 'TaskUpdate', input: { taskId: '7', status: 'in_progress' } })
      ],
      state
    )
    expect(state.tasks).toEqual([{ id: '7', subject: 'Write tests', status: 'in_progress', activeForm: null }])

    state = applyEntry(state, assistant('m8', { type: 'tool_use', id: 'toolu_6', name: 'TaskUpdate', input: { taskId: '7', status: 'deleted' } }))
    expect(state.tasks).toEqual([])
  })

  it('shows a denied call as denied', () => {
    const state = run([
      userEntry('Delete'),
      assistant('m9', { type: 'tool_use', id: 'toolu_7', name: 'Shell', input: { command: 'rm -rf build' } }),
      { seq: ++seq, ts: 1, kind: 'permission', requestId: 'r1', toolUseId: 'toolu_7', toolName: 'Shell', decision: 'deny' },
      toolResult('toolu_7', 'The user declined this action.', true)
    ])
    expect(tool(state, 'toolu_7')).toMatchObject({ status: 'denied', decision: 'deny' })
  })

  it('nests sub-agent messages under the call that started them', () => {
    const state = run([
      assistant('m13', { type: 'tool_use', id: 'toolu_10', name: 'Agent', input: { description: 'Look around', prompt: 'p' } }),
      assistant('sub1', { type: 'text', text: 'Sub-agent reporting' }, 'toolu_10'),
      assistant('sub2', { type: 'tool_use', id: 'toolu_11', name: 'Grep', input: { pattern: 'x' } }, 'toolu_10'),
      toolResult('toolu_11', 'found', false, undefined, 'toolu_10'),
      toolResult('toolu_10', 'All done')
    ])
    expect(state.items.filter((item) => item.kind === 'tool')).toHaveLength(1)
    const agentCall = tool(state, 'toolu_10')
    expect(agentCall.status).toBe('done')
    expect(agentCall.children.map((child) => child.kind)).toEqual(['text', 'tool'])
    expect(tool(state, 'toolu_11')).toMatchObject({ status: 'done', result: { text: 'found' } })
  })

  it('records the session init and compaction', () => {
    const state = run([
      agentEntry({
        type: 'system',
        subtype: 'init',
        model: 'anthropic:claude-sonnet-4-6',
        cwd: '/p',
        permissionMode: 'default',
        tools: ['Shell'],
        slash_commands: ['compact'],
        skills: [],
        mcp_servers: [{ name: 'files', status: 'connected' }],
        engine_version: 'dre-native/0.2.0',
        apiKeySource: 'ANTHROPIC_API_KEY'
      }),
      agentEntry({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 150000 } })
    ])
    expect(state.init).toMatchObject({
      model: 'anthropic:claude-sonnet-4-6',
      engineVersion: 'dre-native/0.2.0',
      mcpServers: [{ name: 'files', status: 'connected' }]
    })
    expect(state.items.at(-1)).toMatchObject({ kind: 'compact', trigger: 'auto', preTokens: 150000 })
  })

  it('rebuilds the same items from legacy sdk logs as well as native agent logs', () => {
    seq = 0
    const firstAssistant = assistant('m20', { type: 'text', text: 'On it.' })
    const legacyEntry: LogEntry =
      firstAssistant.kind === 'agent' ? { ...firstAssistant, kind: 'sdk' } : firstAssistant
    const log: LogEntry[] = [
      userEntry('Do the thing'),
      legacyEntry,
      assistant('m20', { type: 'tool_use', id: 'toolu_20', name: 'Shell', input: { command: 'echo hi' } }),
      toolResult('toolu_20', 'hi'),
      assistant('m21', { type: 'text', text: 'Done.' }),
      result(true)
    ]
    let live = createTranscript()
    for (const entry of log) live = applyEntry(live, entry)
    const rebuilt = buildTranscript(log)
    expect(rebuilt.items).toEqual(live.items)
    expect(rebuilt.lastSeq).toBe(log.at(-1)?.seq)
  })
})
