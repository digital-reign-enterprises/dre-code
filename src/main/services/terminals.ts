// Interactive shells for the Terminal pane, running on node-pty (ConPTY on Windows).

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import * as nodePty from 'node-pty'
import type { TerminalDataEvent, TerminalExitEvent, TerminalInfo } from '@shared/types'
import { findExecutable } from '../util/which'

// node-pty is CommonJS; depending on how it is bundled the API sits on the namespace or on `default`.
const pty: typeof nodePty = (nodePty as unknown as { default?: typeof nodePty }).default ?? nodePty

const MAX_PER_SESSION = 8
const FLUSH_MS = 8
const STRIPPED_ENV = ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'ELECTRON_RENDERER_URL']

interface Live {
  info: TerminalInfo
  process: nodePty.IPty
  buffer: string
  timer: NodeJS.Timeout | null
  exited: boolean
}

function defaultShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    // Always an absolute path, so nothing in the session folder can stand in for the shell.
    const builtIn = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const file = findExecutable('pwsh') ?? findExecutable('powershell') ?? builtIn
    return { file, args: ['-NoLogo'] }
  }
  const shell = process.env.SHELL
  return { file: shell && isAbsolute(shell) ? shell : '/bin/bash', args: [] }
}

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string' && !STRIPPED_ENV.includes(key)) env[key] = value
  }
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  return env
}

export class TerminalService {
  private readonly terminals = new Map<string, Live>()

  constructor(
    private readonly emit: {
      data(event: TerminalDataEvent): void
      exit(event: TerminalExitEvent): void
    }
  ) {}

  create(sessionId: string, cwd: string, cols: number, rows: number): TerminalInfo {
    let count = 0
    for (const live of this.terminals.values()) if (live.info.sessionId === sessionId) count += 1
    if (count >= MAX_PER_SESSION) {
      throw new Error(`Only ${MAX_PER_SESSION} terminals can be open per session. Close one first.`)
    }
    if (!existsSync(cwd)) throw new Error('The session folder no longer exists.')

    const shell = defaultShell()
    let child: nodePty.IPty
    try {
      child = pty.spawn(shell.file, shell.args, {
        name: 'xterm-256color',
        cols: Math.max(2, Math.floor(cols)),
        rows: Math.max(2, Math.floor(rows)),
        cwd,
        env: cleanEnv()
      })
    } catch (error) {
      throw new Error(`Could not start a shell: ${error instanceof Error ? error.message : String(error)}`)
    }

    const terminalId = randomUUID()
    const info: TerminalInfo = { terminalId, sessionId, shell: shell.file, cwd }
    const live: Live = { info, process: child, buffer: '', timer: null, exited: false }
    this.terminals.set(terminalId, live)

    child.onData((data) => {
      live.buffer += data
      if (!live.timer) live.timer = setTimeout(() => this.flush(live), FLUSH_MS)
    })
    child.onExit(({ exitCode }) => {
      if (live.exited) return
      live.exited = true
      this.flush(live)
      this.terminals.delete(terminalId)
      this.emit.exit({ terminalId, exitCode: typeof exitCode === 'number' ? exitCode : null })
    })
    return info
  }

  private flush(live: Live): void {
    if (live.timer) clearTimeout(live.timer)
    live.timer = null
    if (live.buffer.length === 0) return
    const data = live.buffer
    live.buffer = ''
    this.emit.data({ terminalId: live.info.terminalId, data })
  }

  write(terminalId: string, data: string): void {
    const live = this.terminals.get(terminalId)
    if (!live || live.exited) return
    try {
      live.process.write(data)
    } catch {
      // the shell is already gone
    }
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const live = this.terminals.get(terminalId)
    if (!live || live.exited) return
    try {
      live.process.resize(Math.max(2, Math.floor(cols)), Math.max(2, Math.floor(rows)))
    } catch {
      // resizing a shell that just exited throws; nothing to do
    }
  }

  kill(terminalId: string): void {
    const live = this.terminals.get(terminalId)
    if (!live) return
    try {
      live.process.kill()
    } catch {
      // already exited
    }
  }

  killForSession(sessionId: string): void {
    for (const live of [...this.terminals.values()]) if (live.info.sessionId === sessionId) this.kill(live.info.terminalId)
  }

  dispose(): void {
    for (const live of [...this.terminals.values()]) {
      if (live.timer) clearTimeout(live.timer)
      try {
        live.process.kill()
      } catch {
        // ignore
      }
    }
    this.terminals.clear()
  }
}
