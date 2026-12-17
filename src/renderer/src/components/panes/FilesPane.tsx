import { ChevronRight, Copy, Eye, File, Folder, FolderOpen, FolderPlus, RefreshCw, SquareArrowOutUpRight, X } from 'lucide-react'
import { common, createLowlight } from 'lowlight'
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { DirEntry, FileContent } from '@shared/types'
import { errorText, invoke } from '../../lib/api'
import { bytes } from '../../lib/format'
import { folderName, useApp } from '../../store/app'
import { IconButton, Spinner } from '../../ui/Button'

const lowlight = createLowlight(common)
const HIGHLIGHT_LIMIT = 200 * 1024

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', md: 'markdown', py: 'python', css: 'css', scss: 'scss', less: 'less',
  html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', vue: 'xml',
  yml: 'yaml', yaml: 'yaml', sh: 'bash', bash: 'bash', zsh: 'bash',
  rs: 'rust', go: 'go', java: 'java', kt: 'kotlin', c: 'c', h: 'c',
  cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp', rb: 'ruby', php: 'php',
  swift: 'swift', sql: 'sql', lua: 'lua', toml: 'ini', ini: 'ini',
  diff: 'diff', patch: 'diff', r: 'r', pl: 'perl', graphql: 'graphql', gql: 'graphql'
}

interface HastNode {
  type: string
  value?: string
  properties?: { className?: unknown }
  children?: HastNode[]
}

function toReact(nodes: HastNode[], prefix = ''): ReactNode[] {
  return nodes.map((node, index) => {
    if (node.type === 'text') return node.value ?? ''
    if (node.type !== 'element') return null
    const raw = node.properties?.className
    const className = Array.isArray(raw) ? raw.join(' ') : typeof raw === 'string' ? raw : undefined
    return (
      <span key={`${prefix}${index}`} className={className}>
        {toReact(node.children ?? [], `${prefix}${index}-`)}
      </span>
    )
  })
}

function languageFor(path: string): string | null {
  const name = path.split('/').pop()?.toLowerCase() ?? ''
  if (name === 'makefile') return 'makefile'
  if (name === 'dockerfile') return null
  const dot = name.lastIndexOf('.')
  const language = dot >= 0 ? LANGUAGE_BY_EXTENSION[name.slice(dot + 1)] : undefined
  return language && lowlight.registered(language) ? language : null
}

const CodeView = memo(function CodeView({ text, path }: { text: string; path: string }) {
  const body = useMemo(() => {
    const language = text.length <= HIGHLIGHT_LIMIT ? languageFor(path) : null
    if (!language) return text
    try {
      return toReact(lowlight.highlight(language, text).children as unknown as HastNode[])
    } catch {
      return text
    }
  }, [text, path])
  const lineCount = Math.max(1, text.split('\n').length - (text.endsWith('\n') ? 1 : 0))
  const gutter = useMemo(() => Array.from({ length: lineCount }, (_, index) => index + 1).join('\n'), [lineCount])
  return (
    <div className="code-view">
      <pre className="code-view__gutter" aria-hidden="true">
        {gutter}
      </pre>
      <pre className="code-view__code selectable">
        <code>{body}</code>
      </pre>
    </div>
  )
})

interface DirState {
  status: 'loading' | 'ready' | 'error'
  entries: DirEntry[]
  error?: string
}

function ancestorsOf(path: string): string[] {
  const parts = path.split('/')
  const result: string[] = []
  for (let i = 1; i < parts.length; i++) result.push(parts.slice(0, i).join('/'))
  return result
}

export function FilesPane({ sessionId }: { sessionId: string }) {
  const session = useApp((state) => state.sessions[sessionId])
  const status = session?.status ?? 'idle'
  const extraDirs = session?.additionalDirs ?? []
  const lastSeq = useApp((state) => state.views[sessionId]?.transcript.lastSeq ?? 0)
  const previewPath = useApp((state) => state.ui.previewPath)
  const setUi = useApp((state) => state.setUi)
  const updateSession = useApp((state) => state.updateSession)
  const toast = useApp((state) => state.toast)
  const openPreview = useApp((state) => state.openPreview)
  const [dirs, setDirs] = useState<Record<string, DirState>>({})
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['']))
  const [preview, setPreview] = useState<FileContent | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [reloadTick, setReloadTick] = useState(0)
  const dirsRef = useRef(dirs)
  dirsRef.current = dirs
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const previewRequest = useRef(0)

  const loadDir = useCallback(
    async (path: string) => {
      setDirs((previous) => ({ ...previous, [path]: { status: 'loading', entries: previous[path]?.entries ?? [] } }))
      try {
        const entries = await invoke('fs.listDir', sessionId, path)
        setDirs((previous) => ({ ...previous, [path]: { status: 'ready', entries } }))
      } catch (failure) {
        setDirs((previous) => ({ ...previous, [path]: { status: 'error', entries: [], error: errorText(failure) } }))
      }
    },
    [sessionId]
  )

  useEffect(() => {
    void loadDir('')
    for (let i = 0; i < extraDirs.length; i++) {
      const rootKey = `@extra:${i}`
      setExpanded((previous) => {
        if (previous.has(rootKey)) return previous
        const next = new Set(previous)
        next.add(rootKey)
        return next
      })
      void loadDir(rootKey)
    }
  }, [loadDir, extraDirs.length])

  const addFolder = async (): Promise<void> => {
    if (!session) return
    const picked = await invoke('app.pickDirectory').catch(() => null)
    if (!picked) return
    if (picked.toLowerCase() === session.cwd.toLowerCase() || extraDirs.some((d) => d.toLowerCase() === picked.toLowerCase())) {
      toast('That folder is already attached to this session.')
      return
    }
    await updateSession(sessionId, { additionalDirs: [...extraDirs, picked] })
    toast(`Added folder ${folderName(picked)}`)
  }

  const removeFolder = async (dir: string): Promise<void> => {
    await updateSession(
      sessionId,
      { additionalDirs: extraDirs.filter((d) => d !== dir) }
    )
    if (previewPath?.startsWith('@extra:')) setUi({ previewPath: null })
  }

  // Auto-refresh expanded folders when a turn finishes, session updates while idle (e.g. checkpoint restore), or tools modify files.
  const updatedAt = session?.updatedAt ?? 0
  const prevStatus = useRef(status)
  useEffect(() => {
    if (prevStatus.current === 'running' && status !== 'running') {
      for (const path of expandedRef.current) void loadDir(path)
      setReloadTick((value) => value + 1)
    }
    prevStatus.current = status
  }, [status, loadDir])

  useEffect(() => {
    if (status === 'idle' && updatedAt > 0) {
      for (const path of expandedRef.current) void loadDir(path)
      setReloadTick((value) => value + 1)
    }
  }, [updatedAt, status, loadDir])

  useEffect(() => {
    if (lastSeq === 0) return
    const timer = setTimeout(() => {
      for (const path of expandedRef.current) void loadDir(path)
    }, 350)
    return () => clearTimeout(timer)
  }, [lastSeq, loadDir])

  useEffect(() => {
    if (!previewPath) {
      setPreview(null)
      setPreviewError(null)
      return
    }
    const id = ++previewRequest.current
    setPreviewLoading(true)
    invoke('fs.readFile', sessionId, previewPath)
      .then((content) => {
        if (id !== previewRequest.current) return
        setPreview(content)
        setPreviewError(null)
      })
      .catch((failure) => {
        if (id !== previewRequest.current) return
        setPreview(null)
        setPreviewError(errorText(failure))
      })
      .finally(() => {
        if (id === previewRequest.current) setPreviewLoading(false)
      })
    // Reveal the file in the tree when it was opened from elsewhere.
    const ancestors = ancestorsOf(previewPath)
    setExpanded((previous) => {
      const next = new Set(previous)
      for (const ancestor of ancestors) next.add(ancestor)
      return next
    })
    for (const ancestor of ancestors) if (!dirsRef.current[ancestor]) void loadDir(ancestor)
  }, [previewPath, sessionId, loadDir, reloadTick])

  const toggle = (path: string): void => {
    const opening = !expanded.has(path)
    if (opening && !dirs[path]) void loadDir(path)
    setExpanded((previous) => {
      const next = new Set(previous)
      if (opening) next.add(path)
      else next.delete(path)
      return next
    })
  }

  const refresh = (): void => {
    for (const path of expanded) void loadDir(path)
    setReloadTick((value) => value + 1)
  }

  const copyPath = async (): Promise<void> => {
    if (!previewPath) return
    try {
      await navigator.clipboard.writeText(previewPath)
      toast('Path copied.')
    } catch {
      toast('Could not copy the path.', 'error')
    }
  }

  const renderDir = (path: string, depth: number): ReactNode => {
    const state = dirs[path]
    const indent = { paddingLeft: 10 + depth * 14 }
    if (!state || (state.status === 'loading' && state.entries.length === 0)) {
      return (
        <div className="tree__note" style={indent}>
          Loading&hellip;
        </div>
      )
    }
    if (state.status === 'error') {
      return (
        <div className="tree__note tree__note--error" style={indent}>
          {state.error}
        </div>
      )
    }
    if (state.entries.length === 0) {
      return (
        <div className="tree__note" style={indent}>
          Empty folder
        </div>
      )
    }
    return state.entries.map((entry) => {
      if (entry.type === 'dir') {
        const open = expanded.has(entry.path)
        return (
          <Fragment key={entry.path}>
            <button type="button" className="tree__row" style={indent} aria-expanded={open} onClick={() => toggle(entry.path)}>
              <ChevronRight size={12} className={open ? 't-chev is-open' : 't-chev'} />
              {open ? <FolderOpen size={14} className="tree__icon" /> : <Folder size={14} className="tree__icon" />}
              <span className="truncate">{entry.name}</span>
            </button>
            {open ? renderDir(entry.path, depth + 1) : null}
          </Fragment>
        )
      }
      return (
        <button
          key={entry.path}
          type="button"
          className={previewPath === entry.path ? 'tree__row is-active' : 'tree__row'}
          style={{ paddingLeft: 10 + depth * 14 + 16 }}
          title={entry.path}
          onClick={() => setUi({ previewPath: entry.path })}
        >
          <File size={14} className="tree__icon" />
          <span className="truncate">{entry.name}</span>
        </button>
      )
    })
  }

  return (
    <div className="pane files">
      <div className="pane-toolbar">
        <span className="muted">
          {extraDirs.length > 0 ? `Workspace folders (${extraDirs.length + 1})` : 'Session folder'}
        </span>
        <span className="grow" />
        <IconButton label="Add folder to session" title="Add another folder to this session" onClick={() => void addFolder()}>
          <FolderPlus size={14} />
        </IconButton>
        <IconButton label="Refresh" onClick={refresh}>
          <RefreshCw size={14} />
        </IconButton>
      </div>
      <div className="files__tree" role="tree" aria-label="Files">
        {extraDirs.length === 0 ? (
          renderDir('', 0)
        ) : (
          <>
            <button
              type="button"
              className="tree__row"
              style={{ paddingLeft: 8, fontWeight: 600 }}
              aria-expanded={expanded.has('')}
              onClick={() => toggle('')}
              title={session?.cwd}
            >
              <ChevronRight size={12} className={expanded.has('') ? 't-chev is-open' : 't-chev'} />
              <FolderOpen size={14} className="tree__icon" />
              <span className="truncate">{session ? folderName(session.cwd) : 'Primary'}</span>
              <span className="badge" style={{ marginLeft: 'auto' }}>
                Primary
              </span>
            </button>
            {expanded.has('') ? renderDir('', 1) : null}

            {extraDirs.map((dir, idx) => {
              const rootKey = `@extra:${idx}`
              const isOpen = expanded.has(rootKey)
              return (
                <Fragment key={dir}>
                  <div className="tree__row" style={{ paddingLeft: 8, fontWeight: 600 }}>
                    <button
                      type="button"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        flex: '1 1 auto',
                        minWidth: 0,
                        padding: 0,
                        border: 0,
                        background: 'transparent',
                        color: 'inherit',
                        fontWeight: 'inherit',
                        cursor: 'pointer'
                      }}
                      aria-expanded={isOpen}
                      title={dir}
                      onClick={() => toggle(rootKey)}
                    >
                      <ChevronRight size={12} className={isOpen ? 't-chev is-open' : 't-chev'} />
                      {isOpen ? <FolderOpen size={14} className="tree__icon" /> : <Folder size={14} className="tree__icon" />}
                      <span className="truncate">{folderName(dir)}</span>
                    </button>
                    <IconButton label={`Remove ${folderName(dir)}`} size="sm" onClick={() => void removeFolder(dir)}>
                      <X size={12} />
                    </IconButton>
                  </div>
                  {isOpen ? renderDir(rootKey, 1) : null}
                </Fragment>
              )
            })}
          </>
        )}
      </div>
      {previewPath ? (
        <div className="files__preview">
          <div className="pane-toolbar pane-toolbar--sub">
            <span className="truncate selectable mono" title={previewPath}>
              {previewPath}
            </span>
            <span className="grow" />
            {/\.html?$/i.test(previewPath) ? (
              <IconButton label="Open in Live Preview" onClick={() => openPreview(previewPath)}>
                <Eye size={13} />
              </IconButton>
            ) : null}
            <IconButton label="Copy path" onClick={() => void copyPath()}>
              <Copy size={13} />
            </IconButton>
            <IconButton
              label="Show in file manager"
              onClick={() => void invoke('app.revealPath', sessionId, previewPath).catch(() => {})}
            >
              <SquareArrowOutUpRight size={13} />
            </IconButton>
            <IconButton label="Close file preview" onClick={() => setUi({ previewPath: null })}>
              <X size={13} />
            </IconButton>
          </div>
          <div className="files__preview-body">
            {previewError ? (
              <p className="pane-note pane-note--error">{previewError}</p>
            ) : previewLoading && !preview ? (
              <div className="pane-note">
                <Spinner />
              </div>
            ) : preview ? (
              preview.kind === 'text' ? (
                <CodeView text={preview.text ?? ''} path={preview.path} />
              ) : preview.kind === 'image' ? (
                <div className="files__image">
                  <img src={preview.dataUrl} alt={preview.path} />
                </div>
              ) : preview.kind === 'binary' ? (
                <p className="pane-note">Binary file ({bytes(preview.size)}); it is not shown here.</p>
              ) : preview.kind === 'too_large' ? (
                <p className="pane-note">This file is {bytes(preview.size)}, too large to preview.</p>
              ) : (
                <p className="pane-note">This file does not exist anymore.</p>
              )
            ) : null}
          </div>
        </div>
      ) : (
        <p className="pane-note files__hint">Choose a file to preview it.</p>
      )}
    </div>
  )
}
