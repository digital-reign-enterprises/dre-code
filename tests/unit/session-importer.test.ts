import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SessionMeta } from '../../src/shared/types'
import { importSessionsIntoStore } from '../../src/main/services/session-importer'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('importSessionsIntoStore (DRE Code only)', () => {
  it('imports native DRE Code sessions from a backup folder and skips duplicates', async () => {
    const srcRoot = await mkdtemp(join(tmpdir(), 'dre-src-'))
    const dstRoot = await mkdtemp(join(tmpdir(), 'dre-dst-'))
    tempDirs.push(srcRoot, dstRoot)

    const srcSessions = join(srcRoot, 'sessions')
    const sessionId = 'dre-session-01'
    await mkdir(join(srcSessions, sessionId), { recursive: true })

    const meta: SessionMeta = {
      id: sessionId,
      title: 'Speedtest UI build',
      titleIsCustom: true,
      cwd: srcRoot,
      engineSessionId: null,
      model: null,
      effort: null,
      permissionMode: 'default',
      status: 'running',
      lastError: null,
      createdAt: 1700000000000,
      updatedAt: 1700000050000,
      pinned: false,
      archived: false,
      unread: false,
      worktree: null,
      stats: {
        costUsd: 0,
        turns: 2,
        durationMs: 1200,
        inputTokens: 400,
        outputTokens: 250,
        contextTokens: null,
        contextWindow: null
      }
    }

    await writeFile(
      join(srcSessions, 'index.json'),
      JSON.stringify({ version: 1, sessions: [meta], seq: { [sessionId]: 3 } }),
      'utf8'
    )
    await writeFile(
      join(srcSessions, sessionId, 'log.jsonl'),
      JSON.stringify({ seq: 1, ts: 1700000000000, kind: 'user', id: 'u1', text: 'Build speedtest', images: [] }) + '\n',
      'utf8'
    )

    const first = await importSessionsIntoStore({
      existingIds: new Set(),
      sourceDir: srcRoot,
      targetSessionsDir: dstRoot
    })
    expect(first.imported).toBe(1)
    expect(first.sessions[0].meta.title).toBe('Speedtest UI build')
    expect(first.sessions[0].meta.status).toBe('idle')

    const second = await importSessionsIntoStore({
      existingIds: new Set([sessionId]),
      sourceDir: srcRoot,
      targetSessionsDir: dstRoot
    })
    expect(second.imported).toBe(0)
    expect(second.skipped).toBe(1)
  })
})
