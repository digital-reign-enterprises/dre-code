import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildGithubBugReportUrl,
  DiagnosticLogger,
  formatDiagnosticReport,
  redactSensitiveText
} from '../../src/main/services/logger'

const tempDirs: string[] = []

function makeTempLogDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dre-logger-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('DiagnosticLogger & redaction', () => {
  it('redacts API keys, bearer tokens, query secrets, and user home paths', () => {
    const raw = [
      'Failed calling C:\\Users\\Alice\\Projects\\app with key sk-ant-api03-secretvalue123456',
      'OpenAI sk-proj-abcdef1234567890 Gemini AIzaSyDummyKeyValue123456789012345',
      'GitHub ghp_1234567890abcdefghij123456 and Bearer my-super-secret-bearer-token',
      'URL http://127.0.0.1:4321/mcp?token=topsecret123&ok=1',
      'POSIX /Users/alice/dev/app and /home/bob/work'
    ].join('\n')

    const clean = redactSensitiveText(raw, 'C:\\Users\\Alice')
    expect(clean).not.toContain('Alice')
    expect(clean).not.toContain('alice')
    expect(clean).not.toContain('bob')
    expect(clean).not.toContain('secretvalue123456')
    expect(clean).not.toContain('abcdef1234567890')
    expect(clean).not.toContain('AIzaSyDummyKeyValue')
    expect(clean).not.toContain('ghp_1234567890')
    expect(clean).not.toContain('my-super-secret-bearer-token')
    expect(clean).not.toContain('topsecret123')
    expect(clean).toContain('<HOME>')
    expect(clean).toContain('[REDACTED_KEY]')
    expect(clean).toContain('[REDACTED_TOKEN]')
    expect(clean).toContain('token=[REDACTED]')
  })

  it('writes redacted entries, rotates log files, and caps backup count', async () => {
    const dir = makeTempLogDir()
    const logger = new DiagnosticLogger({
      logDir: dir,
      maxBytes: 1024,
      maxFiles: 2,
      homeDir: 'C:\\Users\\TestUser'
    })

    for (let i = 0; i < 30; i++) {
      logger.error('test-suite', `Failure #${i} in C:\\Users\\TestUser\\repo`, 'Bearer secret-token-xyz-9999')
    }
    await logger.flush()

    const { logFile } = logger.getPaths()
    expect(existsSync(logFile)).toBe(true)
    const files = readdirSync(dir)
    expect(files.length).toBeLessThanOrEqual(3) // dre-code.log + up to 2 rotated backups
    expect(files).toContain('dre-code.1.log')

    const lines = await logger.readRecentLines(50)
    expect(lines.length).toBeGreaterThan(0)
    const joined = lines.join('\n')
    expect(joined).not.toContain('TestUser')
    expect(joined).not.toContain('secret-token-xyz-9999')
    expect(logger.recentErrorLines(5).length).toBe(5)
  })

  it('builds a bounded GitHub issue URL and formatted diagnostic report', () => {
    const url = buildGithubBugReportUrl({
      appVersion: '0.2.1',
      platform: 'win32',
      arch: 'x64',
      electronVersion: '45.3.0',
      nodeVersion: '22.0.0',
      recentErrors: ['[ERROR] [ipc:git.push] failed with sk-ant-secret1234567890']
    })

    expect(url.startsWith('https://github.com/digital-reign-enterprises/dre-code/issues/new?')).toBe(true)
    expect(url.length).toBeLessThanOrEqual(3450)
    expect(url).not.toContain('sk-ant-secret1234567890')
    expect(url).toContain('0.2.1')

    const report = formatDiagnosticReport({
      appVersion: '0.2.1',
      engineVersion: 'DRE Native Engine 0.2.1',
      electronVersion: '45.3.0',
      chromeVersion: '136.0.0.0',
      nodeVersion: '22.0.0',
      platform: 'win32',
      release: '10.0.26200',
      arch: 'x64',
      providers: [{ kind: 'ollama', enabled: true, source: 'local_no_key' }],
      mcpServerRunning: true,
      mcpClientCount: 1,
      browserBridgeConnected: false,
      recentLines: ['[INFO] [app] started']
    })

    expect(report).toContain('# DRE Code Diagnostic Report (Redacted)')
    expect(report).toContain('v0.2.1')
    expect(report).toContain('ollama: enabled (local_no_key)')
  })
})
