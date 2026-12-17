// Automatic copy-on-write per-turn file checkpointing & one-click rewind service.
// Captures pre-mutation snapshots of files and newly created directories inside each
// turn so users can cleanly roll back workspace files and/or chat history to any turn.

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { CheckpointSummary } from '@shared/types'
import { displayPath } from '@shared/tools'
import { paths } from '../paths'
import { resolveSessionPath } from '../tools/types'
import { readJson, SerialQueue, writeJsonAtomic } from '../util/json-file'
import type { FileService } from './files'

const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024

interface SnapshotEntry {
  path: string
  displayPath: string
  kind: 'file' | 'dir'
  existed: boolean
  blobHash?: string
  skippedLarge?: boolean
}

interface StoredCheckpoint {
  id: string
  userSeq: number
  createdAt: number
  promptPreview: string
  hasShellActivity: boolean
  entries: Record<string, SnapshotEntry>
}

interface CheckpointIndexFile {
  version: 1
  checkpoints: StoredCheckpoint[]
}

interface SessionCheckpointState {
  loaded: boolean
  checkpoints: StoredCheckpoint[]
  activeId: string | null
  queue: SerialQueue
}

function normKey(absPath: string): string {
  const resolved = resolve(absPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isStrictlyInsideRoot(root: string, candidate: string): boolean {
  const absRoot = resolve(root)
  const absCandidate = resolve(candidate)
  const rel = relative(absRoot, absCandidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function toSummary(cp: StoredCheckpoint): CheckpointSummary {
  const values = Object.values(cp.entries)
  return {
    id: cp.id,
    userSeq: cp.userSeq,
    createdAt: cp.createdAt,
    promptPreview: cp.promptPreview,
    fileCount: values.length,
    files: values.map((e) => e.displayPath),
    hasShellActivity: cp.hasShellActivity
  }
}

async function removeEmptyDirsBottomUp(rootDir: string): Promise<void> {
  if (!existsSync(rootDir)) return
  try {
    const info = await stat(rootDir)
    if (!info.isDirectory()) return
  } catch {
    return
  }

  const children = await readdir(rootDir, { withFileTypes: true }).catch(() => [])
  for (const child of children) {
    if (child.isDirectory()) {
      await removeEmptyDirsBottomUp(join(rootDir, child.name))
    }
  }

  const remaining = await readdir(rootDir).catch(() => ['keep'])
  if (remaining.length === 0) {
    await rmdir(rootDir).catch(() => {})
  }
}

export class CheckpointService {
  private readonly states = new Map<string, SessionCheckpointState>()

  constructor(
    private readonly files: FileService,
    private readonly onUpdate?: (sessionId: string, summaries: CheckpointSummary[]) => void
  ) {}

  private stateOf(sessionId: string): SessionCheckpointState {
    let state = this.states.get(sessionId)
    if (!state) {
      state = {
        loaded: false,
        checkpoints: [],
        activeId: null,
        queue: new SerialQueue()
      }
      this.states.set(sessionId, state)
    }
    return state
  }

  private indexFile(sessionId: string): string {
    return join(paths.checkpointsDir(sessionId), 'index.json')
  }

  private blobFile(sessionId: string, hash: string): string {
    return join(paths.checkpointsDir(sessionId), 'blobs', hash)
  }

  private async ensureLoaded(sessionId: string): Promise<SessionCheckpointState> {
    const state = this.stateOf(sessionId)
    if (state.loaded) return state
    const parsed = await readJson<CheckpointIndexFile>(this.indexFile(sessionId), { version: 1, checkpoints: [] })
    const raw = Array.isArray(parsed.checkpoints) ? parsed.checkpoints : []
    state.checkpoints = raw
      .filter((cp) => cp && typeof cp.id === 'string' && typeof cp.userSeq === 'number')
      .map((cp) => ({
        id: cp.id,
        userSeq: cp.userSeq,
        createdAt: typeof cp.createdAt === 'number' ? cp.createdAt : Date.now(),
        promptPreview: typeof cp.promptPreview === 'string' ? cp.promptPreview : '',
        hasShellActivity: Boolean(cp.hasShellActivity),
        entries: cp.entries && typeof cp.entries === 'object' ? cp.entries : {}
      }))
      .sort((a, b) => a.userSeq - b.userSeq)
    state.loaded = true
    return state
  }

  private async persist(sessionId: string, state: SessionCheckpointState): Promise<void> {
    await writeJsonAtomic(this.indexFile(sessionId), {
      version: 1,
      checkpoints: state.checkpoints
    } satisfies CheckpointIndexFile)
  }

  private summariesOf(state: SessionCheckpointState): CheckpointSummary[] {
    return state.checkpoints.map(toSummary)
  }

  private emitUpdate(sessionId: string, state: SessionCheckpointState): void {
    this.onUpdate?.(sessionId, this.summariesOf(state))
  }

  async list(sessionId: string): Promise<CheckpointSummary[]> {
    const state = await this.ensureLoaded(sessionId)
    return this.summariesOf(state)
  }

  async beginTurn(
    sessionId: string,
    info: { id: string; userSeq: number; promptPreview: string }
  ): Promise<void> {
    const state = this.stateOf(sessionId)
    await state.queue.run(async () => {
      await this.ensureLoaded(sessionId)
      const existingIdx = state.checkpoints.findIndex((cp) => cp.id === info.id)
      const cp: StoredCheckpoint = {
        id: info.id,
        userSeq: info.userSeq,
        createdAt: Date.now(),
        promptPreview: info.promptPreview,
        hasShellActivity: false,
        entries: existingIdx >= 0 ? state.checkpoints[existingIdx].entries : {}
      }
      if (existingIdx >= 0) {
        state.checkpoints[existingIdx] = cp
      } else {
        state.checkpoints.push(cp)
        state.checkpoints.sort((a, b) => a.userSeq - b.userSeq)
      }
      state.activeId = cp.id
      await this.persist(sessionId, state)
      this.emitUpdate(sessionId, state)
    })
  }

  async recordBeforeMutate(
    sessionId: string,
    absPath: string,
    kind: 'file' | 'dir',
    cwd: string,
    additionalDirs: readonly string[] = []
  ): Promise<void> {
    const state = this.stateOf(sessionId)
    await state.queue.run(async () => {
      await this.ensureLoaded(sessionId)
      if (!state.activeId) return
      const cp = state.checkpoints.find((c) => c.id === state.activeId)
      if (!cp) return

      const resolved = resolve(absPath)

      if (kind === 'file') {
        const key = normKey(resolved)
        if (cp.entries[key]) return

        let entry: SnapshotEntry
        if (existsSync(resolved)) {
          try {
            const info = await stat(resolved)
            if (info.isFile()) {
              if (info.size > MAX_SNAPSHOT_BYTES) {
                entry = {
                  path: resolved,
                  displayPath: displayPath(resolved, cwd),
                  kind: 'file',
                  existed: true,
                  skippedLarge: true
                }
              } else {
                const bytes = await readFile(resolved)
                const hash = createHash('sha256').update(bytes).digest('hex')
                const blobPath = this.blobFile(sessionId, hash)
                if (!existsSync(blobPath)) {
                  await mkdir(dirname(blobPath), { recursive: true })
                  await writeFile(blobPath, bytes)
                }
                entry = {
                  path: resolved,
                  displayPath: displayPath(resolved, cwd),
                  kind: 'file',
                  existed: true,
                  blobHash: hash
                }
              }
            } else {
              // Directory or special entry; do not overwrite
              return
            }
          } catch {
            return
          }
        } else {
          entry = {
            path: resolved,
            displayPath: displayPath(resolved, cwd),
            kind: 'file',
            existed: false
          }
        }

        cp.entries[key] = entry
        await this.persist(sessionId, state)
        this.emitUpdate(sessionId, state)
        return
      }

      // kind === 'dir': find the highest missing ancestor still strictly inside cwd or additionalDirs
      if (existsSync(resolved)) return
      const roots = [resolve(cwd), ...additionalDirs.map((d) => resolve(d))]
      let cursor = resolved
      let highestMissing: string | null = null
      while (roots.some((r) => isStrictlyInsideRoot(r, cursor))) {
        if (!existsSync(cursor)) {
          highestMissing = cursor
        } else {
          break
        }
        const parent = dirname(cursor)
        if (parent === cursor) break
        cursor = parent
      }
      if (!highestMissing) return

      const key = normKey(highestMissing)
      if (cp.entries[key]) return

      cp.entries[key] = {
        path: highestMissing,
        displayPath: displayPath(highestMissing, cwd),
        kind: 'dir',
        existed: false
      }
      await this.persist(sessionId, state)
      this.emitUpdate(sessionId, state)
    })
  }

  async markShellActivity(sessionId: string): Promise<void> {
    const state = this.stateOf(sessionId)
    await state.queue.run(async () => {
      await this.ensureLoaded(sessionId)
      if (!state.activeId) return
      const cp = state.checkpoints.find((c) => c.id === state.activeId)
      if (!cp || cp.hasShellActivity) return
      cp.hasShellActivity = true
      await this.persist(sessionId, state)
      this.emitUpdate(sessionId, state)
    })
  }

  async restore(
    sessionId: string,
    checkpointId: string,
    opts: {
      cwd: string
      additionalDirs?: readonly string[]
      restoreFiles: boolean
      truncateCheckpoints: boolean
    }
  ): Promise<{
    restoredFiles: number
    deletedFiles: number
    skippedFiles: number
    targetUserSeq: number
    checkpoints: CheckpointSummary[]
  }> {
    const state = this.stateOf(sessionId)
    let result: {
      restoredFiles: number
      deletedFiles: number
      skippedFiles: number
      targetUserSeq: number
      checkpoints: CheckpointSummary[]
    } | null = null

    await state.queue.run(async () => {
      await this.ensureLoaded(sessionId)
      const targetIdx = state.checkpoints.findIndex((c) => c.id === checkpointId)
      if (targetIdx < 0) {
        throw new Error('Checkpoint not found for this turn.')
      }

      const targetUserSeq = state.checkpoints[targetIdx].userSeq
      let restoredFiles = 0
      let deletedFiles = 0
      let skippedFiles = 0

      if (opts.restoreFiles) {
        const affected = state.checkpoints.slice(targetIdx)
        for (let i = affected.length - 1; i >= 0; i--) {
          const cp = affected[i]
          const entries = Object.values(cp.entries)

          // Restore files first, then clean up newly created empty directories
          for (const entry of entries) {
            if (entry.kind !== 'file') continue
            let validated: string
            try {
              validated = resolveSessionPath(this.files, opts.cwd, entry.path, opts.additionalDirs ?? [])
            } catch {
              skippedFiles += 1
              continue
            }

            if (entry.skippedLarge) {
              skippedFiles += 1
              continue
            }

            if (entry.existed && entry.blobHash) {
              const blobPath = this.blobFile(sessionId, entry.blobHash)
              if (!existsSync(blobPath)) {
                skippedFiles += 1
                continue
              }
              const bytes = await readFile(blobPath)
              await mkdir(dirname(validated), { recursive: true })
              await writeFile(validated, bytes)
              restoredFiles += 1
            } else if (!entry.existed) {
              if (existsSync(validated)) {
                await rm(validated, { force: true })
                deletedFiles += 1
              }
            }
          }

          for (const entry of entries) {
            if (entry.kind !== 'dir' || entry.existed) continue
            try {
              const validatedDir = resolveSessionPath(this.files, opts.cwd, entry.path, opts.additionalDirs ?? [])
              await removeEmptyDirsBottomUp(validatedDir)
            } catch {
              // ignore out-of-bounds
            }
          }
        }

        this.files.invalidateCache(opts.cwd)
        for (const extra of opts.additionalDirs ?? []) {
          this.files.invalidateCache(extra)
        }
      }

      if (opts.truncateCheckpoints) {
        const removedIds = new Set(state.checkpoints.slice(targetIdx).map((c) => c.id))
        state.checkpoints = state.checkpoints.slice(0, targetIdx)
        if (state.activeId && removedIds.has(state.activeId)) {
          state.activeId = null
        }
        await this.persist(sessionId, state)
      }

      const summaries = this.summariesOf(state)
      this.emitUpdate(sessionId, state)
      result = {
        restoredFiles,
        deletedFiles,
        skippedFiles,
        targetUserSeq,
        checkpoints: summaries
      }
    })

    if (!result) {
      throw new Error('Checkpoint restore did not complete.')
    }
    return result
  }

  clearSession(sessionId: string): void {
    this.states.delete(sessionId)
  }
}
