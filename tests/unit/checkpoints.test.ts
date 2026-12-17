import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

import type { AgentBackend, BackendStartOptions } from '../../src/main/agent/backend'
import { SessionManager } from '../../src/main/agent/session-manager'
import { CheckpointService } from '../../src/main/services/checkpoints'
import { FileService } from '../../src/main/services/files'
import { SettingsStore } from '../../src/main/settings'
import type { PermissionMode, SessionEvent } from '../../src/shared/types'

let workspaceDir = ''
let userDataDir = ''

beforeEach(() => {
  userDataDir = mkdtempSync(join(tmpdir(), 'dre-cp-data-'))
  workspaceDir = mkdtempSync(join(tmpdir(), 'dre-cp-work-'))
  state.userData = userDataDir
})

afterEach(() => {
  rmSync(userDataDir, { recursive: true, force: true })
  rmSync(workspaceDir, { recursive: true, force: true })
})

describe('CheckpointService', () => {
  it('snapshots and rolls back multi-turn file edits, created files, and empty directories', async () => {
    const files = new FileService()
    const updates: number[] = []
    const cp = new CheckpointService(files, (_sid, list) => updates.push(list.length))

    const existingFile = join(workspaceDir, 'app.ts')
    writeFileSync(existingFile, 'v1\n', 'utf8')

    // Turn 1: modify existingFile
    await cp.beginTurn('s1', { id: 't1', userSeq: 1, promptPreview: 'First edit' })
    await cp.recordBeforeMutate('s1', existingFile, 'file', workspaceDir)
    writeFileSync(existingFile, 'v2\n', 'utf8')

    // Turn 2: create nested dir + new file, and edit existingFile again
    await cp.beginTurn('s1', { id: 't2', userSeq: 4, promptPreview: 'Second edit' })
    const newDir = join(workspaceDir, 'src', 'nested')
    const createdFile = join(newDir, 'helper.ts')
    await cp.recordBeforeMutate('s1', newDir, 'dir', workspaceDir)
    await cp.recordBeforeMutate('s1', createdFile, 'file', workspaceDir)
    mkdirSync(newDir, { recursive: true })
    writeFileSync(createdFile, 'created-in-t2\n', 'utf8')
    await cp.recordBeforeMutate('s1', existingFile, 'file', workspaceDir)
    writeFileSync(existingFile, 'v3\n', 'utf8')
    await cp.markShellActivity('s1')

    // Turn 3: edit createdFile and existingFile again
    await cp.beginTurn('s1', { id: 't3', userSeq: 7, promptPreview: 'Third edit' })
    await cp.recordBeforeMutate('s1', createdFile, 'file', workspaceDir)
    writeFileSync(createdFile, 'edited-in-t3\n', 'utf8')
    await cp.recordBeforeMutate('s1', existingFile, 'file', workspaceDir)
    writeFileSync(existingFile, 'v4\n', 'utf8')

    const listBefore = await cp.list('s1')
    expect(listBefore).toHaveLength(3)
    expect(listBefore[1].hasShellActivity).toBe(true)
    expect(listBefore[1].fileCount).toBe(3)
    expect(updates.length).toBeGreaterThan(0)

    // Roll back to before Turn 2 (should undo T3 then T2 in reverse order!)
    const res = await cp.restore('s1', 't2', {
      cwd: workspaceDir,
      restoreFiles: true,
      truncateCheckpoints: true
    })

    expect(readFileSync(existingFile, 'utf8')).toBe('v2\n')
    expect(existsSync(createdFile)).toBe(false)
    expect(existsSync(join(workspaceDir, 'src'))).toBe(false)
    expect(res.targetUserSeq).toBe(4)
    expect(res.checkpoints).toHaveLength(1)
    expect(res.checkpoints[0].id).toBe('t1')
  })
})

describe('SessionManager.rewind', () => {
  it('supports files_only, chat_only, and both rewind modes with log truncation', async () => {
    const files = new FileService()
    const events: SessionEvent[] = []
    const checkpoints = new CheckpointService(files, (sessionId, list) =>
      events.push({ type: 'checkpoints', sessionId, checkpoints: list })
    )
    const settings = new SettingsStore()
    await settings.load()
    settings.setReachableLocalProviders(['ollama'])

    const targetFile = join(workspaceDir, 'counter.txt')
    writeFileSync(targetFile, '0', 'utf8')

    let turnCounter = 0
    const backendFactory = (opts: BackendStartOptions): AgentBackend => ({
      send(message) {
        turnCounter += 1
        const nextVal = String(turnCounter)
        void (async () => {
          await opts.onBeforeFileMutate?.(targetFile, 'file')
          writeFileSync(targetFile, nextVal, 'utf8')
          opts.callbacks.onMessage({
            type: 'assistant',
            uuid: `a-${turnCounter}`,
            session_id: 'eng',
            parent_tool_use_id: null,
            message: {
              id: `msg-${turnCounter}`,
              role: 'assistant',
              content: [{ type: 'text', text: `Set counter to ${nextVal}` }]
            }
          })
          opts.callbacks.onMessage({
            type: 'result',
            uuid: `r-${turnCounter}`,
            session_id: 'eng',
            subtype: 'success',
            is_error: false,
            duration_ms: 10,
            num_turns: 1,
            total_cost_usd: 0
          })
        })()
      },
      interrupt: async () => {},
      setPermissionMode: async (_mode: PermissionMode) => {},
      setModel: async () => {},
      describe: async () => ({ models: [], commands: [], credential: 'local' }),
      close: () => {}
    })

    const manager = new SessionManager({
      settings,
      checkpoints,
      mock: false,
      backendFactory,
      emit: (event) => events.push(event),
      notify: () => {},
      createWorktree: async () => {
        throw new Error('unused')
      },
      removeWorktreeIfClean: async () => false,
      onSessionRemoved: () => {}
    })
    await manager.load()

    const meta = await manager.create({ cwd: workspaceDir, title: 'Rewind test' })

    const waitIdle = async (expectedTurns: number): Promise<void> => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const cur = manager.list().find((s) => s.id === meta.id)
        if (cur && cur.status === 'idle' && cur.stats.turns >= expectedTurns) return
        await new Promise((r) => setTimeout(r, 15))
      }
      throw new Error('timed out waiting for turn')
    }

    await manager.send(meta.id, { text: 'Turn one prompt' })
    await waitIdle(1)
    expect(readFileSync(targetFile, 'utf8')).toBe('1')

    await manager.send(meta.id, { text: 'Turn two prompt' })
    await waitIdle(2)
    expect(readFileSync(targetFile, 'utf8')).toBe('2')

    const snap = await manager.open(meta.id)
    expect(snap.checkpoints).toHaveLength(2)
    const cp1 = snap.checkpoints[0]
    const cp2 = snap.checkpoints[1]

    // 1. files_only on Turn 2 restores file to '1' while keeping both chat turns
    const filesOnlyRes = await manager.rewind(meta.id, cp2.id, 'files_only')
    expect(readFileSync(targetFile, 'utf8')).toBe('1')
    expect(filesOnlyRes.restoredFiles).toBe(1)
    expect(filesOnlyRes.restoredPrompt).toBeNull()
    expect(filesOnlyRes.checkpoints).toHaveLength(2)
    expect(filesOnlyRes.log.some((e) => e.kind === 'user' && e.text === 'Turn two prompt')).toBe(true)

    // 2. chat_only on Turn 2 rewinds chat to before Turn 2 without touching file (still '1')
    writeFileSync(targetFile, 'custom-keep', 'utf8')
    const chatOnlyRes = await manager.rewind(meta.id, cp2.id, 'chat_only')
    expect(readFileSync(targetFile, 'utf8')).toBe('custom-keep')
    expect(chatOnlyRes.restoredPrompt).toBe('Turn two prompt')
    expect(chatOnlyRes.checkpoints).toHaveLength(1)
    expect(chatOnlyRes.log.some((e) => e.kind === 'user' && e.text === 'Turn two prompt')).toBe(false)
    expect(chatOnlyRes.log.some((e) => e.kind === 'user' && e.text === 'Turn one prompt')).toBe(true)

    // 3. both on Turn 1 restores file back to '0' and truncates chat log completely
    const bothRes = await manager.rewind(meta.id, cp1.id, 'both')
    expect(readFileSync(targetFile, 'utf8')).toBe('0')
    expect(bothRes.restoredPrompt).toBe('Turn one prompt')
    expect(bothRes.checkpoints).toHaveLength(0)
    expect(bothRes.log).toHaveLength(0)
    expect(events.some((e) => e.type === 'reset' && e.sessionId === meta.id)).toBe(true)
  })
})
