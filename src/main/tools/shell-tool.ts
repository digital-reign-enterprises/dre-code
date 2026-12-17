import { spawn } from 'node:child_process'
import { z } from 'zod'
import {
  buildShellEnv,
  extractLocalUrls,
  killProcessTree,
  resolveShellInvocation,
  type BackgroundProcessService
} from '../services/processes'
import type { WorkspaceToolDefinition } from './types'

const MAX_OUTPUT_CHARS = 200_000
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const STREAM_FLUSH_MS = 120

export function createShellTool(processes?: BackgroundProcessService): WorkspaceToolDefinition {
  return {
    name: 'Shell',
    description:
      process.platform === 'win32'
        ? 'Execute a PowerShell command in the session workspace folder and return stdout/stderr. Set background=true for long-running dev servers.'
        : 'Execute a shell command in the session workspace folder and return stdout/stderr. Set background=true for long-running dev servers.',
    schema: z.object({
      command: z.string().describe('The exact shell command to run.'),
      description: z.string().optional().describe('Brief 5-10 word summary of what the command does.'),
      timeout_ms: z
        .number()
        .int()
        .min(1000)
        .max(MAX_TIMEOUT_MS)
        .optional()
        .describe('Optional timeout in milliseconds (default 120000, max 600000).'),
      background: z
        .boolean()
        .optional()
        .describe('Set true to launch a long-running dev server or watcher in the background; returns process ID and any detected localhost URLs immediately.')
    }),
    async execute(input, ctx) {
      const command = typeof input.command === 'string' ? input.command.trim() : ''
      if (!command) return { text: 'command must not be empty.', isError: true }

      await ctx.recordShellActivity?.()

      if (input.background === true && processes) {
        const proc = await processes.start({
          sessionId: ctx.sessionId,
          cwd: ctx.cwd,
          command,
          label: typeof input.description === 'string' && input.description.trim() ? input.description.trim() : undefined,
          extraEnv: ctx.extraEnv
        })
        const lines: string[] = [
          `Background process ${proc.id} (${proc.status}${proc.pid ? `, PID ${proc.pid}` : ''}).`
        ]
        if (proc.urls.length > 0) {
          lines.push(`Detected URLs: ${proc.urls.join(', ')}`)
        }
        if (proc.outputTail.trim()) {
          lines.push('', proc.outputTail.trim().slice(-2000))
        }
        return {
          text: lines.join('\n'),
          isError: proc.status === 'exited' && proc.exitCode !== 0 && proc.exitCode !== null,
          structured: { processId: proc.id, status: proc.status, urls: proc.urls }
        }
      }

      const timeoutMs =
        typeof input.timeout_ms === 'number'
          ? Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.floor(input.timeout_ms)))
          : DEFAULT_TIMEOUT_MS

      const env = buildShellEnv(ctx.extraEnv)
      const { file, args, detached } = resolveShellInvocation(command)
      const startedAt = Date.now()
      let pendingDelta = ''
      let streamFlushTimer: NodeJS.Timeout | null = null

      const flushDelta = (): void => {
        if (streamFlushTimer) {
          clearTimeout(streamFlushTimer)
          streamFlushTimer = null
        }
        if (!pendingDelta) return
        const chunk = pendingDelta
        pendingDelta = ''
        ctx.onProgress?.(Math.floor((Date.now() - startedAt) / 1000), chunk)
      }

      const progressTimer = setInterval(() => {
        const chunk = pendingDelta || undefined
        pendingDelta = ''
        if (streamFlushTimer) {
          clearTimeout(streamFlushTimer)
          streamFlushTimer = null
        }
        ctx.onProgress?.(Math.floor((Date.now() - startedAt) / 1000), chunk)
      }, 1000)
      progressTimer.unref?.()

      return new Promise((done) => {
        let settled = false
        let output = ''
        let truncated = false
        let timedOut = false
        let aborted = false

        const child = spawn(file, args, {
          cwd: ctx.cwd,
          env,
          windowsHide: true,
          detached,
          stdio: ['ignore', 'pipe', 'pipe']
        })

        const append = (chunk: Buffer | string): void => {
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
          if (!text) return
          if (!truncated) {
            if (output.length + text.length > MAX_OUTPUT_CHARS) {
              const slice = text.slice(0, MAX_OUTPUT_CHARS - output.length)
              output += slice
              pendingDelta += slice
              truncated = true
            } else {
              output += text
              pendingDelta += text
            }
          }
          if (pendingDelta && !streamFlushTimer) {
            streamFlushTimer = setTimeout(flushDelta, STREAM_FLUSH_MS)
            streamFlushTimer.unref?.()
          }
        }

        child.stdout?.on('data', append)
        child.stderr?.on('data', append)

        const timer = setTimeout(() => {
          timedOut = true
          killProcessTree(child.pid)
        }, timeoutMs)

        const onAbort = (): void => {
          aborted = true
          killProcessTree(child.pid)
        }
        if (ctx.signal.aborted) onAbort()
        else ctx.signal.addEventListener('abort', onAbort, { once: true })

        const finish = (code: number | null, errMessage?: string): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          clearInterval(progressTimer)
          flushDelta()
          ctx.signal.removeEventListener('abort', onAbort)

          const urls = extractLocalUrls(output)
          const structured = urls.length > 0 ? { urls } : undefined

          if (aborted) {
            return done({
              text: '[Request interrupted by user for tool use]' + (output.trim() ? `\n${output.trimEnd()}` : ''),
              isError: true,
              ...(structured ? { structured } : {})
            })
          }
          if (timedOut) {
            return done({
              text: `Command timed out after ${Math.round(timeoutMs / 1000)}s.` + (output.trim() ? `\n${output.trimEnd()}` : ''),
              isError: true,
              ...(structured ? { structured } : {})
            })
          }
          if (errMessage) {
            return done({ text: `Failed to start shell: ${errMessage}`, isError: true })
          }

          const suffix = truncated ? '\n... (output truncated)' : ''
          const body = (output.trimEnd() || '(no output)') + suffix
          if (code !== 0 && code !== null) {
            return done({
              text: `${body}\n\nExit code: ${code}`,
              isError: true,
              ...(structured ? { structured } : {})
            })
          }
          return done({
            text: body,
            isError: false,
            ...(structured ? { structured } : {})
          })
        }

        child.on('error', (err) => finish(-1, err.message))
        child.on('close', (code) => finish(code))
      })
    }
  }
}
