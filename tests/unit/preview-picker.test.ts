import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileService } from '../../src/main/services/files'
import { PreviewServer } from '../../src/main/services/preview-server'
import {
  buildPreviewSnapName,
  formatPickedElementContext,
  parsePickedPreviewElement,
  pickedElementChipName
} from '../../src/renderer/src/lib/preview-picker'

describe('preview-picker helpers', () => {
  it('parses valid picked element payloads and rejects invalid payloads', () => {
    expect(parsePickedPreviewElement(null)).toBeNull()
    expect(parsePickedPreviewElement({ selector: '', tag: 'div' })).toBeNull()

    const parsed = parsePickedPreviewElement({
      selector: 'header > button.cta-primary',
      tag: 'BUTTON',
      id: 'hero-cta',
      classes: ['cta-primary', 'btn-lg', ''],
      text: '  Get   Started  ',
      html: '<button id="hero-cta" class="cta-primary btn-lg">Get Started</button>',
      rect: { x: 42.4, y: 118.9, width: 164.2, height: 40.7 },
      styles: { color: '#ffffff', fontSize: '16px', empty: '' },
      path: '/s/abc/index.html',
      title: 'Test App'
    })

    expect(parsed).toEqual({
      selector: 'header > button.cta-primary',
      tag: 'button',
      id: 'hero-cta',
      classes: ['cta-primary', 'btn-lg'],
      text: 'Get Started',
      html: '<button id="hero-cta" class="cta-primary btn-lg">Get Started</button>',
      rect: { x: 42, y: 119, width: 164, height: 41 },
      styles: { color: '#ffffff', fontSize: '16px' },
      path: '/s/abc/index.html',
      title: 'Test App'
    })
  })

  it('builds concise element chip labels', () => {
    expect(
      pickedElementChipName({
        selector: '#hero-title',
        tag: 'h1',
        id: 'hero-title',
        classes: ['display'],
        text: 'Hello',
        html: '',
        rect: { x: 0, y: 0, width: 100, height: 40 },
        styles: {}
      })
    ).toBe('Element: #hero-title')

    expect(
      pickedElementChipName({
        selector: 'main > button.cta.primary',
        tag: 'button',
        classes: ['cta', 'primary', 'extra'],
        text: 'Save',
        html: '',
        rect: { x: 0, y: 0, width: 80, height: 32 },
        styles: {}
      })
    ).toBe('Element: button.cta.primary')
  })

  it('formats picked element details into a structured context attachment', () => {
    const parsed = parsePickedPreviewElement({
      selector: '#pricing-card',
      tag: 'section',
      id: 'pricing-card',
      classes: ['card', 'highlight'],
      text: 'Pro Plan $29/mo',
      html: '<section id="pricing-card" class="card highlight">Pro Plan $29/mo</section>',
      rect: { x: 10, y: 20, width: 320, height: 240 },
      styles: { backgroundColor: 'rgb(16, 20, 26)', borderRadius: '12px' }
    })!

    const ctx = formatPickedElementContext(parsed, 'index.html')
    expect(ctx.name).toBe('Element: #pricing-card')
    expect(ctx.path).toBe('index.html')
    expect(ctx.content).toContain('# Picked Live Preview Element')
    expect(ctx.content).toContain('- **Selector**: `#pricing-card`')
    expect(ctx.content).toContain('320×240px at (10, 20)')
    expect(ctx.content).toContain('- **Visible text**: "Pro Plan $29/mo"')
    expect(ctx.content).toContain('backgroundColor: `rgb(16, 20, 26)`')
    expect(ctx.content).toContain('```html')
  })

  it('creates clean PNG snap filenames for files and localhost URLs', () => {
    expect(buildPreviewSnapName('index.html', 'desktop')).toBe('preview-index.html-desktop.png')
    expect(buildPreviewSnapName('http://localhost:5173/dashboard', 'mobile')).toBe(
      'preview-localhost-5173-dashboard-mobile.png'
    )
    expect(buildPreviewSnapName('', 'tablet')).toBe('preview-snap-tablet.png')
  })
})

describe('PreviewServer element picker bridge injection', () => {
  let tempDir: string | null = null
  let server: PreviewServer | null = null

  afterEach(async () => {
    await server?.stop()
    server = null
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true })
      tempDir = null
    }
  })

  it('injects the Click-to-Edit inspector bridge into served HTML pages', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'dre-preview-picker-'))
    await writeFile(join(tempDir, 'index.html'), '<!doctype html><html><head></head><body><h1>Hi</h1></body></html>')

    const files = new FileService()
    const root = tempDir
    server = new PreviewServer(
      files,
      (_sid, relPath) => ({ root, relPath }),
      () => ({ cwd: root, additionalDirs: [] })
    )

    const info = await server.infoForSession('test-session')
    const res = await fetch(`${info.baseUrl}index.html`)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('dre-preview-bridge-ready')
    expect(html).toContain('dre-preview-inspect')
    expect(html).toContain('dre-preview-element-picked')
    expect(html).toContain('dre-preview-console')
  })
})
