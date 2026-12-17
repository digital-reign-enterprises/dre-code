// Owns every session: metadata, the persisted JSONL log, the active agent backend,
// external MCP workspace tool execution, and approvals waiting on the user.

import { randomBytes, createHash, randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import type { SessionSnapshot } from '@shared/ipc'
import type {
  AgentMessage,
  AgentPromptMessage,
  CheckpointSummary,
  CreateSessionInput,
  EffortLevel,
  ImageAttachment,
  ImageAttachmentRef,
  LogEntry,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  RewindMode,
  RewindResult,
  SessionCapabilities,
  SessionEvent,
  SessionMeta,
  SessionStatus,
  UpdateSessionInput,
  UserInput
} from '@shared/types'
import { isSafeId, paths } from '../paths'
import type { CheckpointService } from '../services/checkpoints'
import { importSessionsIntoStore } from '../services/session-importer'
import type { SettingsStore } from '../settings'
import type { WorkspaceToolRegistry } from '../tools/registry'
import type { ToolExecutionContext, WorkspaceToolResult } from '../tools/types'
import { readJson, SerialQueue, writeJsonAtomic } from '../util/json-file'
import type { AgentBackend, BackendDescription, BackendFactory, PermissionAsk, PermissionBackendResult } from './backend'

const IDLE_SHUTDOWN_MS = 15 * 60 * 1000
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_IMAGES = 8
const MAX_PROMPT_CHARS = 400_000
const IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp'
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
type NewLogEntry = DistributiveOmit<LogEntry, 'seq' | 'ts'>

interface PendingPermission {
  request: PermissionRequest
  input: Record<string, unknown>
  resolve: (result: PermissionBackendResult) => void
}

interface Runtime {
  meta: SessionMeta
  seq: number
  backend: AgentBackend | null
  /** Settings changed since the backend started; restart it before the next turn. */
  backendStale: boolean
  initPersisted: boolean
  openTurns: number
  pending: Map<string, PendingPermission>
  capabilities: SessionCapabilities | null
  described: Promise<BackendDescription | null> | null
  sendQueue: SerialQueue
  delivery: Promise<void>
  interruptSeq: number
  undelivered: number
  seqChecked: boolean
  writes: SerialQueue
  idleTimer: NodeJS.Timeout | null
}

interface IndexFile {
  version: 1
  sessions: SessionMeta[]
  seq: Record<string, number>
}

export interface SessionManagerDeps {
  settings: SettingsStore
  backendFactory: BackendFactory
  /** Optional shared tool registry for incoming MCP Workspace Server calls. */
  tools?: WorkspaceToolRegistry
  /** Optional per-turn file checkpoint service for undo / rewind. */
  checkpoints?: CheckpointService
  /** True when the scripted demo engine is in use (no credential needed). */
  mock: boolean
  emit(event: SessionEvent): void
  notify(session: SessionMeta, kind: 'done' | 'needs_input' | 'error', body: string): void
  createWorktree(repoDir: string, sessionId: string): Promise<{ path: string; branch: string; repoRoot: string }>
  removeWorktreeIfClean(worktree: { path: string; repoRoot: string }): Promise<boolean>
  onSessionRemoved(sessionId: string): void
  onRulesCleanup?(sessionId: string): void
}

function emptyStats(): SessionMeta['stats'] {
  return { costUsd: 0, turns: 0, durationMs: 0, inputTokens: 0, outputTokens: 0, contextTokens: null, contextWindow: null }
}

function titleFromPrompt(text: string): string {
  const line = text.split('\n').find((candidate) => candidate.trim().length > 0) ?? ''
  const flat = line.replace(/\s+/g, ' ').trim()
  if (!flat) return 'New session'
  return flat.length > 64 ? `${flat.slice(0, 63)}…` : flat
}

type Disposition = 'persist' | 'forward' | 'drop'

function disposition(message: AgentMessage): Disposition {
  switch (message.type) {
    case 'assistant':
    case 'result':
    case 'auth_status':
      return 'persist'
    case 'user':
      return 'isReplay' in message && message.isReplay ? 'drop' : 'persist'
    case 'tool_progress':
    case 'prompt_suggestion':
      return 'forward'
    case 'system':
      switch (message.subtype) {
        case 'init':
        case 'compact_boundary':
        case 'informational':
        case 'local_command_output':
        case 'notification':
        case 'permission_denied':
        case 'task_started':
        case 'task_notification':
          return 'persist'
        case 'status':
        case 'api_retry':
        case 'task_progress':
          return 'forward'
        default:
          return 'drop'
      }
    default:
      return 'drop'
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, Runtime>()
  private indexTimer: NodeJS.Timeout | null = null
  private disposed = false
  private lastFingerprint: string
  private lastAuthSource: string

  constructor(private readonly deps: SessionManagerDeps) {
    this.lastFingerprint = this.engineFingerprint()
    this.lastAuthSource = deps.settings.authState().source
    deps.settings.on('change', () => this.onSettingsChanged())
    deps.settings.on('auth', () => this.onSettingsChanged())
  }

  // ------------------------------------------------------------ lifecycle

  async load(): Promise<void> {
    await mkdir(paths.sessionsDir(), { recursive: true })
    const index = await readJson<IndexFile>(paths.sessionsIndex(), { version: 1, sessions: [], seq: {} })
    const allowBypass = this.deps.settings.get().allowBypassMode
    for (const stored of index.sessions ?? []) {
      if (!stored || !isSafeId(stored.id) || typeof stored.cwd !== 'string') continue
      const meta: SessionMeta = {
        ...stored,
        status: stored.status === 'error' ? 'error' : 'idle',
        permissionMode: stored.permissionMode === 'bypassPermissions' && !allowBypass ? 'default' : stored.permissionMode,
        stats: { ...emptyStats(), ...stored.stats }
      }
      const rt = this.runtime(meta, index.seq?.[meta.id] ?? 0)
      this.sessions.set(meta.id, rt)
      if (stored.status === 'running' || stored.status === 'awaiting_input') {
        await this.readLog(rt)
        this.append(rt, { kind: 'end', reason: 'crashed' })
      }
    }
  }

  async importSessions(sourceDir?: string): Promise<{ imported: number; skipped: number }> {
    const existingIds = new Set<string>(this.sessions.keys())
    const res = await importSessionsIntoStore({
      existingIds,
      sourceDir
    })

    if (res.sessions.length > 0) {
      const rememberedCwds = new Set<string>()
      for (const { meta, seq } of res.sessions) {
        this.sessions.set(meta.id, this.runtime(meta, seq))
        this.deps.emit({ type: 'meta', session: meta })
        if (existsSync(meta.cwd)) rememberedCwds.add(meta.cwd)
      }
      for (const dir of [...rememberedCwds].slice(0, 15)) {
        await this.deps.settings.rememberProject(dir).catch(() => {})
      }
      await this.writeIndex()
    }

    return { imported: res.imported, skipped: res.skipped }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    for (const rt of this.sessions.values()) {
      if (rt.idleTimer) clearTimeout(rt.idleTimer)
      if (rt.meta.status === 'running' || rt.meta.status === 'awaiting_input') {
        this.append(rt, { kind: 'end', reason: 'quit' })
        rt.meta = { ...rt.meta, status: 'idle' }
      }
      rt.backend?.close()
      rt.backend = null
    }
    if (this.indexTimer) clearTimeout(this.indexTimer)
    await this.writeIndex()
    await Promise.all([...this.sessions.values()].map((rt) => rt.writes.idle()))
  }

  private runtime(meta: SessionMeta, seq: number): Runtime {
    return {
      meta,
      seq,
      backend: null,
      backendStale: false,
      initPersisted: false,
      openTurns: 0,
      pending: new Map(),
      capabilities: null,
      described: null,
      sendQueue: new SerialQueue(),
      delivery: Promise.resolve(),
      interruptSeq: 0,
      undelivered: 0,
      seqChecked: seq === 0,
      writes: new SerialQueue(),
      idleTimer: null
    }
  }

  private get(sessionId: string): Runtime {
    const rt = isSafeId(sessionId) ? this.sessions.get(sessionId) : undefined
    if (!rt) throw new Error('Unknown session.')
    return rt
  }

  cwdOf(sessionId: string): string {
    return this.get(sessionId).meta.cwd
  }

  additionalDirsOf(sessionId: string): string[] {
    return this.get(sessionId).meta.additionalDirs ?? []
  }

  /**
   * Resolves a relative path from the renderer (`""`, `"src/a.ts"`, or `"@extra:0/src/a.ts"`)
   * to the target session folder root and inner relative path.
   */
  resolveTargetFolder(sessionId: string, rawRelPath: string): {
    root: string
    relPath: string
    prefix: string
  } {
    const meta = this.get(sessionId).meta
    const match = /^@extra:(\d+)(?:\/(.*))?$/.exec(rawRelPath)
    if (match) {
      const idx = Number(match[1])
      const extras = meta.additionalDirs ?? []
      if (!Number.isInteger(idx) || idx < 0 || idx >= extras.length) {
        throw new Error('Unknown attached folder.')
      }
      return { root: extras[idx], relPath: match[2] ?? '', prefix: `@extra:${idx}` }
    }
    return { root: meta.cwd, relPath: rawRelPath, prefix: '' }
  }

  private sanitizeAdditionalDirs(rawDirs: readonly string[] | undefined, primaryCwd: string): string[] {
    if (!Array.isArray(rawDirs)) return []
    const normPrimary = resolve(primaryCwd).toLowerCase()
    const seen = new Set<string>([normPrimary])
    const out: string[] = []
    for (const entry of rawDirs.slice(0, 16)) {
      if (typeof entry !== 'string' || !entry.trim()) continue
      if (!isAbsolute(entry.trim())) throw new Error(`Enter the full path of folder "${entry}".`)
      const resolved = resolve(entry.trim())
      const key = resolved.toLowerCase()
      if (seen.has(key)) continue
      if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
        throw new Error(`Folder does not exist: ${resolved}`)
      }
      seen.add(key)
      out.push(resolved)
    }
    return out
  }

  projectRootOf(sessionId: string): string {
    const meta = this.get(sessionId).meta
    return meta.worktree ? meta.worktree.repoRoot : meta.cwd
  }

  worktreeOf(sessionId: string): { path: string; repoRoot: string; branch: string } | null {
    const meta = this.get(sessionId).meta
    if (!meta.worktree) return null
    return { path: meta.cwd, repoRoot: meta.worktree.repoRoot, branch: meta.worktree.branch }
  }

  // ------------------------------------------------------------ persistence

  private scheduleIndexWrite(): void {
    if (this.indexTimer || this.disposed) return
    this.indexTimer = setTimeout(() => {
      this.indexTimer = null
      void this.writeIndex()
    }, 150)
  }

  private async writeIndex(): Promise<void> {
    const seq: Record<string, number> = {}
    const sessions: SessionMeta[] = []
    for (const rt of this.sessions.values()) {
      sessions.push(rt.meta)
      seq[rt.meta.id] = rt.seq
    }
    try {
      await writeJsonAtomic(paths.sessionsIndex(), { version: 1, sessions, seq } satisfies IndexFile)
    } catch (error) {
      console.error('[sessions] could not write the index', error)
    }
  }

  private touch(rt: Runtime, patch: Partial<SessionMeta> = {}): void {
    rt.meta = { ...rt.meta, ...patch, updatedAt: Date.now() }
    this.deps.emit({ type: 'meta', session: rt.meta })
    this.scheduleIndexWrite()
  }

  private setStatus(rt: Runtime, status: SessionStatus, lastError: string | null = null): void {
    if (rt.meta.status === status && rt.meta.lastError === lastError) return
    this.touch(rt, { status, lastError })
  }

  private append(rt: Runtime, entry: NewLogEntry, persist = true): LogEntry {
    rt.seq += 1
    const full = { ...entry, seq: rt.seq, ts: Date.now() } as LogEntry
    if (persist) {
      const line = `${JSON.stringify(full)}\n`
      const file = paths.sessionLog(rt.meta.id)
      void rt.writes.run(async () => {
        try {
          await appendFile(file, line, 'utf8')
        } catch (error) {
          console.error('[sessions] could not append to the log', error)
        }
      })
      this.scheduleIndexWrite()
    }
    this.deps.emit({ type: 'log', sessionId: rt.meta.id, entry: full })
    return full
  }

  private async readLog(rt: Runtime): Promise<LogEntry[]> {
    await rt.writes.idle()
    let raw: string
    try {
      raw = await readFile(paths.sessionLog(rt.meta.id), 'utf8')
    } catch {
      return []
    }
    const entries: LogEntry[] = []
    for (const line of raw.split('\n')) {
      if (!line) continue
      try {
        entries.push(JSON.parse(line) as LogEntry)
      } catch {
        // torn line after a crash; skip
      }
    }
    for (const entry of entries) if (typeof entry.seq === 'number' && entry.seq > rt.seq) rt.seq = entry.seq
    rt.seqChecked = true
    return entries
  }

  private busy(rt: Runtime): boolean {
    return rt.openTurns > 0 || rt.undelivered > 0 || rt.pending.size > 0
  }

  // ------------------------------------------------------------ CRUD

  list(): SessionMeta[] {
    return [...this.sessions.values()].map((rt) => rt.meta).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async create(input: CreateSessionInput): Promise<SessionMeta> {
    const settings = this.deps.settings.get()
    if (!isAbsolute(input.cwd)) throw new Error('Enter the full path of the folder, for example C:\\Projects\\app.')
    let cwd = resolve(input.cwd)
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error('That folder does not exist.')
    const id = randomUUID()
    let worktree: SessionMeta['worktree'] = null
    if (input.isolateInWorktree) {
      const created = await this.deps.createWorktree(cwd, id)
      worktree = { repoRoot: created.repoRoot, branch: created.branch }
      cwd = created.path
    }
    const additionalDirs = this.sanitizeAdditionalDirs(input.additionalDirs, cwd)
    let permissionMode: PermissionMode = input.permissionMode ?? settings.defaultPermissionMode
    if (permissionMode === 'bypassPermissions' && !settings.allowBypassMode) permissionMode = 'default'
    const now = Date.now()
    const meta: SessionMeta = {
      id,
      title: input.title?.trim() || 'New session',
      titleIsCustom: !!input.title?.trim(),
      cwd,
      ...(additionalDirs.length > 0 ? { additionalDirs } : {}),
      engineSessionId: null,
      model: input.model === undefined ? settings.defaultModel : input.model,
      effort: input.effort === undefined ? settings.defaultEffort : input.effort,
      permissionMode,
      status: 'idle',
      lastError: null,
      createdAt: now,
      updatedAt: now,
      pinned: false,
      archived: false,
      unread: false,
      worktree,
      stats: emptyStats()
    }
    await mkdir(paths.sessionDir(id), { recursive: true })
    this.sessions.set(id, this.runtime(meta, 0))
    this.deps.emit({ type: 'meta', session: meta })
    this.scheduleIndexWrite()
    void this.deps.settings.rememberProject(resolve(input.cwd)).catch(() => {})
    for (const extra of additionalDirs) {
      void this.deps.settings.rememberProject(extra).catch(() => {})
    }
    return meta
  }

  async forkInWorktree(sessionId: string, customTitle?: string): Promise<SessionMeta> {
    const source = this.get(sessionId).meta
    const repoRoot = source.worktree ? source.worktree.repoRoot : source.cwd
    const rawTitle = customTitle?.trim() || (source.title.endsWith(' (Fork)') ? source.title : `${source.title} (Fork)`)
    const title = rawTitle.slice(0, 120)
    const forked = await this.create({
      cwd: repoRoot,
      title,
      model: source.model,
      effort: source.effort,
      permissionMode: source.permissionMode,
      additionalDirs: source.additionalDirs,
      isolateInWorktree: true
    })
    const rt = this.get(forked.id)
    const branchLabel = forked.worktree?.branch ?? 'worktree'
    this.append(rt, {
      kind: 'agent',
      message: {
        type: 'system',
        subtype: 'informational',
        uuid: randomUUID(),
        level: 'info',
        content: `Forked "${source.title}" into isolated Git worktree branch ${branchLabel} (${forked.cwd}). Edits here won't touch your main working tree until you merge.`
      }
    })
    return rt.meta
  }

  update(sessionId: string, patch: UpdateSessionInput): SessionMeta {
    const rt = this.get(sessionId)
    const next: Partial<SessionMeta> = {}
    if (typeof patch.title === 'string' && patch.title.trim()) {
      next.title = patch.title.trim().slice(0, 120)
      next.titleIsCustom = true
    }
    if (typeof patch.pinned === 'boolean') next.pinned = patch.pinned
    if (typeof patch.archived === 'boolean') next.archived = patch.archived
    if (typeof patch.unread === 'boolean') next.unread = patch.unread
    if (Array.isArray(patch.additionalDirs)) {
      const cleaned = this.sanitizeAdditionalDirs(patch.additionalDirs, rt.meta.cwd)
      next.additionalDirs = cleaned
      for (const extra of cleaned) {
        void this.deps.settings.rememberProject(extra).catch(() => {})
      }
    }
    if (Object.keys(next).length === 0) return rt.meta
    if (Object.keys(next).length === 1 && 'unread' in next) {
      rt.meta = { ...rt.meta, ...next }
      this.deps.emit({ type: 'meta', session: rt.meta })
      this.scheduleIndexWrite()
    } else {
      this.touch(rt, next)
    }
    return rt.meta
  }

  async delete(sessionId: string): Promise<void> {
    const rt = this.get(sessionId)
    this.stopBackend(rt)
    this.cancelPending(rt, 'The session was deleted.')
    this.sessions.delete(sessionId)
    this.deps.checkpoints?.clearSession(sessionId)
    this.deps.onSessionRemoved(sessionId)
    this.deps.onRulesCleanup?.(sessionId)
    this.deps.emit({ type: 'removed', sessionId })
    await rt.writes.idle()
    await rm(paths.sessionDir(sessionId), { recursive: true, force: true }).catch(() => {})
    if (rt.meta.worktree) {
      await this.deps
        .removeWorktreeIfClean({ path: rt.meta.cwd, repoRoot: rt.meta.worktree.repoRoot })
        .catch(() => false)
    }
    await this.writeIndex()
  }

  async open(sessionId: string): Promise<SessionSnapshot> {
    const rt = this.get(sessionId)
    const log = await this.readLog(rt)
    if (rt.meta.unread) {
      rt.meta = { ...rt.meta, unread: false }
      this.deps.emit({ type: 'meta', session: rt.meta })
      this.scheduleIndexWrite()
    }
    return {
      session: rt.meta,
      log,
      pendingPermissions: [...rt.pending.values()].map((pending) => pending.request),
      capabilities: rt.capabilities,
      checkpoints: (await this.deps.checkpoints?.list(rt.meta.id)) ?? []
    }
  }

  async listCheckpoints(sessionId: string): Promise<CheckpointSummary[]> {
    const rt = this.get(sessionId)
    return (await this.deps.checkpoints?.list(rt.meta.id)) ?? []
  }

  async rewind(sessionId: string, checkpointId: string, mode: RewindMode): Promise<RewindResult> {
    const rt = this.get(sessionId)
    if (this.busy(rt)) {
      throw new Error('Stop the active turn before rewinding.')
    }
    if (!this.deps.checkpoints) {
      throw new Error('Checkpoint service is not enabled.')
    }

    const log = await this.readLog(rt)
    const targetEntry = log.find((entry) => entry.kind === 'user' && entry.id === checkpointId)
    const restoredPrompt = mode !== 'files_only' && targetEntry?.kind === 'user' ? targetEntry.text : null

    const restored = await this.deps.checkpoints.restore(rt.meta.id, checkpointId, {
      cwd: rt.meta.cwd,
      additionalDirs: rt.meta.additionalDirs,
      restoreFiles: mode !== 'chat_only',
      truncateCheckpoints: mode !== 'files_only'
    })

    if (mode === 'files_only') {
      const parts: string[] = []
      if (restored.restoredFiles > 0) parts.push(`restored ${restored.restoredFiles} file${restored.restoredFiles === 1 ? '' : 's'}`)
      if (restored.deletedFiles > 0) parts.push(`removed ${restored.deletedFiles} created file${restored.deletedFiles === 1 ? '' : 's'}`)
      if (restored.skippedFiles > 0) parts.push(`skipped ${restored.skippedFiles} large/missing`)
      const summary = parts.length > 0 ? `Checkpoint restored: ${parts.join(', ')}.` : 'Checkpoint checked: no tracked file changes needed restoring.'
      this.append(rt, { kind: 'notice', level: 'info', text: summary })
      this.touch(rt, {})
      const updatedLog = await this.readLog(rt)
      return {
        restoredFiles: restored.restoredFiles,
        deletedFiles: restored.deletedFiles,
        skippedFiles: restored.skippedFiles,
        restoredPrompt: null,
        session: rt.meta,
        log: updatedLog,
        checkpoints: restored.checkpoints
      }
    }

    // Rewind chat (`both` or `chat_only`): stop live backend so next turn rebuilds cleanly from truncated log
    this.stopBackend(rt)
    const truncatedLog = log.filter((entry) => entry.seq < restored.targetUserSeq)
    const lastSeq = truncatedLog.length > 0 ? truncatedLog[truncatedLog.length - 1].seq : 0

    await rt.writes.run(async () => {
      const file = paths.sessionLog(rt.meta.id)
      const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
      const payload = truncatedLog.map((entry) => JSON.stringify(entry)).join('\n') + (truncatedLog.length > 0 ? '\n' : '')
      await writeFile(temp, payload, 'utf8')
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await rename(temp, file)
          break
        } catch (err) {
          const code = (err as { code?: string })?.code
          if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
            await new Promise((r) => setTimeout(r, 20 * (attempt + 1)))
            continue
          }
          throw err
        }
      }
    })

    rt.seq = lastSeq
    rt.seqChecked = true
    rt.meta = {
      ...rt.meta,
      engineSessionId: null,
      status: 'idle',
      lastError: null,
      updatedAt: Date.now()
    }
    await this.writeIndex()
    this.deps.emit({
      type: 'reset',
      sessionId: rt.meta.id,
      session: rt.meta,
      log: truncatedLog,
      checkpoints: restored.checkpoints
    })

    return {
      restoredFiles: restored.restoredFiles,
      deletedFiles: restored.deletedFiles,
      skippedFiles: restored.skippedFiles,
      restoredPrompt,
      session: rt.meta,
      log: truncatedLog,
      checkpoints: restored.checkpoints
    }
  }

  async readAttachment(sessionId: string, attachmentId: string): Promise<string | null> {
    this.get(sessionId)
    if (!/^[A-Za-z0-9_-]{1,64}\.(png|jpg|gif|webp)$/.test(attachmentId)) return null
    try {
      const data = await readFile(join(paths.attachmentsDir(sessionId), attachmentId))
      const ext = attachmentId.split('.').pop() as string
      const mime = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`
      return `data:${mime};base64,${data.toString('base64')}`
    } catch {
      return null
    }
  }

  // ------------------------------------------------------------ external MCP tool execution

  /**
   * Executes a workspace tool called by an external AI via DRE Code's MCP Workspace Server,
   * recording both the call and result in the session transcript and gating on PermissionDock.
   */
  async executeExternalToolCall(params: {
    sessionId: string
    toolName: string
    input: Record<string, unknown>
    actor: string
    signal: AbortSignal
  }): Promise<WorkspaceToolResult> {
    const { sessionId, toolName, input, actor, signal } = params
    const rt = this.get(sessionId)
    if (!this.deps.tools) throw new Error('Workspace tool registry is not initialized.')
    await this.readLog(rt)

    const callId = `mcp_in_${randomUUID().slice(0, 12)}`
    const projectRoot = rt.meta.worktree ? rt.meta.worktree.repoRoot : rt.meta.cwd

    this.append(rt, {
      kind: 'agent',
      message: {
        type: 'assistant',
        uuid: randomUUID(),
        session_id: rt.meta.engineSessionId ?? rt.meta.id,
        parent_tool_use_id: null,
        message: {
          id: `msg_${callId}`,
          role: 'assistant',
          content: [{ type: 'tool_use', id: callId, name: toolName, input, actor }]
        }
      }
    })

    const ctx: ToolExecutionContext = {
      sessionId: rt.meta.id,
      cwd: rt.meta.cwd,
      additionalDirs: rt.meta.additionalDirs ?? [],
      projectRoot,
      signal,
      extraEnv: this.deps.settings.get().extraEnv,
      searxngUrl: this.deps.settings.get().searxngUrl,
      getPermissionMode: () => rt.meta.permissionMode,
      setPermissionMode: async (nextMode) => {
        await this.setPermissionMode(rt.meta.id, nextMode)
      },
      onProgress: (elapsed) => {
        this.append(
          rt,
          {
            kind: 'agent',
            message: { type: 'tool_progress', tool_use_id: callId, elapsed_time_seconds: elapsed }
          },
          false
        )
      },
      recordFileChange: (absPath, kind) =>
        this.deps.checkpoints?.recordBeforeMutate(rt.meta.id, absPath, kind, rt.meta.cwd, rt.meta.additionalDirs ?? []) ??
        Promise.resolve(),
      recordShellActivity: () => this.deps.checkpoints?.markShellActivity(rt.meta.id) ?? Promise.resolve()
    }

    const res = await this.deps.tools.executeGated({
      toolUseId: callId,
      toolName,
      rawInput: input,
      ctx,
      allowBypassMode: this.deps.settings.get().allowBypassMode,
      actor,
      askUser: (req) =>
        this.onPermission(rt, req.toolName, req.input, {
          signal: req.signal,
          toolUseID: req.toolUseId,
          suggestions: req.suggestions,
          suppressAlwaysAllowRule: !req.canAlwaysAllow,
          defaultToNo: req.defaultToNo,
          decisionReason: req.decisionReason,
          actor: req.actor
        })
    })

    if (res.denied) {
      this.append(rt, {
        kind: 'agent',
        message: {
          type: 'system',
          subtype: 'permission_denied',
          uuid: randomUUID(),
          tool_name: toolName,
          tool_use_id: callId,
          message: res.denialMessage ?? res.text
        }
      })
    }

    this.append(rt, {
      kind: 'agent',
      message: {
        type: 'user',
        uuid: randomUUID(),
        session_id: rt.meta.engineSessionId ?? rt.meta.id,
        parent_tool_use_id: null,
        tool_use_result: res.structured,
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: callId,
              content: res.text,
              is_error: Boolean(res.isError)
            }
          ]
        }
      }
    })

    return res
  }

  // ------------------------------------------------------------ engine

  private engineFingerprint(): string {
    const settings = this.deps.settings.get()
    return createHash('sha256')
      .update(
        JSON.stringify([
          settings.loadProjectSettings,
          settings.loadLegacyProjectFiles,
          settings.appendSystemPrompt,
          settings.extraEnv,
          settings.allowBypassMode,
          settings.showThinking,
          settings.providers,
          settings.mcpServers,
          this.deps.settings.keysFingerprint()
        ])
      )
      .digest('hex')
  }

  private onSettingsChanged(): void {
    const fingerprint = this.engineFingerprint()
    const source = this.deps.settings.authState().source
    const credentialsChanged = fingerprint !== this.lastFingerprint || source !== this.lastAuthSource

    if (!this.deps.settings.get().allowBypassMode) {
      for (const rt of this.sessions.values()) {
        if (rt.meta.permissionMode !== 'bypassPermissions') continue
        this.touch(rt, { permissionMode: 'default' })
        const backend = rt.backend
        if (!backend) continue
        void backend.setPermissionMode('default').catch(() => {
          if (rt.backend === backend) this.fail(rt, new Error('The engine could not leave the "No approvals" mode.'))
        })
      }
    }

    if (fingerprint !== this.lastFingerprint) {
      this.lastFingerprint = fingerprint
      this.markBackendsStale()
    }
    this.lastAuthSource = source

    if (credentialsChanged && source !== 'none') {
      for (const rt of this.sessions.values()) {
        if (rt.meta.lastError === 'missing_credentials') this.setStatus(rt, 'idle')
      }
    }
  }

  private markBackendsStale(): void {
    for (const rt of this.sessions.values()) {
      if (!rt.backend) continue
      if (!this.busy(rt)) this.stopBackend(rt)
      else rt.backendStale = true
    }
  }

  private stopBackend(rt: Runtime): void {
    if (rt.idleTimer) clearTimeout(rt.idleTimer)
    rt.idleTimer = null
    const backend = rt.backend
    rt.backend = null
    rt.described = null
    rt.backendStale = false
    rt.initPersisted = false
    rt.openTurns = 0
    backend?.close()
  }

  private armIdleTimer(rt: Runtime): void {
    if (rt.idleTimer) clearTimeout(rt.idleTimer)
    rt.idleTimer = setTimeout(() => {
      rt.idleTimer = null
      if (!this.busy(rt)) this.stopBackend(rt)
    }, IDLE_SHUTDOWN_MS)
    rt.idleTimer.unref?.()
  }

  private async ensureBackend(rt: Runtime): Promise<AgentBackend> {
    if (rt.backend && rt.backendStale && !this.busy(rt)) this.stopBackend(rt)
    if (rt.backend) return rt.backend

    const history = await this.readLog(rt)
    const settings = this.deps.settings.get()
    if (rt.meta.permissionMode === 'bypassPermissions' && !settings.allowBypassMode) {
      this.touch(rt, { permissionMode: 'default' })
    }

    let backend: AgentBackend | null = null
    const isCurrent = (): boolean => rt.backend === backend && backend !== null
    const projectRoot = rt.meta.worktree ? rt.meta.worktree.repoRoot : rt.meta.cwd

    backend = this.deps.backendFactory({
      sessionId: rt.meta.id,
      cwd: rt.meta.cwd,
      projectRoot,
      getAdditionalDirs: () => rt.meta.additionalDirs ?? [],
      getSessionTitle: () => ({ title: rt.meta.title, isCustom: rt.meta.titleIsCustom }),
      history,
      resume: rt.meta.engineSessionId,
      model: rt.meta.model,
      effort: rt.meta.effort,
      permissionMode: rt.meta.permissionMode,
      settings,
      getSettings: () => this.deps.settings.get(),
      onBeforeFileMutate: (absPath, kind) =>
        this.deps.checkpoints?.recordBeforeMutate(rt.meta.id, absPath, kind, rt.meta.cwd, rt.meta.additionalDirs ?? []) ??
        Promise.resolve(),
      onShellActivity: () => this.deps.checkpoints?.markShellActivity(rt.meta.id) ?? Promise.resolve(),
      callbacks: {
        onMessage: (message) => {
          if (isCurrent()) this.onEngineMessage(rt, message)
        },
        onPermission: (toolName, input, ask) =>
          isCurrent()
            ? this.onPermission(rt, toolName, input, ask)
            : Promise.resolve({ behavior: 'deny', message: 'The session was closed.' }),
        onClosed: (error) => {
          if (isCurrent()) this.onEngineClosed(rt, error)
        },
        onStderr: (text) => {
          if (process.env.DRE_CODE_DEBUG) console.error(`[engine ${rt.meta.id.slice(0, 8)}] ${text.trimEnd()}`)
        }
      }
    })
    rt.backend = backend
    rt.backendStale = false
    rt.initPersisted = false
    rt.described = this.describe(rt, backend)
    return backend
  }

  private async describe(rt: Runtime, backend: AgentBackend): Promise<BackendDescription | null> {
    try {
      const description = await backend.describe()
      if (rt.backend !== backend) return null
      rt.capabilities = {
        models: description.models,
        commands: description.commands,
        tools: rt.capabilities?.tools ?? [],
        skills: rt.capabilities?.skills ?? [],
        mcpServers: rt.capabilities?.mcpServers ?? [],
        engineVersion: rt.capabilities?.engineVersion ?? null,
        apiKeySource: rt.capabilities?.apiKeySource ?? null
      }
      this.deps.emit({ type: 'capabilities', sessionId: rt.meta.id, capabilities: rt.capabilities })
      return description
    } catch {
      return null
    }
  }

  private isLive(rt: Runtime): boolean {
    return !this.disposed && this.sessions.get(rt.meta.id) === rt
  }

  send(sessionId: string, input: UserInput): Promise<void> {
    const rt = this.get(sessionId)
    return rt.sendQueue.run(() => this.accept(rt, input))
  }

  private async accept(rt: Runtime, input: UserInput): Promise<void> {
    if (!this.isLive(rt)) return
    const text = typeof input.text === 'string' ? input.text : ''
    const images = Array.isArray(input.images) ? input.images.slice(0, MAX_IMAGES) : []
    const contextFiles = Array.isArray(input.contextFiles) ? input.contextFiles.slice(0, 12) : []
    const contextUrls = Array.isArray(input.contextUrls) ? input.contextUrls.slice(0, 6) : []
    if (!text.trim() && images.length === 0 && contextFiles.length === 0 && contextUrls.length === 0) return
    if (text.length > MAX_PROMPT_CHARS) throw new Error('That message is too long to send.')

    if (!this.deps.mock && this.deps.settings.authState().source === 'none') {
      this.append(rt, {
        kind: 'notice',
        level: 'error',
        text: 'No AI provider credential is configured. Add an API key in Settings > Providers (or start Ollama / LM Studio locally).'
      })
      this.setStatus(rt, 'error', 'missing_credentials')
      throw new Error('Add an API key in Settings before sending.')
    }

    const refs = await this.saveImages(rt, images)
    if (!rt.seqChecked) await this.readLog(rt)
    if (!this.isLive(rt)) return

    let backend: AgentBackend
    try {
      backend = await this.ensureBackend(rt)
    } catch (error) {
      this.fail(rt, error)
      throw new Error('The engine could not be started.')
    }
    const described = rt.described

    const badges = [
      ...contextFiles.map((f) => ({ kind: 'file' as const, label: f.name })),
      ...contextUrls.map((u) => ({ kind: 'url' as const, label: u }))
    ]

    const id = randomUUID()
    const userEntry = this.append(rt, {
      kind: 'user',
      id,
      text,
      images: refs,
      ...(badges.length > 0 ? { attachments: badges } : {})
    })
    await this.deps.checkpoints
      ?.beginTurn(rt.meta.id, {
        id,
        userSeq: userEntry.seq,
        promptPreview: titleFromPrompt(text || contextFiles[0]?.name || contextUrls[0] || '')
      })
      .catch(() => {})
    const titleSeed = text.trim() || contextFiles[0]?.name || contextUrls[0] || ''
    if (!rt.meta.titleIsCustom && rt.meta.title === 'New session' && titleSeed) {
      this.touch(rt, { title: titleFromPrompt(titleSeed) })
    }
    rt.undelivered += 1
    if (rt.idleTimer) clearTimeout(rt.idleTimer)
    if (rt.meta.status !== 'awaiting_input') this.setStatus(rt, 'running')

    const contextSections: string[] = []
    if (contextUrls.length > 0) {
      contextSections.push(` Inspect these attached web URLs:\n${contextUrls.map((u) => `- ${u}`).join('\n')}`)
    }
    for (const cf of contextFiles) {
      const attr = cf.path ? ` name="${cf.name}" path="${cf.path}"` : ` name="${cf.name}"`
      contextSections.push(`<attached_file${attr}>\n${cf.content}\n</attached_file>`)
    }
    const fullAgentText = [
      text.trim() || (contextFiles.length > 0 || contextUrls.length > 0 ? 'Please review the attached context.' : ''),
      ...contextSections
    ]
      .filter(Boolean)
      .join('\n\n')

    const content: AgentPromptMessage['message']['content'] =
      images.length > 0
        ? [
            ...images.map((image) => ({
              type: 'image' as const,
              source: { type: 'base64' as const, media_type: image.mediaType, data: image.dataBase64 }
            })),
            ...(fullAgentText.trim() ? [{ type: 'text' as const, text: fullAgentText }] : [])
          ]
        : fullAgentText
    const message: AgentPromptMessage = {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      uuid: id,
      origin: { kind: 'human' }
    }
    const ticket = rt.interruptSeq
    rt.delivery = rt.delivery
      .then(() => this.deliver(rt, backend, described, message, ticket))
      .catch((error) => console.error('[sessions] delivery failed', error))
  }

  private settle(rt: Runtime): void {
    if (this.busy(rt)) return
    if (rt.meta.status === 'running') this.setStatus(rt, 'idle')
    if (rt.backend && !rt.idleTimer) this.armIdleTimer(rt)
  }

  private async deliver(
    rt: Runtime,
    backend: AgentBackend,
    described: Promise<BackendDescription | null> | null,
    message: AgentPromptMessage,
    ticket: number
  ): Promise<void> {
    let current = backend
    let waitFor = described
    for (let attempt = 0; ; attempt++) {
      if (waitFor) await waitFor
      if (!this.isLive(rt)) return
      if (ticket !== rt.interruptSeq) {
        rt.undelivered = Math.max(0, rt.undelivered - 1)
        this.append(rt, { kind: 'notice', level: 'info', text: 'Stopped before this message reached the agent.' })
        this.settle(rt)
        return
      }
      if (rt.backend !== current) {
        if (rt.meta.status === 'error' || attempt > 0) {
          rt.undelivered = Math.max(0, rt.undelivered - 1)
          this.settle(rt)
          return
        }
        try {
          current = await this.ensureBackend(rt)
        } catch (error) {
          rt.undelivered = Math.max(0, rt.undelivered - 1)
          this.fail(rt, error)
          return
        }
        waitFor = rt.described
        continue
      }
      rt.undelivered = Math.max(0, rt.undelivered - 1)
      current.send(message)
      rt.openTurns += 1
      if (rt.meta.status !== 'awaiting_input') this.setStatus(rt, 'running')
      return
    }
  }

  private async saveImages(rt: Runtime, images: ImageAttachment[]): Promise<ImageAttachmentRef[]> {
    if (images.length === 0) return []
    const dir = paths.attachmentsDir(rt.meta.id)
    await mkdir(dir, { recursive: true })
    const refs: ImageAttachmentRef[] = []
    for (const image of images) {
      const ext = IMAGE_EXT[image.mediaType]
      if (!ext || typeof image.dataBase64 !== 'string') throw new Error('Unsupported image type.')
      const data = Buffer.from(image.dataBase64, 'base64')
      if (data.length === 0 || data.length > MAX_IMAGE_BYTES) throw new Error('An attached image is too large (limit 8 MB).')
      const id = `${randomUUID()}.${ext}`
      await writeFile(join(dir, id), data)
      refs.push({ id, name: String(image.name ?? 'image').slice(0, 200), mediaType: image.mediaType, bytes: data.length })
    }
    return refs
  }

  async interrupt(sessionId: string): Promise<void> {
    const rt = this.get(sessionId)
    rt.interruptSeq += 1
    this.cancelPending(rt, 'Stopped by the user.', true)
    const backend = rt.backend
    if (!backend) {
      this.setStatus(rt, 'idle')
      return
    }
    const timeout = new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 5000))
    const outcome = await Promise.race([backend.interrupt().then(() => 'ok' as const, () => 'failed' as const), timeout])
    if (outcome !== 'ok' && rt.backend === backend) {
      this.stopBackend(rt)
      this.append(rt, { kind: 'end', reason: 'stopped' })
      this.append(rt, { kind: 'notice', level: 'warn', text: 'The engine did not stop in time and was shut down.' })
      this.setStatus(rt, 'idle')
    }
  }

  async setPermissionMode(sessionId: string, mode: PermissionMode): Promise<SessionMeta> {
    const rt = this.get(sessionId)
    if (mode === 'bypassPermissions' && !this.deps.settings.get().allowBypassMode) {
      throw new Error('Bypass mode is turned off in Settings.')
    }
    if (rt.backend) await rt.backend.setPermissionMode(mode)
    this.touch(rt, { permissionMode: mode })
    return rt.meta
  }

  async setModel(sessionId: string, model: string | null): Promise<SessionMeta> {
    const rt = this.get(sessionId)
    if (rt.backend) await rt.backend.setModel(model)
    this.touch(rt, { model })
    return rt.meta
  }

  setEffort(sessionId: string, effort: EffortLevel | null): SessionMeta {
    const rt = this.get(sessionId)
    this.touch(rt, { effort })
    if (rt.backend) {
      if (!this.busy(rt)) this.stopBackend(rt)
      else rt.backendStale = true
    }
    return rt.meta
  }

  private fail(rt: Runtime, error: unknown): void {
    const text = error instanceof Error ? error.message : String(error)
    const hadTurn = this.busy(rt)
    this.stopBackend(rt)
    this.cancelPending(rt, 'The engine stopped.')
    if (hadTurn) this.append(rt, { kind: 'end', reason: 'crashed' })
    this.append(rt, { kind: 'notice', level: 'error', text: `The engine stopped unexpectedly: ${text}` })
    this.setStatus(rt, 'error', text)
    this.deps.notify(rt.meta, 'error', text)
  }

  private onEngineClosed(rt: Runtime, error: Error | null): void {
    if (this.disposed) return
    if (error) {
      this.fail(rt, error)
      return
    }
    const wasBusy = this.busy(rt)
    this.stopBackend(rt)
    this.cancelPending(rt, 'The engine stopped.')
    if (wasBusy) {
      this.append(rt, { kind: 'end', reason: 'crashed' })
      this.append(rt, { kind: 'notice', level: 'warn', text: 'The engine exited before the turn finished.' })
    }
    this.setStatus(rt, 'idle')
  }

  private adoptMode(rt: Runtime, mode: PermissionMode | undefined): PermissionMode | null {
    if (!mode || mode === rt.meta.permissionMode) return null
    if (mode === 'bypassPermissions' && !this.deps.settings.get().allowBypassMode) {
      void rt.backend?.setPermissionMode('default').catch(() => {})
      return null
    }
    return mode
  }

  private onEngineMessage(rt: Runtime, message: AgentMessage): void {
    if (message.type === 'stream_event') {
      this.deps.emit({ type: 'partial', sessionId: rt.meta.id, message })
      return
    }
    if (message.type === 'system' && message.subtype === 'session_state_changed') {
      this.onEngineState(rt, message.state)
      return
    }
    let how = disposition(message)
    if (how === 'drop') return

    if (message.type === 'system' && message.subtype === 'init') {
      if (rt.idleTimer) clearTimeout(rt.idleTimer)
      rt.idleTimer = null
      rt.openTurns = Math.max(rt.openTurns, 1)
      if (rt.meta.status === 'idle') this.setStatus(rt, 'running')
      if (rt.initPersisted) how = 'forward'
      rt.initPersisted = true
      rt.capabilities = {
        models: rt.capabilities?.models ?? [],
        commands: rt.capabilities?.commands ?? [],
        tools: message.tools ?? [],
        skills: message.skills ?? [],
        mcpServers: (message.mcp_servers ?? []).map((server) => ({ name: server.name, status: server.status })),
        engineVersion: message.engine_version ?? null,
        apiKeySource: message.apiKeySource ? String(message.apiKeySource) : null
      }
      this.deps.emit({ type: 'capabilities', sessionId: rt.meta.id, capabilities: rt.capabilities })
      const patch: Partial<SessionMeta> = {}
      if (message.session_id && message.session_id !== rt.meta.engineSessionId) patch.engineSessionId = message.session_id
      const mode = this.adoptMode(rt, message.permissionMode)
      if (mode) patch.permissionMode = mode
      if (Object.keys(patch).length > 0) this.touch(rt, patch)
    } else if (message.type === 'system' && message.subtype === 'status') {
      const mode = this.adoptMode(rt, message.permissionMode)
      if (mode) this.touch(rt, { permissionMode: mode })
    } else if (message.type === 'assistant' && !message.parent_tool_use_id) {
      const usage = message.message?.usage as unknown as Record<string, unknown> | undefined
      if (usage) {
        const count = (key: string): number => (typeof usage[key] === 'number' ? (usage[key] as number) : 0)
        const total =
          count('input_tokens') + count('cache_read_input_tokens') + count('cache_creation_input_tokens') + count('output_tokens')
        if (total > 0 && total !== rt.meta.stats.contextTokens) {
          rt.meta = { ...rt.meta, stats: { ...rt.meta.stats, contextTokens: total } }
        }
      }
    }

    this.append(rt, { kind: 'agent', message }, how === 'persist')

    if (message.type === 'result') this.onTurnResult(rt, message)
  }

  private onTurnResult(rt: Runtime, message: Extract<AgentMessage, { type: 'result' }>): void {
    const stats = { ...rt.meta.stats }
    stats.costUsd = typeof message.total_cost_usd === 'number' ? message.total_cost_usd : stats.costUsd
    stats.turns += 1
    stats.durationMs += typeof message.duration_ms === 'number' ? message.duration_ms : 0
    let input = 0
    let output = 0
    let window = 0
    for (const usage of Object.values(message.modelUsage ?? {})) {
      input += (usage.inputTokens ?? 0) + (usage.cacheReadInputTokens ?? 0) + (usage.cacheCreationInputTokens ?? 0)
      output += usage.outputTokens ?? 0
      window = Math.max(window, usage.contextWindow ?? 0)
    }
    if (input > 0) stats.inputTokens += input
    if (output > 0) stats.outputTokens += output
    if (window > 0) stats.contextWindow = window
    if (input + output > 0) stats.contextTokens = input + output

    rt.openTurns =
      typeof message.queued_turn_count === 'number' ? message.queued_turn_count : Math.max(0, rt.openTurns - 1)
    const failed = message.subtype !== 'success' || message.is_error
    if (rt.openTurns === 0 && rt.undelivered === 0 && rt.pending.size === 0) {
      this.touch(rt, { stats, status: 'idle', lastError: null, unread: true })
      this.deps.notify(rt.meta, failed ? 'error' : 'done', failed ? 'The turn ended with an error.' : 'Finished the turn.')
      if (rt.backendStale) this.stopBackend(rt)
      else this.armIdleTimer(rt)
    } else {
      this.touch(rt, { stats })
    }
  }

  private onEngineState(rt: Runtime, state: 'idle' | 'running' | 'requires_action'): void {
    if (state === 'running') {
      rt.openTurns = Math.max(rt.openTurns, 1)
      if (rt.meta.status === 'idle') this.setStatus(rt, 'running')
      return
    }
    if (state === 'idle' && rt.openTurns > 0 && rt.undelivered === 0 && rt.pending.size === 0) {
      rt.openTurns = 0
      this.settle(rt)
      if (rt.backendStale) this.stopBackend(rt)
      else this.armIdleTimer(rt)
    }
  }

  // ------------------------------------------------------------ approvals

  private onPermission(
    rt: Runtime,
    toolName: string,
    input: Record<string, unknown>,
    ask: PermissionAsk
  ): Promise<PermissionBackendResult> {
    return new Promise((resolvePerm) => {
      const requestId = randomUUID()
      const request: PermissionRequest = {
        requestId,
        sessionId: rt.meta.id,
        kind: toolName === 'AskUserQuestion' ? 'question' : toolName === 'ExitPlanMode' ? 'plan' : 'tool',
        toolName,
        toolUseId: ask.toolUseID,
        input,
        title: ask.title,
        displayName: ask.displayName,
        description: ask.description,
        decisionReason: ask.decisionReason,
        blockedPath: ask.blockedPath,
        actor: ask.actor,
        suggestions: ask.suggestions,
        canAlwaysAllow: !!ask.suggestions?.length && !ask.suppressAlwaysAllowRule,
        defaultToNo: !!ask.defaultToNo,
        agentId: ask.agentID,
        createdAt: Date.now()
      }
      rt.pending.set(requestId, { request, input, resolve: resolvePerm })
      this.setStatus(rt, 'awaiting_input')
      this.deps.emit({ type: 'permission_request', sessionId: rt.meta.id, request })
      this.deps.notify(rt.meta, 'needs_input', request.kind === 'question' ? 'Has a question for you.' : 'Needs your approval.')

      const onAbort = (): void => {
        if (!rt.pending.has(requestId)) return
        this.closePending(rt, requestId, 'cancelled')
        resolvePerm({ behavior: 'deny', message: 'The request was cancelled.', toolUseID: ask.toolUseID })
      }
      if (ask.signal.aborted) onAbort()
      else ask.signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private closePending(
    rt: Runtime,
    requestId: string,
    decision: 'allow' | 'allow_session' | 'allow_always' | 'deny' | 'cancelled',
    message?: string
  ): PendingPermission | null {
    const pending = rt.pending.get(requestId)
    if (!pending) return null
    rt.pending.delete(requestId)
    this.append(rt, {
      kind: 'permission',
      requestId,
      toolUseId: pending.request.toolUseId,
      toolName: pending.request.toolName,
      decision,
      ...(message ? { message } : {})
    })
    this.deps.emit({ type: 'permission_closed', sessionId: rt.meta.id, requestId })
    if (rt.pending.size === 0 && rt.meta.status === 'awaiting_input') {
      this.setStatus(rt, (rt.backend && rt.openTurns > 0) || rt.undelivered > 0 ? 'running' : 'idle')
    }
    return pending
  }

  private cancelPending(rt: Runtime, message: string, interrupt = false): void {
    for (const requestId of [...rt.pending.keys()]) {
      const pending = this.closePending(rt, requestId, 'cancelled')
      pending?.resolve({ behavior: 'deny', message, interrupt, toolUseID: pending.request.toolUseId })
    }
  }

  respondPermission(sessionId: string, requestId: string, decision: PermissionDecision): void {
    const rt = this.get(sessionId)
    const waiting = rt.pending.get(requestId)
    if (!waiting) return
    const { request, input } = waiting

    if (decision.behavior === 'allow') {
      const effectiveScope =
        request.canAlwaysAllow && (decision.scope === 'session' || decision.scope === 'project' || decision.scope === 'always')
          ? decision.scope
          : 'once'

      const setMode = request.kind === 'plan' ? decision.setMode : undefined
      if (setMode) {
        if (setMode === 'bypassPermissions' && !this.deps.settings.get().allowBypassMode) {
          throw new Error('Bypass mode is turned off in Settings.')
        }
      }

      // Only question cards may inject answers into tool input; tool calls run with the exact input requested.
      let finalInput = input
      if (request.kind === 'question') {
        const answers = (decision.updatedInput as { answers?: unknown } | undefined)?.answers
        if (answers && typeof answers === 'object' && !Array.isArray(answers)) {
          const clean: Record<string, string> = {}
          for (const [question, answer] of Object.entries(answers)) {
            if (typeof answer === 'string') clean[question.slice(0, 2000)] = answer.slice(0, 8000)
          }
          finalInput = { ...input, answers: clean }
        }
      }

      const loggedDecision =
        effectiveScope === 'session' ? 'allow_session' : effectiveScope === 'project' || effectiveScope === 'always' ? 'allow_always' : 'allow'

      const pending = this.closePending(rt, requestId, loggedDecision)
      if (setMode) {
        this.touch(rt, { permissionMode: setMode })
        void rt.backend?.setPermissionMode(setMode).catch(() => {})
      }
      pending?.resolve({
        behavior: 'allow',
        scope: effectiveScope,
        updatedInput: finalInput,
        ...(setMode ? { setMode } : {}),
        toolUseID: request.toolUseId
      })
      return
    }

    const message = decision.message?.trim() || 'The user declined this action.'
    const pending = this.closePending(rt, requestId, 'deny', decision.message?.trim() || undefined)
    pending?.resolve({
      behavior: 'deny',
      message,
      ...(decision.interrupt ? { interrupt: true } : {}),
      toolUseID: request.toolUseId
    })
  }
}
