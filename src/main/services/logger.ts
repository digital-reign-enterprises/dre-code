// Local rotating file logger with automatic secret/PII redaction and
// redacted GitHub bug-report URL + diagnostic bundle generation.

import { existsSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DiagnosticLogLevel } from '@shared/types'

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024
const DEFAULT_MAX_FILES = 3
const MAX_ENTRY_CHARS = 4000
const REPO_ISSUES_NEW_URL = 'https://github.com/digital-reign-enterprises/dre-code/issues/new'

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Strips API keys, bearer tokens, query secrets, auth headers, and user home-directory
 * paths before any log line or diagnostic report is written to disk or exported.
 */
export function redactSensitiveText(input: string, homeDir = homedir()): string {
  if (!input) return ''
  let out = input

  const trimmedHome = homeDir.trim().replace(/[/\\]+$/, '')
  if (trimmedHome) {
    const forward = trimmedHome.replace(/\\/g, '/')
    const back = trimmedHome.replace(/\//g, '\\')
    for (const variant of [...new Set([back, forward])].sort((a, b) => b.length - a.length)) {
      out = out.replace(new RegExp(escapeRegExp(variant), 'gi'), '<HOME>')
    }
  }

  out = out
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`<>]+/gi, '<HOME>')
    .replace(/\/Users\/[^/\s"'`<>]+/g, '<HOME>')
    .replace(/\/home\/[^/\s"'`<>]+/g, '<HOME>')
    .replace(/\b(?:sk-ant-|sk-proj-|sk-or-v1-)[A-Za-z0-9._-]{8,}/g, '[REDACTED_KEY]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{16,}/g, '[REDACTED_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}/g, '[REDACTED_TOKEN]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_KEY]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED_TOKEN]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED_TOKEN]')
    .replace(/([?&](?:token|key|api_key|apikey|access_token)=)[^&\s"'`]+/gi, '$1[REDACTED]')
    .replace(/((?:authorization|x-api-key|xi-api-key|x-goog-api-key)\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]')

  return out
}

function formatDetail(detail: unknown): string {
  if (detail === undefined || detail === null) return ''
  if (detail instanceof Error) {
    return detail.stack || detail.message || String(detail)
  }
  if (typeof detail === 'string') return detail
  try {
    return JSON.stringify(detail)
  } catch {
    return String(detail)
  }
}

export function buildGithubBugReportUrl(params: {
  appVersion: string
  platform: string
  arch: string
  electronVersion: string
  nodeVersion: string
  recentErrors: string[]
}): string {
  const errLines = params.recentErrors.slice(-8).map((line) => redactSensitiveText(line).slice(0, 220))
  const bodyParts = [
    '## Describe the Bug',
    '<!-- Briefly explain what happened and how to reproduce it -->',
    '',
    '## Environment',
    `- DRE Code: v${params.appVersion}`,
    `- OS: ${params.platform} (${params.arch})`,
    `- Electron: ${params.electronVersion} / Node: ${params.nodeVersion}`,
    '',
    '## Recent Redacted Errors',
    '```text',
    ...(errLines.length > 0 ? errLines : ['(No errors recorded in local log)']),
    '```'
  ]

  let body = bodyParts.join('\n')
  const buildUrl = (b: string): string => {
    const url = new URL(REPO_ISSUES_NEW_URL)
    url.searchParams.set('template', 'bug_report.md')
    url.searchParams.set('title', `[Bug]: (v${params.appVersion}) `)
    url.searchParams.set('body', b)
    return url.toString()
  }

  let candidate = buildUrl(body)
  while (candidate.length > 3450 && errLines.length > 1) {
    errLines.shift()
    body = [
      ...bodyParts.slice(0, 9),
      ...errLines,
      '```'
    ].join('\n')
    candidate = buildUrl(body)
  }
  if (candidate.length > 3450) {
    candidate = buildUrl(body.slice(0, 1400))
  }
  return candidate
}

export function formatDiagnosticReport(params: {
  appVersion: string
  engineVersion: string
  electronVersion: string
  chromeVersion: string
  nodeVersion: string
  platform: string
  release: string
  arch: string
  providers: { kind: string; enabled: boolean; source: string }[]
  mcpServerRunning: boolean
  mcpClientCount: number
  browserBridgeConnected: boolean
  recentLines: string[]
}): string {
  const lines = [
    '# DRE Code Diagnostic Report (Redacted)',
    `Generated: ${new Date().toISOString()}`,
    `App Version: v${params.appVersion} (engine ${params.engineVersion})`,
    `OS: ${params.platform} ${params.release} (${params.arch})`,
    `Runtime: Electron ${params.electronVersion} | Chromium ${params.chromeVersion} | Node ${params.nodeVersion}`,
    '',
    '## Providers (keys & custom URLs omitted)',
    ...params.providers.map((p) => `- ${p.kind}: ${p.enabled ? 'enabled' : 'disabled'} (${p.source})`),
    '',
    '## Integrations',
    `- MCP Workspace Server: ${params.mcpServerRunning ? 'running' : 'stopped'}`,
    `- Outgoing MCP Clients: ${params.mcpClientCount}`,
    `- Chrome Browser Bridge: ${params.browserBridgeConnected ? 'connected' : 'disconnected'}`,
    '',
    `## Recent Log Entries (${params.recentLines.length})`,
    ...(params.recentLines.length > 0 ? params.recentLines.map((l) => redactSensitiveText(l)) : ['(log is empty)'])
  ]
  return lines.join('\n')
}

export interface DiagnosticLoggerOptions {
  logDir: string
  maxBytes?: number
  maxFiles?: number
  homeDir?: string
}

export class DiagnosticLogger {
  private readonly logDir: string
  private readonly logFile: string
  private readonly maxBytes: number
  private readonly maxFiles: number
  private readonly homeDir: string
  private queue: Promise<void> = Promise.resolve()
  private recentBuffer: string[] = []

  constructor(options: DiagnosticLoggerOptions) {
    this.logDir = options.logDir
    this.logFile = join(this.logDir, 'dre-code.log')
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES)
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES)
    this.homeDir = options.homeDir ?? homedir()
  }

  getPaths(): { logDir: string; logFile: string } {
    return { logDir: this.logDir, logFile: this.logFile }
  }

  info(source: string, message: string, detail?: unknown): void {
    this.log('info', source, message, detail)
  }

  warn(source: string, message: string, detail?: unknown): void {
    this.log('warn', source, message, detail)
  }

  error(source: string, message: string, detail?: unknown): void {
    this.log('error', source, message, detail)
  }

  log(level: DiagnosticLogLevel, source: string, message: string, detail?: unknown): void {
    const detailStr = formatDetail(detail)
    const rawLine = [
      `[${new Date().toISOString()}]`,
      `[${level.toUpperCase()}]`,
      `[${source}]`,
      message.replace(/[\r\n]+/g, ' ').trim(),
      ...(detailStr ? ['|', detailStr.replace(/[\r\n]+/g, ' \\n ').trim()] : [])
    ].join(' ')

    const redacted = redactSensitiveText(rawLine, this.homeDir).slice(0, MAX_ENTRY_CHARS)
    this.recentBuffer.push(redacted)
    if (this.recentBuffer.length > 200) {
      this.recentBuffer.splice(0, this.recentBuffer.length - 200)
    }

    this.queue = this.queue
      .then(() => this.appendLine(redacted))
      .catch(() => {
        // Never allow logging failures to crash the host application.
      })
  }

  async flush(): Promise<void> {
    await this.queue
  }

  recentEntries(limit = 80): string[] {
    return this.recentBuffer.slice(-Math.max(1, limit))
  }

  recentErrorLines(limit = 20): string[] {
    return this.recentBuffer
      .filter((line) => line.includes('[ERROR]') || line.includes('[WARN]'))
      .slice(-Math.max(1, limit))
  }

  async readRecentLines(limit = 80): Promise<string[]> {
    await this.flush()
    if (!existsSync(this.logFile)) return this.recentEntries(limit)
    try {
      const text = await readFile(this.logFile, 'utf8')
      const lines = text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
      return lines.slice(-Math.max(1, limit))
    } catch {
      return this.recentEntries(limit)
    }
  }

  private async appendLine(line: string): Promise<void> {
    await mkdir(this.logDir, { recursive: true })
    await this.rotateIfNeeded(Buffer.byteLength(`${line}\n`, 'utf8'))
    await appendFile(this.logFile, `${line}\n`, 'utf8')
  }

  private async rotateIfNeeded(incomingBytes: number): Promise<void> {
    let size = 0
    try {
      const info = await stat(this.logFile)
      size = info.size
    } catch {
      return
    }
    if (size + incomingBytes <= this.maxBytes) return

    const oldest = join(this.logDir, `dre-code.${this.maxFiles}.log`)
    await rm(oldest, { force: true }).catch(() => {})

    for (let i = this.maxFiles - 1; i >= 1; i--) {
      const src = join(this.logDir, `dre-code.${i}.log`)
      const dst = join(this.logDir, `dre-code.${i + 1}.log`)
      if (existsSync(src)) {
        await rename(src, dst).catch(() => {})
      }
    }
    await rename(this.logFile, join(this.logDir, 'dre-code.1.log')).catch(() => {})
  }
}
