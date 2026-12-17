import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildRepoMap, compressConversationForBudget } from '../../src/main/agent/repo-map'

let workDir = ''

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'dre-repomap-'))
  mkdirSync(join(workDir, 'src'), { recursive: true })
  mkdirSync(join(workDir, 'node_modules', 'ignore-me'), { recursive: true })

  writeFileSync(
    join(workDir, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { dev: 'vite', test: 'vitest' } }),
    'utf8'
  )
  writeFileSync(
    join(workDir, 'src', 'auth.ts'),
    'export interface AuthSession { userId: string }\nexport async function loginUser(email: string) { return email }\nexport class TokenManager {}\n',
    'utf8'
  )
  writeFileSync(
    join(workDir, 'src', 'worker.py'),
    'class QueueRunner:\n    pass\n\ndef process_batch(items):\n    return len(items)\n',
    'utf8'
  )
  writeFileSync(
    join(workDir, 'index.html'),
    '<html><head><title>SpeedTest</title><script src="app.js"></script></head><body><main id="app-root"></main></body></html>',
    'utf8'
  )
  writeFileSync(
    join(workDir, 'node_modules', 'ignore-me', 'junk.ts'),
    'export function shouldNeverAppear() {}\n',
    'utf8'
  )
})

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true })
})

describe('buildRepoMap', () => {
  it('extracts TypeScript, Python, HTML, and package.json symbols while ignoring node_modules', async () => {
    const res = await buildRepoMap({
      cwd: workDir,
      maxChars: 4000
    })

    expect(res.totalIndexed).toBe(4)
    expect(res.fileCount).toBe(4)
    expect(res.markdown).toContain('package.json: scripts: dev, test')
    expect(res.markdown).toContain('src/auth.ts: AuthSession, loginUser, TokenManager')
    expect(res.markdown).toContain('src/worker.py: QueueRunner, process_batch')
    expect(res.markdown).toContain('index.html: title:"SpeedTest", app.js, #app-root')
    expect(res.markdown).not.toContain('shouldNeverAppear')
  })

  it('prioritizes queryHint-matching files when maxChars budget is tight', async () => {
    const res = await buildRepoMap({
      cwd: workDir,
      maxChars: 165,
      queryHint: 'Please fix loginUser in auth'
    })

    expect(res.markdown.length).toBeLessThanOrEqual(165)
    expect(res.markdown).toContain('src/auth.ts')
  })
})

describe('compressConversationForBudget', () => {
  it('collapses large code blocks in older turns while keeping the last 4 turns verbatim', () => {
    const bigCode = Array.from({ length: 30 }, (_, i) => `const line${i} = ${i};`).join('\n')
    const turns = [
      { role: 'user' as const, text: 'First prompt' },
      { role: 'assistant' as const, text: `Here is the file:\n\`\`\`ts\n${bigCode}\n\`\`\`` },
      { role: 'user' as const, text: 'Recent 1' },
      { role: 'assistant' as const, text: `Recent code:\n\`\`\`ts\n${bigCode}\n\`\`\`` },
      { role: 'user' as const, text: 'Recent 2' },
      { role: 'assistant' as const, text: 'Recent answer 2' }
    ]

    const compressed = compressConversationForBudget(turns, 500)
    // Original input must remain untouched
    expect(turns[1].text).toContain('const line29 = 29;')
    // Older turn compressed
    expect(compressed[1].text).toContain('[compressed:')
    expect(compressed[1].text).not.toContain('const line29 = 29;')
    // Last 4 turns preserved verbatim
    expect(compressed[3].text).toContain('const line29 = 29;')
  })
})
