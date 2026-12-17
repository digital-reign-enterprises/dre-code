// Tracks long-running background commands / dev servers started via the Shell tool,
// detects localhost URLs in stdout/stderr, and provides clean process-tree shutdown.

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import type { BackgroundProcessInfo } from '@shared/types'
import { findExecutable } from '../util/which'

const STRIPPED_ENV = new Set(['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'ELECTRON_RENDERER_URL'])
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\)|[@-Z\\-_])/g
const URL_RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}(?:\/[^\s"'`<>)]*)?/gi
const PORT_PHRASE_RE = /\b(?:listening|running|started|available|serving|bound)\s+(?:on|at)\s+(?:https?:\/\/[^\s]*|port\s+|:)(\d{2,5})\b/gi
const MAX_BUFFER_CHARS = 64_000
const OUTPUT_TAIL_CHARS = 16_000
const EMIT_DEBOUNCE_MS = 150

export function stripAnsiCodes(text: string): string {
  return text.replace(ANSI_RE, '')
}

export function extractLocalUrls(text: string): string[] {
  const clean = stripAnsiCodes(text)
  const seen = new Set<string>()
  const out: string[] = []

  const add = (raw: string): void => {
    const normalized = raw
      .replace(/^(https?:\/\/)(?:0\.0\.0\.0|\[::1\])/i, '$1localhost')
      .replace(/[.,;:!?)]+$/, '')
      .replace(/\/$/, '')
    if (!seen.has(normalized)) {
      seen.add(normalized)
      out.push(normalized)
    }
  }

  for (const match of clean.matchAll(URL_RE)) {
    add(match[0])
  }
  for (const match of clean.matchAll(PORT_PHRASE_RE)) {
    const port = Number(match[1])
    if (Number.isInteger(port) && port >= 80 && port <= 65535) {
      add(`http://localhost:${port}`)
    }
  }
  return out
}

export function resolveShellInvocation(command: string): { file: string; args: string[]; detached: boolean } {
  if (process.platform === 'win32') {
    const fallback = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const file = findExecutable('pwsh') ?? findExecutable('powershell') ?? fallback
    return {
      file,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
      detached: false
    }
  }
  const envShell = process.env.SHELL
  const file = envShell && isAbsolute(envShell) ? envShell : findExecutable('bash') ?? '/bin/sh'
  return {
    file,
    args: ['-lc', command],
    detached: true
  }
}

export function killProcessTree(pid: number | undefined | null): void {
  if (!pid) return
  if (process.platform === 'win32') {
    execFile('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, () => {})
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already exited
    }
  }
}

export function buildShellEnv(extraEnv?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries({ ...process.env, ...extraEnv })) {
    if (typeof v === 'string' && !STRIPPED_ENV.has(k)) env[k] = v
  }
  env.CI = env.CI ?? '1'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

interface ManagedProcess {
  info: BackgroundProcessInfo
  child: ChildProcess | null
  rawOutput: string
}

export class BackgroundProcessService {
  private readonly procs = new Map<string, ManagedProcess>()
  private emitTimer: NodeJS.Timeout | null = null

  constructor(private readonly onChange: (list: BackgroundProcessInfo[]) => void) {}

  private snapshot(): BackgroundProcessInfo[] {
    return [...this.procs.values()]
      .map((entry) => ({
        ...entry.info,
        urls: [...entry.info.urls]
      }))
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  private emitNow(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer)
      this.emitTimer = null
    }
    this.onChange(this.snapshot())
  }

  private scheduleEmit(): void {
    if (this.emitTimer) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      this.onChange(this.snapshot())
    }, EMIT_DEBOUNCE_MS)
    this.emitTimer.unref?.()
  }

  list(sessionId?: string): BackgroundProcessInfo[] {
    const all = this.snapshot()
    return sessionId ? all.filter((p) => p.sessionId === sessionId) : all
  }

  async start(opts: {
    sessionId: string
    cwd: string
    command: string
    label?: string
    extraEnv?: Record<string, string>
    waitMs?: number
  }): Promise<BackgroundProcessInfo> {
    const id = `proc_${randomUUID().slice(0, 10)}`
    const { file, args, detached } = resolveShellInvocation(opts.command)
    const env = buildShellEnv(opts.extraEnv)
    const waitMs = Math.max(200, opts.waitMs ?? 2500)

    const managed: ManagedProcess = {
      info: {
        id,
        sessionId: opts.sessionId,
        command: opts.command,
        label: opts.label?.trim() || opts.command.split(/\s+/).slice(0, 4).join(' '),
        cwd: opts.cwd,
        pid: null,
        status: 'running',
        exitCode: null,
        startedAt: Date.now(),
        endedAt: null,
        urls: [],
        outputTail: ''
      },
      child: null,
      rawOutput: ''
    }
    this.procs.set(id, managed)

    const child = spawn(file, args, {
      cwd: opts.cwd,
      env,
      windowsHide: true,
      detached,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    managed.child = child
    managed.info.pid = child.pid ?? null
    this.emitNow()

    return new Promise((resolveStart) => {
      let settled = false
      const settle = (): void => {
        if (settled) return
        settled = true
        clearTimeout(waitTimer)
        resolveStart({ ...managed.info, urls: [...managed.info.urls] })
      }

      const waitTimer = setTimeout(settle, waitMs)
      waitTimer.unref?.()

      const appendChunk = (chunk: Buffer | string): void => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        managed.rawOutput = (managed.rawOutput + text).slice(-MAX_BUFFER_CHARS)
        managed.info.outputTail = stripAnsiCodes(managed.rawOutput).slice(-OUTPUT_TAIL_CHARS)
        const detected = extractLocalUrls(managed.info.outputTail)
        let addedUrl = false
        for (const u of detected) {
          if (!managed.info.urls.includes(u)) {
            managed.info.urls.push(u)
            addedUrl = true
          }
        }
        if (addedUrl) {
          this.emitNow()
          settle()
        } else {
          this.scheduleEmit()
        }
      }

      child.stdout?.on('data', appendChunk)
      child.stderr?.on('data', appendChunk)

      child.on('error', (err) => {
        managed.rawOutput = (managed.rawOutput + `\nFailed to start process: ${err.message}`).slice(-MAX_BUFFER_CHARS)
        managed.info.outputTail = stripAnsiCodes(managed.rawOutput).slice(-OUTPUT_TAIL_CHARS)
        if (managed.info.status === 'running') {
          managed.info.status = 'exited'
          managed.info.exitCode = -1
          managed.info.endedAt = Date.now()
        }
        managed.child = null
        this.emitNow()
        settle()
      })

      child.on('close', (code) => {
        if (managed.info.status === 'running') {
          managed.info.status = 'exited'
          managed.info.exitCode = code
          managed.info.endedAt = Date.now()
        }
        managed.child = null
        this.emitNow()
        settle()
      })
    })
  }

  stop(processId: string): boolean {
    const managed = this.procs.get(processId)
    if (!managed || managed.info.status !== 'running') return false
    killProcessTree(managed.info.pid)
    managed.info.status = 'stopped'
    managed.info.endedAt = Date.now()
    managed.child = null
    this.emitNow()
    return true
  }

  remove(processId: string): void {
    const managed = this.procs.get(processId)
    if (!managed) return
    if (managed.info.status === 'running') {
      killProcessTree(managed.info.pid)
    }
    this.procs.delete(processId)
    this.emitNow()
  }

  stopForSession(sessionId: string): void {
    let changed = false
    for (const [id, managed] of this.procs.entries()) {
      if (managed.info.sessionId !== sessionId) continue
      if (managed.info.status === 'running') killProcessTree(managed.info.pid)
      this.procs.delete(id)
      changed = true
    }
    if (changed) this.emitNow()
  }

  dispose(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer)
      this.emitTimer = null
    }
    for (const managed of this.procs.values()) {
      if (managed.info.status === 'running') {
        killProcessTree(managed.info.pid)
        managed.info.status = 'stopped'
        managed.info.endedAt = Date.now()
      }
      managed.child = null
    }
  }
}
