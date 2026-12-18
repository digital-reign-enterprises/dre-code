import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const EXT_DIR = join(process.cwd(), 'chrome-extension')

describe('chrome-extension Manifest V3 compliance', () => {
  it('has a valid Manifest V3 manifest with real PNG icons of exact dimensions', async () => {
    const raw = await readFile(join(EXT_DIR, 'manifest.json'), 'utf8')
    const manifest = JSON.parse(raw) as Record<string, unknown>

    expect(manifest.manifest_version).toBe(3)
    expect(typeof manifest.name).toBe('string')
    expect(typeof manifest.version).toBe('string')

    const bg = manifest.background as { service_worker?: string }
    expect(bg.service_worker).toBe('background/service-worker.js')
    expect(existsSync(join(EXT_DIR, bg.service_worker!))).toBe(true)

    const sidePanel = manifest.side_panel as { default_path?: string }
    expect(sidePanel.default_path).toBe('sidepanel/sidepanel.html')
    expect(existsSync(join(EXT_DIR, sidePanel.default_path!))).toBe(true)

    // Must not define default_popup alongside sidePanel.setPanelBehavior
    const action = manifest.action as Record<string, unknown>
    expect(action).toBeTruthy()
    expect(action.default_popup).toBeUndefined()

    const icons = manifest.icons as Record<string, string>
    for (const [sizeStr, relPath] of Object.entries(icons)) {
      const expected = Number(sizeStr)
      const buf = await readFile(join(EXT_DIR, relPath))
      // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
      expect(buf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      // IHDR width (bytes 16..19) and height (bytes 20..23)
      const width = buf.readUInt32BE(16)
      const height = buf.readUInt32BE(20)
      expect(width).toBe(expected)
      expect(height).toBe(expected)
    }
  })

  it('follows MV3 CSP and API rules across HTML and JS files', async () => {
    const html = await readFile(join(EXT_DIR, 'sidepanel', 'sidepanel.html'), 'utf8')
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/i)
    expect(html).not.toMatch(/\son[a-z]+\s*=/i)

    const sw = await readFile(join(EXT_DIR, 'background', 'service-worker.js'), 'utf8')
    expect(sw).toContain('openPanelOnActionClick')
    expect(sw).not.toContain('openPanelOnActionIconClick')

    const jsFiles = [
      join(EXT_DIR, 'background', 'service-worker.js'),
      join(EXT_DIR, 'sidepanel', 'sidepanel.js'),
      join(EXT_DIR, 'scripts', 'content-bridge.js'),
      join(EXT_DIR, 'scripts', 'page-bridge.js')
    ]
    for (const file of jsFiles) {
      const src = await readFile(file, 'utf8')
      expect(src).not.toMatch(/\beval\s*\(/)
      expect(src).not.toMatch(/\bnew\s+Function\s*\(/)
      execFileSync(process.execPath, ['--check', file])
    }
  })
})
