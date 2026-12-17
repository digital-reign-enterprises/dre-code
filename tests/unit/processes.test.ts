import { afterEach, describe, expect, it } from 'vitest'
import { BackgroundProcessService, extractLocalUrls } from '../../src/main/services/processes'
import { createShellTool } from '../../src/main/tools/shell-tool'
import { applyEntry, createTranscript, findTool } from '../../src/shared/transcript'
import type { AgentMessage, BackgroundProcessInfo, LogEntry } from '../../src/shared/types'

describe('extractLocalUrls', () => {
  it('extracts localhost, 127.0.0.1, 0.0.0.0, [::1], and port phrases while stripping ANSI codes', () => {
    const sample = [
      '\x1B[32m  ➜  Local:   http://localhost:5173/\x1B[0m',
      '  ➜  Network: http://0.0.0.0:8080/app',
      '  IPv6: http://[::1]:4000',
      '  API listening on port 3001',
      '  Health check at http://127.0.0.1:9000.'
    ].join('\n')

    expect(extractLocalUrls(sample)).toEqual([
      'http://localhost:5173',
      'http://localhost:8080/app',
      'http://localhost:4000',
      'http://127.0.0.1:9000',
      'http://localhost:3001'
    ])
  })
})

describe('BackgroundProcessService', () => {
  let service: BackgroundProcessService | null = null

  afterEach(() => {
    service?.dispose()
    service = null
  })

  it('starts a background server, detects its localhost URL early, stops, and removes it', async () => {
    const snapshots: BackgroundProcessInfo[][] = []
    service = new BackgroundProcessService((list) => snapshots.push(list))

    const started = await service.start({
      sessionId: 'sess-1',
      cwd: process.cwd(),
      command: 'node -e "console.log(\'ready http://localhost:4321\'); setInterval(() => {}, 1000);"',
      label: 'Test server',
      waitMs: 5000
    })

    expect(started.status).toBe('running')
    expect(started.urls).toEqual(['http://localhost:4321'])
    expect(service.list('sess-1')).toHaveLength(1)

    const stopped = service.stop(started.id)
    expect(stopped).toBe(true)
    expect(service.list('sess-1')[0]?.status).toBe('stopped')

    service.remove(started.id)
    expect(service.list('sess-1')).toHaveLength(0)
    expect(snapshots.length).toBeGreaterThanOrEqual(2)
  })
})

describe('Shell live streaming & transcript reducer', () => {
  it('streams outputDelta chunks via onProgress before command completion', async () => {
    const tool = createShellTool()
    const deltas: string[] = []
    const controller = new AbortController()

    const result = await tool.execute(
      {
        command: 'node -e "console.log(\'chunk-one\'); setTimeout(() => { console.log(\'chunk-two\'); }, 180);"'
      },
      {
        sessionId: 'sess-stream',
        cwd: process.cwd(),
        projectRoot: process.cwd(),
        signal: controller.signal,
        extraEnv: {},
        getPermissionMode: () => 'default',
        setPermissionMode: async () => {},
        onProgress: (_elapsed, delta) => {
          if (delta) deltas.push(delta)
        }
      }
    )

    expect(result.isError).toBe(false)
    expect(result.text).toContain('chunk-one')
    expect(result.text).toContain('chunk-two')
    expect(deltas.join('')).toContain('chunk-one')
    expect(deltas.join('')).toContain('chunk-two')
  })

  it('accumulates output_delta on ToolItem.liveOutput in transcript reducer', () => {
    let state = createTranscript()
    const toolId = 'tool-shell-1'
    const startEntry: LogEntry = {
      seq: 1,
      ts: 1000,
      kind: 'agent',
      message: {
        type: 'assistant',
        uuid: 'u-1',
        parent_tool_use_id: null,
        message: {
          id: 'm-1',
          role: 'assistant',
          content: [{ type: 'tool_use', id: toolId, name: 'Shell', input: { command: 'npm run dev' } }]
        }
      } as unknown as AgentMessage
    }
    state = applyEntry(state, startEntry)

    state = applyEntry(state, {
      seq: 2,
      ts: 1100,
      kind: 'agent',
      message: {
        type: 'tool_progress',
        tool_use_id: toolId,
        elapsed_time_seconds: 1,
        output_delta: 'Starting...\n'
      }
    })
    state = applyEntry(state, {
      seq: 3,
      ts: 1200,
      kind: 'agent',
      message: {
        type: 'tool_progress',
        tool_use_id: toolId,
        elapsed_time_seconds: 2,
        output_delta: 'http://localhost:5173\n'
      }
    })

    const tool = findTool(state.items, toolId)
    expect(tool?.elapsedSec).toBe(2)
    expect(tool?.liveOutput).toBe('Starting...\nhttp://localhost:5173\n')
  })
})
