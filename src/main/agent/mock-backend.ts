// A scripted stand-in for the real engine. It emits the same vendor-neutral message
// shapes with canned content, so the whole UI (streaming, tool cards, approvals,
// questions, plans, tasks) can be exercised without credentials or network access.
// Enabled with DRE_CODE_MOCK=1.

import { randomUUID } from 'node:crypto'
import type { AgentMessage, AgentPromptMessage, PermissionMode, PermissionSuggestion } from '@shared/types'
import type { AgentBackend, BackendStartOptions } from './backend'

const FAST = process.env.DRE_CODE_MOCK_FAST === '1'
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, FAST ? 1 : ms))

function promptText(message: AgentPromptMessage): string {
  const content = message.message.content
  if (typeof content === 'string') return content
  return content
    .map((block) => (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join(' ')
    .trim()
}

export function createMockBackend(options: BackendStartOptions): AgentBackend {
  const { callbacks } = options
  const sessionId = options.resume ?? randomUUID()
  let mode: PermissionMode = options.permissionMode
  let model = options.model ?? 'demo:demo-large'
  let closed = false
  let interrupted = false
  let abort = new AbortController()
  let chain: Promise<void> = Promise.resolve()
  let cost = 0

  const emit = (message: Record<string, unknown>): void => {
    if (!closed) callbacks.onMessage({ ...message, uuid: randomUUID(), session_id: sessionId } as unknown as AgentMessage)
  }
  const partial = (event: Record<string, unknown>): void =>
    emit({ type: 'stream_event', event, parent_tool_use_id: null })
  const assistant = (messageId: string, block: Record<string, unknown>): void =>
    emit({
      type: 'assistant',
      parent_tool_use_id: null,
      message: {
        id: messageId,
        type: 'message',
        role: 'assistant',
        model,
        content: [block],
        stop_reason: null,
        usage: { input_tokens: 4200, output_tokens: 180, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
      }
    })
  const toolResult = (toolUseId: string, content: string, isError = false, structured?: unknown): void =>
    emit({
      type: 'user',
      parent_tool_use_id: null,
      tool_use_result: structured,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError }] }
    })

  const stopped = (): boolean => closed || interrupted

  let openMessage = ''
  const begin = (messageId: string): void => {
    if (messageId === openMessage) return
    openMessage = messageId
    partial({ type: 'message_start', message: { id: messageId } })
  }

  async function say(messageId: string, index: number, text: string): Promise<void> {
    begin(messageId)
    partial({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
    for (const word of text.split(/(?<=\s)/)) {
      if (stopped()) break
      partial({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: word } })
      await pause(18)
    }
    assistant(messageId, { type: 'text', text })
    partial({ type: 'content_block_stop', index })
  }

  /** Streams a tool call, asks for approval when the mode requires it, returns whether it may run. */
  async function callTool(
    messageId: string,
    index: number,
    name: string,
    input: Record<string, unknown>,
    asks: boolean,
    suggestions?: PermissionSuggestion[]
  ): Promise<{ id: string; allowed: boolean; input: Record<string, unknown>; denial: string }> {
    const id = `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    begin(messageId)
    partial({ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } })
    partial({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } })
    await pause(60)
    assistant(messageId, { type: 'tool_use', id, name, input })
    partial({ type: 'content_block_stop', index })
    if (!asks || mode === 'bypassPermissions') return { id, allowed: true, input, denial: '' }
    const decision = await callbacks.onPermission(name, input, {
      signal: abort.signal,
      toolUseID: id,
      requestId: randomUUID(),
      suggestions
    })
    if (decision.behavior === 'allow') {
      if (decision.setMode) mode = decision.setMode
      return { id, allowed: true, input: decision.updatedInput ?? input, denial: '' }
    }
    return { id, allowed: false, input, denial: decision.message }
  }

  function finish(ok: boolean, text: string, started: number): void {
    cost += 0.0123
    emit({
      type: 'result',
      subtype: ok ? 'success' : 'error_during_execution',
      is_error: !ok,
      duration_ms: Date.now() - started,
      duration_api_ms: Date.now() - started,
      num_turns: 1,
      stop_reason: ok ? 'end_turn' : null,
      total_cost_usd: cost,
      usage: { input_tokens: 4200, output_tokens: 180, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: {
        [model]: {
          inputTokens: 4200,
          outputTokens: 180,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          contextWindow: 200000
        }
      },
      ...(ok ? { result: text } : { errors: [text] })
    })
  }

  async function runTurn(text: string): Promise<void> {
    const started = Date.now()
    interrupted = false
    abort = new AbortController()
    emit({
      type: 'system',
      subtype: 'init',
      apiKeySource: 'demo',
      engine_version: 'demo',
      cwd: options.cwd,
      tools: ['Bash', 'Shell', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite', 'AskUserQuestion', 'ExitPlanMode'],
      mcp_servers: [],
      model,
      permissionMode: mode,
      slash_commands: ['ask', 'plan', 'compact', 'clear', 'error'],
      skills: []
    })
    const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    openMessage = ''
    begin(messageId)
    await pause(250)

    const lower = text.toLowerCase()
    if (lower.includes('/error')) {
      emit({
        type: 'assistant',
        parent_tool_use_id: null,
        error: 'rate_limit',
        message: { id: messageId, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: {} }
      })
      finish(false, 'The demo engine was asked to fail.', started)
      return
    }

    if (lower.includes('/ask')) {
      await say(messageId, 0, 'Before I start, one thing I need to know.')
      const question = {
        questions: [
          {
            question: 'Which test runner should the new tests use?',
            header: 'Test runner',
            multiSelect: false,
            options: [
              { label: 'Vitest', description: 'Fast, shares the Vite config.' },
              { label: 'Jest', description: 'Widely used, larger ecosystem.' }
            ]
          }
        ]
      }
      const asked = await callTool(messageId, 1, 'AskUserQuestion', question, true)
      if (stopped()) return interruptedResult(started)
      const answers = (asked.input.answers ?? {}) as Record<string, unknown>
      const picked = asked.allowed ? String(Object.values(answers)[0] ?? 'no answer') : 'no answer'
      toolResult(asked.id, asked.allowed ? `User answered: ${picked}` : asked.denial, !asked.allowed)
      await say(`${messageId}b`, 0, asked.allowed ? `Got it, I will set the tests up with ${picked}.` : 'Understood, I will hold off.')
      finish(true, 'done', started)
      return
    }

    if (lower.includes('/plan') || mode === 'plan') {
      await say(messageId, 0, 'Here is how I would approach it.')
      const plan =
        '## Plan\n\n1. Read `src/index.ts` to see how the app starts.\n2. Add a `--version` flag and print the package version.\n3. Cover it with a unit test and run the suite.'
      const proposed = await callTool(messageId, 1, 'ExitPlanMode', { plan }, true)
      if (stopped()) return interruptedResult(started)
      toolResult(proposed.id, proposed.allowed ? 'Plan approved.' : proposed.denial, !proposed.allowed)
      await say(
        `${messageId}b`,
        0,
        proposed.allowed ? 'Plan approved. Send a message when you want me to start.' : 'I will revise the plan with that in mind.'
      )
      finish(true, 'done', started)
      return
    }

    await say(messageId, 0, `I will look at the project and then make the change you asked for: "${text.slice(0, 80)}".`)
    if (stopped()) return interruptedResult(started)

    const todo = await callTool(
      messageId,
      1,
      'TodoWrite',
      {
        todos: [
          { content: 'Inspect the project', status: 'in_progress', activeForm: 'Inspecting the project' },
          { content: 'Apply the change', status: 'pending', activeForm: 'Applying the change' },
          { content: 'Run the tests', status: 'pending', activeForm: 'Running the tests' }
        ]
      },
      false
    )
    toolResult(todo.id, 'Tasks updated.')

    const listing = await callTool(
      messageId,
      2,
      'Bash',
      { command: 'git status --short', description: 'Show working tree status' },
      mode === 'default' || mode === 'acceptEdits',
      [
        { scope: 'session', toolName: 'Bash', pattern: 'git status', label: 'Allow "git status" in this session' },
        { scope: 'project', toolName: 'Bash', pattern: 'git status', label: 'Always allow "git status" in this project' }
      ]
    )
    if (stopped()) return interruptedResult(started)
    toolResult(listing.id, listing.allowed ? ' M src/index.ts\n?? notes.md' : listing.denial, !listing.allowed)
    if (!listing.allowed) {
      await say(`${messageId}b`, 0, 'I did not run that command. Tell me how you would like to proceed.')
      finish(true, 'done', started)
      return
    }

    const edit = await callTool(
      `${messageId}b`,
      0,
      'Edit',
      {
        file_path: `${options.cwd.replace(/\\/g, '/')}/src/index.ts`,
        old_string: "console.log('hello')\n",
        new_string: "console.log('hello from DRE Code')\nconsole.log('ready')\n"
      },
      mode === 'default'
    )
    if (stopped()) return interruptedResult(started)
    toolResult(edit.id, edit.allowed ? 'The file has been updated.' : edit.denial, !edit.allowed)

    const done = await callTool(
      `${messageId}b`,
      1,
      'TodoWrite',
      {
        todos: [
          { content: 'Inspect the project', status: 'completed', activeForm: 'Inspecting the project' },
          { content: 'Apply the change', status: 'completed', activeForm: 'Applying the change' },
          { content: 'Run the tests', status: 'in_progress', activeForm: 'Running the tests' }
        ]
      },
      false
    )
    toolResult(done.id, 'Tasks updated.')

    await say(
      `${messageId}c`,
      0,
      "Done. I updated `src/index.ts`:\n\n```ts\nconsole.log('hello from DRE Code')\nconsole.log('ready')\n```\n\n- The greeting now names the app.\n- A second line confirms start-up.\n\nThis is the **demo engine**, so nothing on disk was actually changed."
    )
    finish(true, 'done', started)
  }

  function interruptedResult(started: number): void {
    emit({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
    finish(false, 'Interrupted.', started)
  }

  return {
    send(message) {
      const text = promptText(message)
      chain = chain
        .then(() => (closed ? undefined : runTurn(text)))
        .catch((error) => {
          callbacks.onStderr(String(error))
        })
    },
    async interrupt() {
      interrupted = true
      abort.abort()
    },
    async setPermissionMode(next) {
      mode = next
    },
    async setModel(next) {
      model = next ?? 'demo:demo-large'
    },
    async describe() {
      return {
        credential: 'api_key',
        models: [
          {
            value: 'demo:demo-large',
            providerId: 'demo',
            providerName: 'Demo',
            modelId: 'demo-large',
            displayName: 'Demo Large',
            description: 'Scripted demo engine',
            contextWindow: 200_000,
            supportsImages: true,
            supportsReasoning: true
          },
          {
            value: 'demo:demo-small',
            providerId: 'demo',
            providerName: 'Demo',
            modelId: 'demo-small',
            displayName: 'Demo Small',
            description: 'Scripted demo engine, shorter replies',
            contextWindow: 128_000,
            supportsImages: true,
            supportsReasoning: false
          }
        ],
        commands: [
          { name: 'ask', description: 'Demo: the agent asks a question', argumentHint: '' },
          { name: 'plan', description: 'Demo: the agent proposes a plan', argumentHint: '' },
          { name: 'error', description: 'Demo: the turn fails', argumentHint: '' }
        ]
      }
    },
    close() {
      closed = true
      abort.abort()
    }
  }
}
