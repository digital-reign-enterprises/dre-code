import { Check, Copy, Eye, FileText, PencilLine, SquareTerminal, Wrench, X } from 'lucide-react'
import { useEffect, useMemo, useRef } from 'react'
import { diffTexts } from '@shared/diff'
import { displayPath, toolCategory, toolDisplayName, toolFilePath, toolSummary } from '@shared/tools'
import type { ToolItem, TranscriptItem } from '@shared/transcript'
import { duration, stripAnsi } from '../../lib/format'
import { useApp } from '../../store/app'
import { IconButton, Spinner } from '../../ui/Button'
import { DiffView } from '../diff/DiffView'

const INSPECTABLE_PRIORITY = new Set(['Shell', 'Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit'])
const LOCAL_URL_RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{2,5}(?:\/[^\s"'`<>)]*)?/i

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function collectTools(items: TranscriptItem[]): ToolItem[] {
  const out: ToolItem[] = []
  const visit = (item: TranscriptItem): void => {
    if (item.kind !== 'tool') return
    out.push(item)
    for (const child of item.children) visit(child)
  }
  for (const item of items) visit(item)
  return out
}

function toolShortLabel(tool: ToolItem, cwd: string): string {
  const path = toolFilePath(tool.name, tool.input)
  if (path) {
    const shown = displayPath(path, cwd)
    const parts = shown.split('/')
    return parts[parts.length - 1] || shown
  }
  const summary = toolSummary(tool.name, tool.input, cwd)
  if (summary) return summary.length > 26 ? `${summary.slice(0, 25)}…` : summary
  return toolDisplayName(tool.name)
}

function toolChipIcon(tool: ToolItem) {
  const cat = toolCategory(tool.name)
  if (cat === 'shell') return <SquareTerminal size={12} />
  if (cat === 'edit') return <PencilLine size={12} />
  if (cat === 'read') return <FileText size={12} />
  return <Wrench size={12} />
}

function ToolDiffBody({ tool }: { tool: ToolItem }) {
  const edits = useMemo(() => {
    if (tool.name === 'Write') {
      return [{ oldText: '', newText: str(tool.input.content) }]
    }
    if (tool.name === 'Edit') {
      return [{ oldText: str(tool.input.old_string), newText: str(tool.input.new_string) }]
    }
    if (tool.name === 'MultiEdit' && Array.isArray(tool.input.edits)) {
      return tool.input.edits
        .filter((e): e is { old_string?: unknown; new_string?: unknown } => !!e && typeof e === 'object')
        .map((e) => ({ oldText: str(e.old_string), newText: str(e.new_string) }))
    }
    return []
  }, [tool])

  return (
    <div className="output-pane__diffs">
      {edits.map((edit, idx) => {
        const { hunks } = diffTexts(edit.oldText, edit.newText)
        return <DiffView key={idx} hunks={hunks} />
      })}
      {tool.result?.isError ? <pre className="t-pre t-pre--out t-pre--error">{tool.result.text}</pre> : null}
    </div>
  )
}

export function OutputPane({ sessionId }: { sessionId: string }) {
  const items = useApp((state) => state.views[sessionId]?.transcript.items ?? [])
  const cwd = useApp((state) => state.sessions[sessionId]?.cwd ?? '')
  const inspectedToolId = useApp((state) => state.ui.inspectedToolId)
  const setUi = useApp((state) => state.setUi)
  const showFile = useApp((state) => state.showFile)
  const openPreview = useApp((state) => state.openPreview)
  const toast = useApp((state) => state.toast)

  const allTools = useMemo(() => collectTools(items), [items])
  const recentTools = useMemo(() => {
    const primary = allTools.filter((t) => INSPECTABLE_PRIORITY.has(t.name))
    const list = primary.length > 0 ? primary : allTools
    return list.slice(-14).reverse()
  }, [allTools])

  const activeTool = useMemo(() => {
    if (inspectedToolId) {
      const exact = allTools.find((t) => t.id === inspectedToolId)
      if (exact) return exact
    }
    return recentTools[0] ?? null
  }, [allTools, recentTools, inspectedToolId])

  const bodyRef = useRef<HTMLDivElement>(null)
  const liveText = activeTool
    ? activeTool.result
      ? activeTool.result.text
      : (activeTool.liveOutput ?? '')
    : ''

  useEffect(() => {
    if (!activeTool || activeTool.status !== 'running') return
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [activeTool, liveText])

  const isShell =
    !!activeTool &&
    (activeTool.name === 'Shell' || activeTool.name === 'Bash' || activeTool.name === 'PowerShell')
  const detectedUrl = useMemo(() => {
    if (!isShell || !liveText) return null
    const m = LOCAL_URL_RE.exec(stripAnsi(liveText))
    return m ? m[0].replace(/^(https?:\/\/)0\.0\.0\.0/i, '$1localhost').replace(/[.,;:!?)]+$/, '') : null
  }, [isShell, liveText])

  if (!activeTool) {
    return (
      <div className="pane output-pane" data-testid="output-pane">
        <p className="pane-note">
          Run a command or edit a file — or click any tool step in chat — to view terminal output and code diffs here.
        </p>
      </div>
    )
  }

  const isEdit = activeTool.name === 'Write' || activeTool.name === 'Edit' || activeTool.name === 'MultiEdit'
  const filePath = toolFilePath(activeTool.name, activeTool.input)
  const shownPath = filePath ? displayPath(filePath, cwd) : null
  const canOpenFile = !!shownPath && shownPath !== '.' && shownPath !== filePath?.replace(/\\/g, '/')
  const isHtml = !!shownPath && /\.html?$/i.test(shownPath)

  const copyOutput = async (): Promise<void> => {
    const parts: string[] = []
    if (isShell) {
      if (str(activeTool.input.command)) parts.push(`$ ${str(activeTool.input.command)}`)
      if (liveText) parts.push(stripAnsi(liveText))
    } else if (activeTool.name === 'Write') {
      parts.push(str(activeTool.input.content))
    } else if (activeTool.result?.text) {
      parts.push(activeTool.result.text)
    } else {
      parts.push(JSON.stringify(activeTool.input, null, 2))
    }
    try {
      await navigator.clipboard.writeText(parts.join('\n\n'))
      toast('Copied to clipboard.')
    } catch {
      toast('Could not copy output.', 'error')
    }
  }

  return (
    <div className="pane output-pane" data-testid="output-pane">
      {recentTools.length > 1 ? (
        <div className="output-pane__strip" role="listbox" aria-label="Recent commands and file changes">
          {recentTools.map((tool) => {
            const selected = tool.id === activeTool.id
            return (
              <button
                key={tool.id}
                type="button"
                role="option"
                aria-selected={selected}
                className={selected ? 'output-pane__chip is-active' : 'output-pane__chip'}
                title={`${toolDisplayName(tool.name)}: ${toolSummary(tool.name, tool.input, cwd)}`}
                onClick={() => setUi({ inspectedToolId: tool.id })}
              >
                {toolChipIcon(tool)}
                <span className="truncate">{toolShortLabel(tool, cwd)}</span>
                {tool.status === 'running' || tool.status === 'streaming' ? (
                  <Spinner className="t-tool__spin" />
                ) : tool.status === 'error' || tool.status === 'denied' ? (
                  <X size={11} className="t-tool__bad" />
                ) : (
                  <Check size={11} className="t-tool__ok" />
                )}
              </button>
            )
          })}
        </div>
      ) : null}

      <div className="pane-toolbar output-pane__head">
        <span className="output-pane__title">{toolDisplayName(activeTool.name)}</span>
        {shownPath ? (
          canOpenFile ? (
            <button
              type="button"
              className="output-pane__path truncate mono"
              title="Open in Files pane"
              onClick={() => showFile(shownPath)}
            >
              {shownPath}
            </button>
          ) : (
            <span className="output-pane__path output-pane__path--plain truncate mono" title={shownPath}>
              {shownPath}
            </span>
          )
        ) : (
          <span className="output-pane__summary truncate mono">{toolSummary(activeTool.name, activeTool.input, cwd)}</span>
        )}
        <span className="grow" />
        {activeTool.status === 'running' ? (
          <span className="badge badge--accent output-pane__live">
            <span className="dot dot--running" aria-hidden="true" />
            Live{activeTool.elapsedSec !== null ? ` · ${duration(activeTool.elapsedSec * 1000)}` : ''}
          </span>
        ) : null}
        {detectedUrl ? (
          <IconButton label={`Preview ${detectedUrl}`} title={`Open ${detectedUrl} in Live Preview`} size="sm" onClick={() => openPreview(detectedUrl)}>
            <Eye size={13} />
          </IconButton>
        ) : isHtml && canOpenFile && shownPath ? (
          <IconButton label="Open in Live Preview" size="sm" onClick={() => openPreview(shownPath)}>
            <Eye size={13} />
          </IconButton>
        ) : null}
        <IconButton label="Copy output" size="sm" onClick={() => void copyOutput()}>
          <Copy size={13} />
        </IconButton>
      </div>

      <div className="output-pane__body selectable" ref={bodyRef}>
        {isShell ? (
          <div className="output-pane__shell">
            <pre className="t-pre t-pre--cmd output-pane__pre">{str(activeTool.input.command)}</pre>
            {activeTool.result ? (
              activeTool.result.text.trim() ? (
                <pre className={activeTool.result.isError ? 't-pre t-pre--error output-pane__pre' : 't-pre output-pane__pre'}>
                  {stripAnsi(activeTool.result.text)}
                </pre>
              ) : (
                <div className="t-empty">No output</div>
              )
            ) : liveText.trim() ? (
              <pre className="t-pre output-pane__pre">{stripAnsi(liveText)}</pre>
            ) : (
              <div className="t-empty">Running command…</div>
            )}
          </div>
        ) : isEdit ? (
          <ToolDiffBody tool={activeTool} />
        ) : (
          <div className="output-pane__shell">
            {Object.keys(activeTool.input).length > 0 ? (
              <pre className="t-pre output-pane__pre">{JSON.stringify(activeTool.input, null, 2)}</pre>
            ) : null}
            {activeTool.result?.text ? (
              <pre className={activeTool.result.isError ? 't-pre t-pre--error output-pane__pre' : 't-pre output-pane__pre'}>
                {stripAnsi(activeTool.result.text)}
              </pre>
            ) : null}
          </div>
        )}
      </div>
    </div>
  )
}
