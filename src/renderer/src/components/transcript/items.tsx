// Rendering for each kind of transcript item. Items are immutable and keep their
// identity while unchanged, so every component here is memoised on the item.

import {
  Ban,
  Bot,
  Check,
  ChevronRight,
  CirclePause,
  ClipboardList,
  Eye,
  FileText,
  FolderSearch,
  Globe,
  Info,
  ListChecks,
  MessageCircleQuestionMark,
  PanelRight,
  PencilLine,
  Plug,
  RotateCcw,
  Sparkles,
  Square,
  SquareTerminal,
  TriangleExclamationPoint,
  Volume2,
  Wrench,
  X
} from 'lucide-react'
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { diffTexts } from '@shared/diff'
import { displayPath, toolCategory, toolDisplayName, toolFilePath, toolSummary, type ToolCategory } from '@shared/tools'
import {
  tasksFromTodos,
  type CompactItem,
  type NoticeItem,
  type ResultItem,
  type ThinkingItem,
  type ToolItem,
  type ToolStatus,
  type TranscriptItem,
  type UserItem
} from '@shared/transcript'
import type { ImageAttachmentRef } from '@shared/types'
import { invoke } from '../../lib/api'
import { cost, duration, stripAnsi, tokens } from '../../lib/format'
import { speakTextAloud, stopSpeaking } from '../../lib/voice'
import { useApp } from '../../store/app'
import { Button, Spinner } from '../../ui/Button'
import { DiffView } from '../diff/DiffView'
import { TaskList } from '../tasks/TaskList'
import { Markdown } from './Markdown'

export interface TranscriptContextValue {
  sessionId: string
  cwd: string
  showThinking: boolean
}

export const TranscriptContext = createContext<TranscriptContextValue>({ sessionId: '', cwd: '', showThinking: true })

const MAX_OUTPUT_LINES = 2000

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function limitLines(text: string, max: number): string {
  const lines = text.split('\n')
  if (lines.length <= max) return text
  return `${lines.slice(0, max).join('\n')}\n… ${lines.length - max} more lines`
}

// ---------------------------------------------------------------- user prompt

function AttachmentThumb({ image }: { image: ImageAttachmentRef }) {
  const { sessionId } = useContext(TranscriptContext)
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    invoke('sessions.readAttachment', sessionId, image.id)
      .then((result) => {
        if (live) setUrl(result)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [sessionId, image.id])
  return url ? (
    <img className="t-user__img" src={url} alt={image.name} title={image.name} />
  ) : (
    <span className="t-user__img t-user__img--missing">{image.name}</span>
  )
}

function UserPrompt({ item }: { item: UserItem }) {
  const { sessionId } = useContext(TranscriptContext)
  const checkpoint = useApp(
    (state) => state.views[sessionId]?.checkpoints.find((c) => c.id === item.id) ?? null
  )
  const busy = useApp((state) => {
    const st = state.sessions[sessionId]?.status
    return st === 'running' || st === 'awaiting_input'
  })
  const rewind = useApp((state) => state.rewind)
  const [menuOpen, setMenuOpen] = useState(false)
  const [rewinding, setRewinding] = useState(false)

  const handleRewind = async (mode: 'both' | 'files_only' | 'chat_only'): Promise<void> => {
    if (rewinding || busy) return
    setRewinding(true)
    try {
      await rewind(sessionId, item.id, mode)
      setMenuOpen(false)
    } finally {
      setRewinding(false)
    }
  }

  return (
    <div className="t-user-wrap">
      <div className="t-user">
        {item.text ? <div className="t-user__text selectable">{item.text}</div> : null}
        {item.attachments && item.attachments.length > 0 ? (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: item.text ? 6 : 0 }}>
            {item.attachments.map((att, idx) => (
              <span key={`${att.label}-${idx}`} className="badge" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                {att.kind === 'url' ? <Globe size={11} /> : <FileText size={11} />}
                <span className="truncate" style={{ maxWidth: 240 }}>
                  {att.label}
                </span>
              </span>
            ))}
          </div>
        ) : null}
        {item.images.length > 0 ? (
          <div className="t-user__images">
            {item.images.map((image) => (
              <AttachmentThumb key={image.id} image={image} />
            ))}
          </div>
        ) : null}
      </div>

      {checkpoint ? (
        <div className="t-user__actions">
          {checkpoint.fileCount > 0 ? (
            <span className="t-user__cp-badge" title={checkpoint.files.join('\n')}>
              {checkpoint.fileCount} {checkpoint.fileCount === 1 ? 'file' : 'files'}
            </span>
          ) : null}
          <button
            type="button"
            className={`t-user__rewind-btn${menuOpen ? ' is-open' : ''}`}
            disabled={busy || rewinding}
            title={busy ? 'Wait for or stop the active turn before rewinding' : 'Restore files or rewind chat to before this turn'}
            onClick={() => setMenuOpen((v) => !v)}
          >
            <RotateCcw size={11} />
            <span>Rewind</span>
          </button>
        </div>
      ) : null}

      {menuOpen && checkpoint ? (
        <div className="t-rewind-popover" role="dialog" aria-label="Rewind to turn checkpoint">
          <div className="t-rewind-popover__head">
            <strong>Rewind to before this prompt</strong>
          </div>
          {checkpoint.fileCount > 0 ? (
            <div className="t-rewind-popover__files">
              {checkpoint.files.slice(0, 6).map((f) => (
                <span key={f} className="t-rewind-popover__file mono truncate" title={f}>
                  {f}
                </span>
              ))}
              {checkpoint.files.length > 6 ? (
                <span className="t-rewind-popover__more">+{checkpoint.files.length - 6} more</span>
              ) : null}
            </div>
          ) : (
            <div className="t-rewind-popover__empty">No tracked file edits in this turn.</div>
          )}
          {checkpoint.hasShellActivity ? (
            <div className="t-rewind-popover__warn">
              Shell commands ran in this turn; side effects outside tracked file edits may remain.
            </div>
          ) : null}
          <div className="t-rewind-popover__btns">
            <Button
              size="sm"
              variant="primary"
              disabled={busy || rewinding}
              onClick={() => void handleRewind('both')}
            >
              Restore files &amp; rewind chat
            </Button>
            {checkpoint.fileCount > 0 ? (
              <Button size="sm" disabled={busy || rewinding} onClick={() => void handleRewind('files_only')}>
                Restore files only
              </Button>
            ) : null}
            <Button size="sm" disabled={busy || rewinding} onClick={() => void handleRewind('chat_only')}>
              Rewind chat only
            </Button>
            <Button size="sm" variant="ghost" disabled={rewinding} onClick={() => setMenuOpen(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------- thinking, notices, dividers

function Thinking({ item }: { item: ThinkingItem }) {
  const [open, setOpen] = useState(item.streaming)
  useEffect(() => setOpen(item.streaming), [item.streaming])
  return (
    <div className="t-think">
      <button type="button" className="t-think__toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <ChevronRight size={13} className={open ? 't-chev is-open' : 't-chev'} />
        {item.streaming ? 'Thinking' : 'Thought'}
      </button>
      {open ? <div className="t-think__body selectable">{item.text}</div> : null}
    </div>
  )
}

function Notice({ item }: { item: NoticeItem }) {
  const { sessionId } = useContext(TranscriptContext)
  const lastError = useApp((state) => state.sessions[sessionId]?.lastError ?? null)
  const openSettings = useApp((state) => state.openSettings)
  const icon =
    item.level === 'error' ? (
      <X size={14} />
    ) : item.level === 'warn' ? (
      <TriangleExclamationPoint size={14} />
    ) : (
      <Info size={14} />
    )
  return (
    <div className={`t-notice t-notice--${item.level}`} role={item.level === 'error' ? 'alert' : undefined}>
      {icon}
      <span className="selectable">{item.text}</span>
      {item.level === 'error' && lastError === 'missing_credentials' ? (
        <Button size="sm" onClick={() => openSettings('account')}>
          Open settings
        </Button>
      ) : null}
    </div>
  )
}

function ResultLine({ item }: { item: ResultItem }) {
  if (!item.ok) {
    return (
      <div className="t-result t-result--error">
        <X size={13} />
        <span className="selectable">{item.text}</span>
      </div>
    )
  }
  return (
    <div className="t-result">
      <span>
        Worked for {duration(item.durationMs)} &middot; {item.turns} {item.turns === 1 ? 'step' : 'steps'} &middot;{' '}
        {cost(item.costUsd)}
      </span>
    </div>
  )
}

function CompactLine({ item }: { item: CompactItem }) {
  return (
    <div className="t-result">
      <span className="t-result__rule" />
      <span>
        Earlier conversation summarised{item.preTokens > 0 ? ` (${tokens(item.preTokens)} tokens before)` : ''}
      </span>
      <span className="t-result__rule" />
    </div>
  )
}

// ---------------------------------------------------------------- tool calls

const ICONS: Record<ToolCategory, ReactNode> = {
  shell: <SquareTerminal size={14} />,
  read: <FileText size={14} />,
  edit: <PencilLine size={14} />,
  search: <FolderSearch size={14} />,
  web: <Globe size={14} />,
  agent: <Bot size={14} />,
  tasks: <ListChecks size={14} />,
  question: <MessageCircleQuestionMark size={14} />,
  plan: <ClipboardList size={14} />,
  skill: <Sparkles size={14} />,
  mcp: <Plug size={14} />,
  other: <Wrench size={14} />
}

const STATUS_LABEL: Record<ToolStatus, string> = {
  streaming: 'Preparing',
  running: 'Running',
  done: 'Done',
  error: 'Failed',
  denied: 'Not allowed',
  interrupted: 'Stopped'
}

function StatusGlyph({ status }: { status: ToolStatus }) {
  const label = STATUS_LABEL[status]
  switch (status) {
    case 'streaming':
    case 'running':
      return <Spinner className="t-tool__spin" />
    case 'done':
      return <Check size={14} className="t-tool__ok" aria-label={label} />
    case 'error':
      return <X size={14} className="t-tool__bad" aria-label={label} />
    case 'denied':
      return <Ban size={13} className="t-tool__bad" aria-label={label} />
    case 'interrupted':
      return <CirclePause size={14} className="t-tool__muted" aria-label={label} />
  }
}

function PathLink({ path }: { path: string }) {
  const { cwd } = useContext(TranscriptContext)
  const showFile = useApp((state) => state.showFile)
  const shown = displayPath(path, cwd)
  const inside = shown !== '.' && shown !== path.replace(/\\/g, '/')
  if (!inside) return <div className="t-path t-path--plain selectable">{path}</div>
  return (
    <button type="button" className="t-path" title="Open in the Files pane" onClick={() => showFile(shown)}>
      {shown}
    </button>
  )
}

function Output({ item, ansi = false, onlyErrors = false, maxLines }: { item: ToolItem; ansi?: boolean; onlyErrors?: boolean; maxLines?: number }) {
  const result = item.result
  if (!result) {
    if (item.status === 'running' && item.liveOutput?.trim()) {
      const live = limitLines(ansi ? stripAnsi(item.liveOutput) : item.liveOutput, maxLines ?? MAX_OUTPUT_LINES)
      return <pre className="t-pre t-pre--out">{live}</pre>
    }
    return null
  }
  if (onlyErrors && !result.isError) return null
  let text = ansi ? stripAnsi(result.text) : result.text
  text = limitLines(text, maxLines ?? MAX_OUTPUT_LINES)
  const hasImages = Boolean(result.images && result.images.length > 0)
  if (!text.trim() && result.imageCount === 0) return <div className="t-empty">No output</div>
  const imagesNote = !hasImages && result.imageCount > 0 ? `\n[${result.imageCount} image${result.imageCount === 1 ? '' : 's'}]` : ''
  return (
    <>
      {hasImages ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: text.trim() ? 6 : 0 }}>
          {result.images!.map((img, idx) => (
            <img
              key={idx}
              src={img.dataUrl}
              alt="Captured tool output"
              style={{
                maxWidth: '100%',
                maxHeight: 360,
                objectFit: 'contain',
                borderRadius: 6,
                border: '1px solid var(--border)',
                alignSelf: 'flex-start'
              }}
            />
          ))}
        </div>
      ) : null}
      {text.trim() || imagesNote ? (
        <pre className={result.isError ? 't-pre t-pre--out t-pre--error' : 't-pre t-pre--out'}>{text + imagesNote}</pre>
      ) : null}
    </>
  )
}

function EditDiff({ oldText, newText }: { oldText: string; newText: string }) {
  const { hunks } = useMemo(() => diffTexts(oldText, newText), [oldText, newText])
  return <DiffView hunks={hunks} maxHeight={420} />
}

function QuestionSummary({ item }: { item: ToolItem }) {
  const questions = Array.isArray(item.input.questions) ? item.input.questions : []
  const structured = item.result?.structured
  const answers =
    structured && typeof structured === 'object' && 'answers' in structured
      ? ((structured as { answers?: unknown }).answers as Record<string, unknown> | undefined)
      : undefined
  if (questions.length === 0) return <Output item={item} />
  return (
    <dl className="t-qa">
      {questions.map((question, index) => {
        const text = question && typeof question === 'object' ? str((question as { question?: unknown }).question) : ''
        const answer = answers && typeof answers === 'object' ? answers[text] : undefined
        return (
          <div key={index} className="t-qa__row">
            <dt>{text}</dt>
            <dd className="selectable">
              {Array.isArray(answer) ? answer.join(', ') : typeof answer === 'string' ? answer : item.result ? 'No answer' : 'Waiting for an answer'}
            </dd>
          </div>
        )
      })}
    </dl>
  )
}

function ToolBody({ item }: { item: ToolItem }) {
  const input = item.input
  if (item.status === 'streaming') return <pre className="t-pre t-pre--muted">{item.inputJson || '…'}</pre>
  const path = toolFilePath(item.name, input)
  const pathLink = path ? <PathLink path={path} /> : null

  switch (item.name) {
    case 'Shell':
    case 'Bash':
    case 'PowerShell':
      return (
        <>
          <pre className="t-pre t-pre--cmd">{str(input.command)}</pre>
          <Output item={item} ansi />
        </>
      )
    case 'Edit':
      return (
        <>
          {pathLink}
          {input.replace_all === true ? <span className="badge">Every occurrence</span> : null}
          <EditDiff oldText={str(input.old_string)} newText={str(input.new_string)} />
          <Output item={item} onlyErrors />
        </>
      )
    case 'MultiEdit': {
      const edits = Array.isArray(input.edits) ? input.edits : []
      return (
        <>
          {pathLink}
          {edits.map((edit, index) =>
            edit && typeof edit === 'object' ? (
              <EditDiff
                key={index}
                oldText={str((edit as { old_string?: unknown }).old_string)}
                newText={str((edit as { new_string?: unknown }).new_string)}
              />
            ) : null
          )}
          <Output item={item} onlyErrors />
        </>
      )
    }
    case 'Write':
      return (
        <>
          {pathLink}
          <EditDiff oldText="" newText={limitLines(str(input.content), 400)} />
          <Output item={item} onlyErrors />
        </>
      )
    case 'Read':
      return (
        <>
          {pathLink}
          <Output item={item} maxLines={40} />
        </>
      )
    case 'MakeDirectory':
      return (
        <>
          {pathLink}
          <Output item={item} onlyErrors />
        </>
      )
    case 'Grep':
    case 'Glob':
      return <Output item={item} maxLines={200} />
    case 'WebSearch':
      return (
        <>
          {str(input.query) ? <pre className="t-pre t-pre--cmd">{str(input.query)}</pre> : null}
          <Output item={item} maxLines={120} />
        </>
      )
    case 'WebFetch':
      return (
        <>
          {str(input.url) ? <pre className="t-pre t-pre--cmd">{str(input.url)}</pre> : null}
          <Output item={item} maxLines={80} />
        </>
      )
    case 'TodoWrite':
      return <TaskList tasks={tasksFromTodos(input.todos) ?? []} />
    case 'Agent':
    case 'Task':
      return (
        <>
          {str(input.prompt) ? <pre className="t-pre">{str(input.prompt)}</pre> : null}
          {item.children.length > 0 ? (
            <div className="t-children">
              {item.children.map((child) => (
                <ItemView key={child.id} item={child} />
              ))}
            </div>
          ) : null}
          <Output item={item} />
        </>
      )
    case 'AskUserQuestion':
      return <QuestionSummary item={item} />
    case 'ExitPlanMode':
      return typeof input.plan === 'string' ? (
        <div className="t-plan">
          <Markdown text={input.plan} />
        </div>
      ) : (
        <Output item={item} />
      )
    default:
      return (
        <>
          {Object.keys(input).length > 0 ? <pre className="t-pre">{JSON.stringify(input, null, 2)}</pre> : null}
          <Output item={item} />
        </>
      )
  }
}

// Keep chat clean like modern agentic UIs: tool calls stay collapsed to one-line rows and
// open their full terminal/diff output in the Right Side Pane (`Output` tab) on click.
const OPEN_BY_DEFAULT = new Set<string>()
const SIDE_PANE_TOOLS = new Set(['Shell', 'Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit'])

function ToolCard({ item }: { item: ToolItem }) {
  const { sessionId, cwd } = useContext(TranscriptContext)
  const inspectTool = useApp((state) => state.inspectTool)
  const openPreview = useApp((state) => state.openPreview)
  const category = toolCategory(item.name)
  const waiting = useApp(
    (state) => !!state.views[sessionId]?.permissions.some((request) => request.toolUseId === item.id)
  )
  const [open, setOpen] = useState(() => OPEN_BY_DEFAULT.has(item.name))
  const autoOpenedRef = useRef(false)
  useEffect(() => {
    if (waiting && SIDE_PANE_TOOLS.has(item.name)) {
      // Keep chat clean and pop the pending edit/command straight into the Output side pane.
      inspectTool(item.id)
      return
    }
    if (waiting && item.name !== 'MakeDirectory' && category !== 'question' && category !== 'plan') {
      autoOpenedRef.current = true
      setOpen(true)
    } else if (!waiting && autoOpenedRef.current) {
      autoOpenedRef.current = false
      setOpen(false)
    }
  }, [waiting, category, item.id, item.name, inspectTool])

  const summary = toolSummary(item.name, item.input, cwd)
  const hasSideOutput = SIDE_PANE_TOOLS.has(item.name) || !!item.result
  const filePath = toolFilePath(item.name, item.input)
  const shownPath = filePath ? displayPath(filePath, cwd) : null
  const isPreviewableHtml =
    !!shownPath &&
    shownPath !== '.' &&
    shownPath !== filePath?.replace(/\\/g, '/') &&
    /\.html?$/i.test(shownPath)

  const handlePrimaryClick = (): void => {
    if (SIDE_PANE_TOOLS.has(item.name)) {
      inspectTool(item.id)
    } else {
      setOpen((value) => !value)
    }
  }

  return (
    <div className={`t-tool t-tool--${item.status}${open ? ' is-open' : ''}${waiting ? ' is-waiting' : ''}`}>
      <div className="t-tool__row">
        <button
          type="button"
          className="t-tool__chev-btn"
          aria-expanded={open}
          aria-label={open ? 'Collapse inline details' : 'Expand inline details'}
          title={open ? 'Collapse inline details' : 'Expand inline details'}
          onClick={() => setOpen((value) => !value)}
        >
          <ChevronRight size={13} className={open ? 't-chev is-open' : 't-chev'} />
        </button>
        <button
          type="button"
          className="t-tool__head"
          title={SIDE_PANE_TOOLS.has(item.name) ? 'Open in Output side pane' : undefined}
          onClick={handlePrimaryClick}
        >
          <span className="t-tool__icon">{ICONS[category]}</span>
          <span className="t-tool__name">{toolDisplayName(item.name)}</span>
          {item.actor ? <span className="badge badge--accent">{item.actor}</span> : null}
          <span className="t-tool__summary truncate">{summary}</span>
          {waiting ? <span className="badge badge--warn">Needs approval</span> : null}
          {item.status === 'running' && item.elapsedSec !== null ? (
            <span className="t-tool__time">{duration(item.elapsedSec * 1000)}</span>
          ) : null}
          <StatusGlyph status={item.status} />
        </button>
        {isPreviewableHtml && shownPath ? (
          <button
            type="button"
            className="t-tool__pane-btn"
            aria-label="Open in Live Preview"
            title="Open in Live Preview"
            onClick={() => openPreview(shownPath)}
          >
            <Eye size={12} />
          </button>
        ) : null}
        {hasSideOutput ? (
          <button
            type="button"
            className="t-tool__pane-btn"
            aria-label="Open in Output side pane"
            title="Open in Output side pane"
            onClick={() => inspectTool(item.id)}
          >
            <PanelRight size={12} />
          </button>
        ) : null}
      </div>
      {open ? (
        <div className="t-tool__body">
          <ToolBody item={item} />
        </div>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------- dispatcher

function AssistantProse({ text, streaming }: { text: string; streaming: boolean }) {
  const [readingState, setReadingState] = useState<'idle' | 'loading' | 'playing'>('idle')

  const toggleReadAloud = (): void => {
    if (readingState !== 'idle') {
      stopSpeaking()
      setReadingState('idle')
      return
    }
    setReadingState('loading')
    const ok = speakTextAloud(text, {
      onStart: () => setReadingState('playing'),
      onEnd: () => setReadingState('idle'),
      onError: (msg) => {
        setReadingState('idle')
        useApp.getState().toast(`Voice output failed: ${msg}`, 'error')
      }
    })
    if (!ok) setReadingState('idle')
  }

  return (
    <div>
      <Markdown text={text} streaming={streaming} />
      {!streaming && text.trim().length > 0 ? (
        <div style={{ display: 'flex', alignItems: 'center', marginTop: 4 }}>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            style={{ height: 22, padding: '0 7px', fontSize: 11, gap: 5, opacity: readingState === 'idle' ? 0.65 : 1 }}
            title={readingState === 'idle' ? 'Read reply aloud with neural voice' : 'Stop reading aloud'}
            onClick={toggleReadAloud}
          >
            {readingState === 'loading' ? (
              <>
                <Spinner />
                <span>Synthesizing…</span>
              </>
            ) : readingState === 'playing' ? (
              <>
                <Square size={10} fill="currentColor" />
                <span>Stop</span>
              </>
            ) : (
              <>
                <Volume2 size={12} />
                <span>Read aloud</span>
              </>
            )}
          </button>
        </div>
      ) : null}
    </div>
  )
}

export const ItemView = memo(function ItemView({ item }: { item: TranscriptItem }) {
  const { showThinking } = useContext(TranscriptContext)
  let body: ReactNode
  switch (item.kind) {
    case 'user':
      body = <UserPrompt item={item} />
      break
    case 'text':
      body = <AssistantProse text={item.text} streaming={item.streaming} />
      break
    case 'thinking':
      if (!showThinking || !item.text.trim()) return null
      body = <Thinking item={item} />
      break
    case 'tool':
      body = <ToolCard item={item} />
      break
    case 'notice':
      body = <Notice item={item} />
      break
    case 'result':
      body = <ResultLine item={item} />
      break
    case 'compact':
      body = <CompactLine item={item} />
      break
  }
  return (
    <div className={`t-item t-item--${item.kind}`} data-testid="transcript-item" data-kind={item.kind}>
      {body}
    </div>
  )
})
