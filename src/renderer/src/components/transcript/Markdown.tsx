// Markdown for agent replies and plans: GitHub-flavoured, highlighted code blocks,
// no raw HTML, links open in the system browser, remote images are not loaded.

import { Check, Copy } from 'lucide-react'
import { Children, isValidElement, memo, useState, type ReactNode } from 'react'
import ReactMarkdown, { type Components, type Options } from 'react-markdown'
import rehypeHighlight from 'rehype-highlight'
import remarkGfm from 'remark-gfm'
import { invoke } from '../../lib/api'
import { useApp } from '../../store/app'

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children)
  return ''
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const [copied, setCopied] = useState(false)
  const first = Children.toArray(children)[0]
  let language = ''
  if (isValidElement(first)) {
    const className = (first.props as { className?: string }).className ?? ''
    language = /language-([\w#+.-]+)/.exec(className)?.[1] ?? ''
  }
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(textOf(children).replace(/\n$/, ''))
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // clipboard unavailable; nothing to do
    }
  }
  return (
    <div className="md-code">
      <div className="md-code__bar">
        <span>{language || 'text'}</span>
        <button type="button" className="md-code__copy" onClick={() => void copy()}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  )
}

const FILE_CHIP_RE =
  /^(?:[\w.@/-]+\/)?[\w.-]+\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|html|htm|css|scss|json|md|py|rs|go|sh|ps1|yml|yaml|sql)$/i
const ACCENT_INLINE_RE =
  /^(?:\/[\w-]+|--?[\w-]+|#\d+\b|(?:<=?|>=?)?\d+(?:\.\d+)?(?:[KMG%]|\/\d+)?)$/i

const FILE_CHIP_META: Record<string, { badge: string; color: string }> = {
  ts: { badge: 'TS', color: '#4da3ff' },
  mts: { badge: 'TS', color: '#4da3ff' },
  cts: { badge: 'TS', color: '#4da3ff' },
  tsx: { badge: '⚛', color: '#5ce1e6' },
  jsx: { badge: '⚛', color: '#5ce1e6' },
  js: { badge: 'JS', color: '#f5c542' },
  mjs: { badge: 'JS', color: '#f5c542' },
  cjs: { badge: 'JS', color: '#f5c542' },
  html: { badge: 'HTML', color: '#ff8a4c' },
  htm: { badge: 'HTML', color: '#ff8a4c' },
  css: { badge: 'CSS', color: '#56c4ff' },
  scss: { badge: 'CSS', color: '#56c4ff' },
  json: { badge: '{}', color: '#f5b94a' },
  md: { badge: 'MD', color: '#b49bff' },
  py: { badge: 'PY', color: '#5ba8ff' },
  rs: { badge: 'RS', color: '#ff9057' },
  go: { badge: 'GO', color: '#45d9e8' },
  sh: { badge: 'SH', color: '#35e0a1' },
  ps1: { badge: 'SH', color: '#35e0a1' }
}

function parseFileChip(text: string): { path: string; badge: string; color: string } | null {
  if (!text || text.length > 120 || /\s/.test(text) || /^https?:\/\//i.test(text)) return null
  const match = FILE_CHIP_RE.exec(text)
  if (!match) return null
  const ext = match[1].toLowerCase()
  const meta = FILE_CHIP_META[ext] ?? { badge: ext.toUpperCase(), color: '#8ab4f8' }
  return { path: text, ...meta }
}

const components: Components = {
  a: ({ href, children }) => (
    <a
      href={href}
      title={href}
      onClick={(event) => {
        event.preventDefault()
        if (href && /^https?:\/\//i.test(href)) void invoke('app.openExternal', href).catch(() => {})
      }}
    >
      {children}
    </a>
  ),
  code: ({ className, children }) => {
    const raw = textOf(children)
    if ((className && /(?:language-|hljs)/.test(className)) || raw.includes('\n')) {
      return <code className={className}>{children}</code>
    }
    const trimmed = raw.trim()
    const chip = parseFileChip(trimmed)
    if (chip) {
      return (
        <button
          type="button"
          className="md-file-chip"
          title={`Open ${chip.path} in Files`}
          onClick={() => useApp.getState().showFile(chip.path)}
        >
          <span className="md-file-chip__badge" style={{ color: chip.color }}>
            {chip.badge}
          </span>
          <span>{trimmed}</span>
        </button>
      )
    }
    return (
      <code className={ACCENT_INLINE_RE.test(trimmed) ? 'md-inline-code md-inline-code--accent' : 'md-inline-code'}>
        {children}
      </code>
    )
  },
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  table: ({ children }) => (
    <div className="md-table">
      <table>{children}</table>
    </div>
  ),
  img: ({ alt }) => <span className="md-img">[image{alt ? `: ${alt}` : ''}]</span>
}

const remarkPlugins: Options['remarkPlugins'] = [remarkGfm]
const rehypePlugins: Options['rehypePlugins'] = [[rehypeHighlight, { detect: false }]]

export const Markdown = memo(function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return (
    <div className={streaming ? 'md md--streaming selectable' : 'md selectable'}>
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  )
})
