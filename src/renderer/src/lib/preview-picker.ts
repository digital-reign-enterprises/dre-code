import type { ContextFileAttachment } from '@shared/types'

export interface PickedPreviewElement {
  selector: string
  tag: string
  id?: string
  classes: string[]
  text: string
  html: string
  rect: { x: number; y: number; width: number; height: number }
  styles: Record<string, string>
  path?: string
  title?: string
}

export function parsePickedPreviewElement(raw: unknown): PickedPreviewElement | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const selector = typeof r.selector === 'string' ? r.selector.trim().slice(0, 300) : ''
  const tag = typeof r.tag === 'string' ? r.tag.trim().toLowerCase().slice(0, 40) : ''
  if (!selector || !tag) return null

  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 120) : undefined
  const classes = Array.isArray(r.classes)
    ? r.classes
        .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        .slice(0, 8)
        .map((c) => c.trim().slice(0, 80))
    : []
  const text = typeof r.text === 'string' ? r.text.replace(/\s+/g, ' ').trim().slice(0, 240) : ''
  const html = typeof r.html === 'string' ? r.html.trim().slice(0, 800) : ''

  const rawRect = r.rect && typeof r.rect === 'object' ? (r.rect as Record<string, unknown>) : {}
  const rect = {
    x: Number.isFinite(Number(rawRect.x)) ? Math.round(Number(rawRect.x)) : 0,
    y: Number.isFinite(Number(rawRect.y)) ? Math.round(Number(rawRect.y)) : 0,
    width: Number.isFinite(Number(rawRect.width)) ? Math.max(0, Math.round(Number(rawRect.width))) : 0,
    height: Number.isFinite(Number(rawRect.height)) ? Math.max(0, Math.round(Number(rawRect.height))) : 0
  }

  const styles: Record<string, string> = {}
  if (r.styles && typeof r.styles === 'object') {
    for (const [k, v] of Object.entries(r.styles as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        styles[k.slice(0, 40)] = v.trim().slice(0, 120)
      }
    }
  }

  const path = typeof r.path === 'string' && r.path.trim() ? r.path.trim().slice(0, 240) : undefined
  const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim().slice(0, 120) : undefined

  return { selector, tag, id, classes, text, html, rect, styles, path, title }
}

export function pickedElementChipName(el: PickedPreviewElement): string {
  let target = el.tag
  if (el.id) {
    target = `#${el.id}`
  } else if (el.classes.length > 0) {
    target = `${el.tag}.${el.classes.slice(0, 2).join('.')}`
  }
  const full = `Element: ${target}`
  return full.length > 42 ? `${full.slice(0, 39)}...` : full
}

export function formatPickedElementContext(
  el: PickedPreviewElement,
  previewTarget: string
): ContextFileAttachment & { size: number } {
  const name = pickedElementChipName(el)
  const targetLabel = previewTarget.trim() || el.path || 'Live Preview'
  const styleEntries = Object.entries(el.styles)
    .map(([k, v]) => `- ${k}: \`${v}\``)
    .join('\n')

  const lines = [
    `# Picked Live Preview Element`,
    `- **Preview target**: \`${targetLabel}\``,
    `- **Selector**: \`${el.selector}\``,
    `- **Element**: \`<${el.tag}>\`${el.id ? ` (id: \`${el.id}\`)` : ''}${el.classes.length ? ` (classes: \`${el.classes.join(' ')}\`)` : ''}`,
    `- **Rendered size**: ${el.rect.width}×${el.rect.height}px at (${el.rect.x}, ${el.rect.y})`
  ]

  if (el.text) lines.push(`- **Visible text**: "${el.text}"`)
  if (styleEntries) {
    lines.push('', '## Computed Styles', styleEntries)
  }
  if (el.html) {
    lines.push('', '## HTML Snippet', '```html', el.html, '```')
  }

  const content = lines.join('\n')
  return {
    name,
    path: targetLabel,
    content,
    size: content.length
  }
}

export function buildPreviewSnapName(target: string, viewport: string): string {
  const cleanTarget = target
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  const cleanViewport = viewport.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '') || 'desktop'
  return `preview-${cleanTarget || 'snap'}-${cleanViewport}.png`
}
