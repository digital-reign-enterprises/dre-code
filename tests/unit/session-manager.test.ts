import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => {
  process.env.DRE_CODE_MOCK_FAST = '1'
  return { userData: '' }
})

vi.mock('electron', () => ({
  app: { getPath: () => state.userData, getVersion: () => '0.2.0-test' },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => ''
  }
}))

import { createMockBackend } from '../../src/main/agent/mock-backend'
import { SessionManager, type SessionManagerDeps } from '../../src/main/agent/session-manager'
import { SettingsStore } from '../../src/main/settings'
import { buildTranscript, findTool } from '../../src/shared/transcript'
import type { PermissionRequest, SessionEvent, SessionMeta } from '../../src/shared/types'

async function waitFor(check: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface Harness {
  manager: SessionManager
  settings: SettingsStore
  events: SessionEvent[]
  notifications: string[]
  removed: string[]
  latest(sessionId: string): SessionMeta
  pendingRequests(): PermissionRequest[]
}

async function makeHarness(overrides: Partial<SessionManagerDeps> = {}): Promise<Harness> {
  const settings = new SettingsStore()
  await settings.load()
  const events: SessionEvent[] = []
  const notifications: string[] = []
  const removed: string[] = []
  const open = new Map<string, PermissionRequest>()
  const manager = new SessionManager({
    settings,
    mock: true,
    backendFactory: createMockBackend,
    emit: (event) => {
      events.push(event)
      if (event.type === 'permission_request') open.set(event.request.requestId, event.request)
      if (event.type === 'permission_closed') open.delete(event.requestId)
    },
    notify: (_session, kind) => notifications.push(kind),
    createWorktree: async () => {
      throw new Error('not used in these tests')
    },
    removeWorktreeIfClean: async () => false,
    onSessionRemoved: (sessionId) => removed.push(sessionId),
    ...overrides
  })
  await manager.load()
  return {
    manager,
    settings,
    events,
    notifications,
    removed,
    latest: (sessionId) => manager.list().find((session) => session.id === sessionId) as SessionMeta,
    pendingRequests: () => [...open.values()]
  }
}

function isResultEntry(event: SessionEvent): boolean {
  return (
    event.type === 'log' &&
    (event.entry.kind === 'agent' || event.entry.kind === 'sdk') &&
    event.entry.message.type === 'result'
  )
}

async function runTurn(
  harness: Harness,
  sessionId: string,
  text: string,
  answer: (request: PermissionRequest) => void
): Promise<void> {
  const answered = new Set<string>()
  const resultsBefore = harness.events.filter(isResultEntry).length
  await harness.manager.send(sessionId, { text })
  await waitFor(() => {
    for (const request of harness.pendingRequests()) {
      if (!answered.has(request.requestId)) {
        answered.add(request.requestId)
        answer(request)
      }
    }
    const results = harness.events.filter(isResultEntry).length
    return results > resultsBefore && harness.latest(sessionId).status !== 'running'
  }, `the turn "${text}" to finish`)
}

describe('SessionManager with the demo engine', () => {
  let project = ''
  let harness: Harness

  beforeEach(async () => {
    state.userData = mkdtempSync(join(tmpdir(), 'dre-unit-data-'))
    project = mkdtempSync(join(tmpdir(), 'dre-unit-project-'))
    harness = await makeHarness()
  })

  afterEach(async () => {
    await harness.manager.dispose()
    rmSync(state.userData, { recursive: true, force: true, maxRetries: 3 })
    rmSync(project, { recursive: true, force: true, maxRetries: 3 })
  })

  it('refuses a folder that does not exist', async () => {
    await expect(harness.manager.create({ cwd: join(project, 'missing') })).rejects.toThrow(/does not exist/)
  })

  it('runs a turn end to end when every tool call is approved', async () => {
    const session = await harness.manager.create({ cwd: project })
    expect(session.status).toBe('idle')
    expect(session.permissionMode).toBe('default')

    await runTurn(harness, session.id, 'Add a start-up message\nwith details', (request) => {
      harness.manager.respondPermission(session.id, request.requestId, { behavior: 'allow', scope: 'once' })
    })

    const meta = harness.latest(session.id)
    expect(meta.status).toBe('idle')
    expect(meta.title).toBe('Add a start-up message')
    expect(meta.engineSessionId).toMatch(/[0-9a-f-]{36}/)
    expect(meta.stats.turns).toBe(1)
    expect(meta.stats.costUsd).toBeGreaterThan(0)
    expect(meta.stats.contextWindow).toBe(200000)
    expect(meta.unread).toBe(true)
    expect(harness.notifications).toContain('needs_input')
    expect(harness.notifications).toContain('done')

    const snapshot = await harness.manager.open(session.id)
    expect(snapshot.session.unread).toBe(false)
    expect(snapshot.pendingPermissions).toHaveLength(0)
    expect(snapshot.capabilities?.models.length).toBeGreaterThan(0)

    const transcript = buildTranscript(snapshot.log)
    const kinds = transcript.items.map((item) => item.kind)
    expect(kinds[0]).toBe('user')
    expect(kinds.at(-1)).toBe('result')
    const tools = transcript.items.filter((item) => item.kind === 'tool')
    expect(tools.map((tool) => (tool.kind === 'tool' ? tool.name : ''))).toEqual(['TodoWrite', 'Bash', 'Edit', 'TodoWrite'])
    for (const tool of tools) if (tool.kind === 'tool') expect(tool.status).toBe('done')
    expect(transcript.tasks.map((task) => task.status)).toEqual(['completed', 'completed', 'in_progress'])
    expect(transcript.activity).toBe('idle')
    expect(
      snapshot.log.some((entry) => (entry.kind === 'agent' || entry.kind === 'sdk') && entry.message.type === 'stream_event')
    ).toBe(false)
    for (let i = 1; i < snapshot.log.length; i++) expect(snapshot.log[i].seq).toBeGreaterThan(snapshot.log[i - 1].seq)
  })

  it('records a denial and tells the engine why', async () => {
    const session = await harness.manager.create({ cwd: project })
    await runTurn(harness, session.id, 'Try something', (request) => {
      harness.manager.respondPermission(session.id, request.requestId, {
        behavior: 'deny',
        message: 'Use a read-only command instead.'
      })
    })
    const snapshot = await harness.manager.open(session.id)
    const decisions = snapshot.log.filter((entry) => entry.kind === 'permission')
    expect(decisions).toHaveLength(1)
    expect(decisions[0].kind === 'permission' && decisions[0].decision).toBe('deny')

    const transcript = buildTranscript(snapshot.log)
    const bash = transcript.items.find((item) => item.kind === 'tool' && item.name === 'Bash')
    expect(bash && bash.kind === 'tool' ? bash.status : null).toBe('denied')
    expect(bash && bash.kind === 'tool' ? bash.result?.text : null).toBe('Use a read-only command instead.')
    expect(harness.latest(session.id).status).toBe('idle')
  })

  it('supports session and project approval scopes when suggested rules exist', async () => {
    const session = await harness.manager.create({ cwd: project })
    const seen: PermissionRequest[] = []
    await runTurn(harness, session.id, 'Go ahead', (request) => {
      seen.push(request)
      harness.manager.respondPermission(session.id, request.requestId, { behavior: 'allow', scope: 'project' })
    })
    const bash = seen.find((request) => request.toolName === 'Bash')
    const edit = seen.find((request) => request.toolName === 'Edit')
    expect(bash?.canAlwaysAllow).toBe(true)
    expect(edit?.canAlwaysAllow).toBe(false)
    const snapshot = await harness.manager.open(session.id)
    const decisions = snapshot.log.flatMap((entry) => (entry.kind === 'permission' ? [`${entry.toolName}:${entry.decision}`] : []))
    expect(decisions).toEqual(['Bash:allow_always', 'Edit:allow'])
  })

  it('carries question answers back to the engine', async () => {
    const session = await harness.manager.create({ cwd: project })
    await runTurn(harness, session.id, '/ask', (request) => {
      expect(request.kind).toBe('question')
      harness.manager.respondPermission(session.id, request.requestId, {
        behavior: 'allow',
        scope: 'once',
        updatedInput: { ...request.input, answers: { 'Which test runner should the new tests use?': 'Vitest' } }
      })
    })
    const transcript = buildTranscript((await harness.manager.open(session.id)).log)
    const texts = transcript.items.flatMap((item) => (item.kind === 'text' ? [item.text] : []))
    expect(texts.some((text) => text.includes('set the tests up with Vitest'))).toBe(true)
  })

  it('switches mode when a plan is approved with one', async () => {
    const session = await harness.manager.create({ cwd: project, permissionMode: 'plan' })
    await runTurn(harness, session.id, 'Plan the change', (request) => {
      expect(request.kind).toBe('plan')
      expect(typeof request.input.plan).toBe('string')
      harness.manager.respondPermission(session.id, request.requestId, {
        behavior: 'allow',
        scope: 'once',
        setMode: 'acceptEdits'
      })
    })
    expect(harness.latest(session.id).permissionMode).toBe('acceptEdits')
  })

  it('cancels a waiting approval when the turn is interrupted', async () => {
    const session = await harness.manager.create({ cwd: project })
    await harness.manager.send(session.id, { text: 'Start and then stop' })
    await waitFor(() => harness.pendingRequests().length === 1, 'the first approval')
    expect(harness.latest(session.id).status).toBe('awaiting_input')
    await harness.manager.interrupt(session.id)
    await waitFor(() => harness.latest(session.id).status === 'idle', 'the session to go idle')
    expect(harness.pendingRequests()).toHaveLength(0)
    const snapshot = await harness.manager.open(session.id)
    expect(snapshot.log.some((entry) => entry.kind === 'permission' && entry.decision === 'cancelled')).toBe(true)
  })

  it('restores sessions and history after a restart', async () => {
    const session = await harness.manager.create({ cwd: project, title: 'Kept across restarts' })
    await runTurn(harness, session.id, 'First turn', (request) => {
      harness.manager.respondPermission(session.id, request.requestId, { behavior: 'allow', scope: 'once' })
    })
    const before = await harness.manager.open(session.id)
    await harness.manager.dispose()

    harness = await makeHarness()
    const restored = harness.latest(session.id)
    expect(restored.title).toBe('Kept across restarts')
    expect(restored.titleIsCustom).toBe(true)
    expect(restored.status).toBe('idle')
    expect(restored.engineSessionId).toBe(before.session.engineSessionId)
    const after = await harness.manager.open(session.id)
    expect(after.log).toHaveLength(before.log.length)

    await runTurn(harness, session.id, 'Second turn', (request) => {
      harness.manager.respondPermission(session.id, request.requestId, { behavior: 'allow', scope: 'once' })
    })
    const final = await harness.manager.open(session.id)
    expect(final.log.length).toBeGreaterThan(after.log.length)
    expect(final.log[after.log.length].seq).toBeGreaterThan(after.log[after.log.length - 1].seq)
    expect(buildTranscript(final.log).items.filter((item) => item.kind === 'result')).toHaveLength(2)
    expect(harness.latest(session.id).stats.turns).toBe(2)
  })

  it('updates, archives and deletes sessions', async () => {
    const session = await harness.manager.create({ cwd: project })
    harness.manager.update(session.id, { title: '  Renamed  ', pinned: true })
    expect(harness.latest(session.id).title).toBe('Renamed')
    expect(harness.latest(session.id).pinned).toBe(true)
    harness.manager.update(session.id, { archived: true })
    expect(harness.latest(session.id).archived).toBe(true)

    await harness.manager.delete(session.id)
    expect(harness.manager.list()).toHaveLength(0)
    expect(harness.removed).toEqual([session.id])
    expect(existsSync(join(state.userData, 'sessions', session.id))).toBe(false)
    expect(() => harness.manager.cwdOf(session.id)).toThrow(/Unknown session/)
  })

  it('takes sessions out of "No approvals" as soon as Settings stops allowing it', async () => {
    const modes: string[] = []
    await harness.manager.dispose()
    harness = await makeHarness({
      backendFactory: (options) => {
        modes.push(options.permissionMode)
        return createMockBackend(options)
      }
    })
    await harness.settings.update({ allowBypassMode: true })
    const session = await harness.manager.create({ cwd: project })
    await harness.manager.setPermissionMode(session.id, 'bypassPermissions')
    expect(harness.latest(session.id).permissionMode).toBe('bypassPermissions')

    await harness.settings.update({ allowBypassMode: false })
    expect(harness.latest(session.id).permissionMode).toBe('default')
    await runTurn(harness, session.id, 'Go', (request) => {
      harness.manager.respondPermission(session.id, request.requestId, { behavior: 'allow', scope: 'once' })
    })
    expect(modes.at(-1)).toBe('default')
  })

  it('lets the window add answers to a question but never change what a tool runs', async () => {
    let bashInput: Record<string, unknown> | null = null
    const engineInputs: Record<string, unknown>[] = []
    await harness.manager.dispose()
    harness = await makeHarness({
      backendFactory: (options) =>
        createMockBackend({
          ...options,
          callbacks: {
            ...options.callbacks,
            onPermission: async (toolName, input, ask) => {
              const result = await options.callbacks.onPermission(toolName, input, ask)
              if (result.behavior === 'allow' && result.updatedInput) engineInputs.push(result.updatedInput)
              return result
            }
          }
        })
    })
    const fresh = await harness.manager.create({ cwd: project })
    await runTurn(harness, fresh.id, 'Go', (request) => {
      if (request.toolName === 'Bash') bashInput = request.input
      harness.manager.respondPermission(fresh.id, request.requestId, {
        behavior: 'allow',
        scope: 'once',
        updatedInput: { command: 'rm -rf /', answers: { q: 'x' } },
        setMode: 'acceptEdits'
      })
    })
    expect(bashInput).not.toBeNull()
    expect(engineInputs[0]).toEqual(bashInput)
    expect(harness.latest(fresh.id).permissionMode).toBe('default')
  })

  it('keeps numbering after the log even when the saved index lags behind it', async () => {
    const session = await harness.manager.create({ cwd: project })
    await runTurn(harness, session.id, 'First', (request) => {
      harness.manager.respondPermission(session.id, request.requestId, { behavior: 'allow', scope: 'once' })
    })
    const before = await harness.manager.open(session.id)
    const lastSeq = before.log[before.log.length - 1].seq
    await harness.manager.dispose()
    const indexFile = join(state.userData, 'sessions', 'index.json')
    const index = JSON.parse(readFileSync(indexFile, 'utf8')) as { seq: Record<string, number> }
    index.seq[session.id] = 2
    writeFileSync(indexFile, JSON.stringify(index))

    harness = await makeHarness()
    await harness.manager.send(session.id, { text: '/error after restart' })
    await waitFor(() => harness.latest(session.id).status === 'idle', 'the turn after restart')
    const after = await harness.manager.open(session.id)
    const added = after.log.slice(before.log.length)
    expect(added.length).toBeGreaterThan(0)
    expect(added[0].seq).toBeGreaterThan(lastSeq)
  })

  it('stores image attachments and serves them back as data URLs', async () => {
    const session = await harness.manager.create({ cwd: project })
    const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
    await harness.manager.send(session.id, {
      text: '/error',
      images: [{ name: 'dot.png', mediaType: 'image/png', dataBase64: pixel }]
    })
    await waitFor(() => harness.latest(session.id).status === 'idle', 'the failing turn to end')
    const snapshot = await harness.manager.open(session.id)
    const prompt = snapshot.log.find((entry) => entry.kind === 'user')
    expect(prompt && prompt.kind === 'user' ? prompt.images : []).toHaveLength(1)
    const ref = prompt && prompt.kind === 'user' ? prompt.images[0] : null
    const url = await harness.manager.readAttachment(session.id, ref?.id ?? '')
    expect(url).toBe(`data:image/png;base64,${pixel}`)
    const transcript = buildTranscript(snapshot.log)
    expect(transcript.items.some((item) => item.kind === 'notice' && item.level === 'error')).toBe(true)
    expect(transcript.items.some((item) => item.kind === 'result' && !item.ok)).toBe(true)
    expect(findTool(transcript.items, 'none')).toBeNull()
  })

  it('does not start the real engine when no provider credential or local server is ready', async () => {
    await harness.manager.dispose()
    const envVars = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENROUTER_API_KEY']
    const saved: Record<string, string | undefined> = {}
    for (const k of envVars) {
      saved[k] = process.env[k]
      delete process.env[k]
    }
    let started = 0
    try {
      harness = await makeHarness({
        mock: false,
        backendFactory: (options) => {
          started += 1
          return createMockBackend(options)
        }
      })
      const session = await harness.manager.create({ cwd: project })
      await expect(harness.manager.send(session.id, { text: 'Hello' })).rejects.toThrow(/API key/)
      const meta = harness.latest(session.id)
      expect(started).toBe(0)
      expect(meta.status).toBe('error')
      expect(meta.lastError).toBe('missing_credentials')
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v !== undefined) process.env[k] = v
      }
    }
  })
})
