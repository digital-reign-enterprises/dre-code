import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileService } from '../../src/main/services/files'
import { PreviewServer } from '../../src/main/services/preview-server'

let rootDir = ''
let outsideDir = ''
let server: PreviewServer | null = null

beforeEach(() => {
  rootDir = mkdtempSync(join(tmpdir(), 'dre-prev-work-'))
  outsideDir = mkdtempSync(join(tmpdir(), 'dre-prev-out-'))
  mkdirSync(join(rootDir, 'sub'), { recursive: true })
  mkdirSync(join(rootDir, 'node_modules', 'pkg'), { recursive: true })

  writeFileSync(join(rootDir, 'index.html'), '<html><head><title>App</title></head><body><h1>Hi</h1></body></html>', 'utf8')
  writeFileSync(join(rootDir, 'style.css'), 'body { color: #fff; }', 'utf8')
  writeFileSync(join(rootDir, 'sub', 'app.html'), '<html><body>Sub</body></html>', 'utf8')
  writeFileSync(join(rootDir, 'node_modules', 'pkg', 'ignored.html'), '<html><body>Ignored</body></html>', 'utf8')
  writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8')

  const files = new FileService()
  server = new PreviewServer(
    files,
    (sessionId, relPath) => {
      if (sessionId !== 's1') throw new Error('Unknown session')
      return { root: rootDir, relPath }
    },
    (sessionId) => {
      if (sessionId !== 's1') throw new Error('Unknown session')
      return { cwd: rootDir, additionalDirs: [] }
    }
  )
})

afterEach(async () => {
  await server?.stop()
  server = null
  rmSync(rootDir, { recursive: true, force: true })
  rmSync(outsideDir, { recursive: true, force: true })
})

describe('PreviewServer', () => {
  it('discovers workspace HTML files, injects console bridge, serves assets, and blocks path traversal', async () => {
    const info = await server!.infoForSession('s1')
    expect(info.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/s1\/$/)
    expect(info.htmlFiles).toEqual(['index.html', 'sub/app.html'])

    const htmlRes = await fetch(`${info.baseUrl}index.html`)
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('content-type')).toContain('text/html')
    expect(htmlRes.headers.get('cache-control')).toBe('no-store')
    const htmlBody = await htmlRes.text()
    expect(htmlBody).toContain('dre-preview-console')
    expect(htmlBody).toContain('<h1>Hi</h1>')

    const cssRes = await fetch(`${info.baseUrl}style.css`)
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers.get('content-type')).toContain('text/css')
    expect(await cssRes.text()).toBe('body { color: #fff; }')

    const traversalRes = await fetch(`${info.baseUrl}..%2F..%2Fsecret.txt`)
    expect([403, 404]).toContain(traversalRes.status)

    const unknownUrl = info.baseUrl.replace('/s/s1/', '/s/unknown-session/') + 'index.html'
    const unknownRes = await fetch(unknownUrl)
    expect(unknownRes.status).toBe(404)
  })
})
