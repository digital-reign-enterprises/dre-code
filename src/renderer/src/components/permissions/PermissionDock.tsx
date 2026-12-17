// The card above the composer that holds whatever the agent (or external MCP caller)
// is waiting on: approval of a tool call, answers to questions, or plan review.

import { ClipboardList, MessageCircleQuestionMark, ShieldAlert, TriangleExclamationPoint } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { diffTexts } from '@shared/diff'
import { displayPath, permissionHeadline } from '@shared/tools'
import type { PermissionDecision, PermissionRequest, PermissionSuggestion } from '@shared/types'
import { useApp } from '../../store/app'
import { Button } from '../../ui/Button'
import { DiffView } from '../diff/DiffView'
import { Markdown } from '../transcript/Markdown'
import './PermissionDock.css'

const EMPTY: PermissionRequest[] = []

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function firstLines(text: string, count: number): string {
  const lines = text.split('\n')
  return lines.length <= count ? text : `${lines.slice(0, count).join('\n')}\n… ${lines.length - count} more lines`
}

function useDecide(sessionId: string, requestId: string): [(decision: PermissionDecision) => Promise<void>, boolean] {
  const respond = useApp((state) => state.respondPermission)
  const [busy, setBusy] = useState(false)
  const mounted = useRef(true)
  useEffect(
    () => () => {
      mounted.current = false
    },
    []
  )
  const decide = async (decision: PermissionDecision): Promise<void> => {
    if (busy) return
    setBusy(true)
    await respond(sessionId, requestId, decision)
    if (mounted.current) setBusy(false)
  }
  return [decide, busy]
}

// ---------------------------------------------------------------- tool approval

function describeSuggestions(suggestions: PermissionSuggestion[] | undefined): {
  sessionHint: string | null
  projectHint: string | null
} {
  const sessionRule = suggestions?.find((s) => s.scope === 'session') ?? null
  const projectRule = suggestions?.find((s) => s.scope === 'project') ?? null
  return {
    sessionHint: sessionRule?.label ?? null,
    projectHint: projectRule?.label ?? null
  }
}

function ToolPreview({ request, cwd }: { request: PermissionRequest; cwd: string }) {
  const input = request.input
  const editHunks = useMemo(
    () => (request.toolName === 'Edit' ? diffTexts(str(input.old_string), str(input.new_string)).hunks : []),
    [request.toolName, input]
  )
  switch (request.toolName) {
    case 'Shell':
    case 'Bash':
    case 'PowerShell':
      return (
        <>
          {str(input.description) ? <p className="perm__desc">{str(input.description)}</p> : null}
          <pre className="perm__code">{str(input.command)}</pre>
        </>
      )
    case 'Edit':
      return (
        <>
          <p className="perm__path">{displayPath(str(input.file_path), cwd)}</p>
          <DiffView hunks={editHunks} maxHeight={260} />
        </>
      )
    case 'Write':
      return (
        <>
          <p className="perm__path">{displayPath(str(input.file_path), cwd)}</p>
          <pre className="perm__code">{firstLines(str(input.content), 20)}</pre>
        </>
      )
    case 'Read':
      return <p className="perm__path">{displayPath(str(input.file_path), cwd)}</p>
    case 'MakeDirectory':
      return <p className="perm__path">{displayPath(str(input.dir_path || input.path), cwd)}</p>
    case 'WebFetch':
      return (
        <>
          <pre className="perm__code">{str(input.url)}</pre>
          {str(input.prompt) ? <p className="perm__desc">{str(input.prompt)}</p> : null}
        </>
      )
    case 'WebSearch':
      return <pre className="perm__code">{str(input.query)}</pre>
    default:
      return Object.keys(input).length > 0 ? <pre className="perm__code">{JSON.stringify(input, null, 2)}</pre> : null
  }
}

function RiskFlags({ input }: { input: Record<string, unknown> }) {
  const flags: string[] = []
  if (input.replace_all === true) flags.push('Replaces every occurrence in the file, not only the one shown.')
  if (input.dangerouslyDisableSandbox === true) flags.push('Runs outside the sandbox.')
  if (input.run_in_background === true) flags.push('Keeps running in the background after it starts.')
  if (flags.length === 0) return null
  return (
    <ul className="perm__flags">
      {flags.map((flag) => (
        <li key={flag}>
          <TriangleExclamationPoint size={13} />
          {flag}
        </li>
      ))}
    </ul>
  )
}

function ToolApproval({ sessionId, request }: { sessionId: string; request: PermissionRequest }) {
  const cwd = useApp((state) => state.sessions[sessionId]?.cwd ?? '')
  const [decide, busy] = useDecide(sessionId, request.requestId)
  const [note, setNote] = useState('')
  const hints = describeSuggestions(request.suggestions)

  const allowOnce = (): Promise<void> => decide({ behavior: 'allow', scope: 'once' })
  const deny = (): Promise<void> => decide({ behavior: 'deny', ...(note.trim() ? { message: note.trim() } : {}) })
  const allowOnceRef = useRef(allowOnce)
  allowOnceRef.current = allowOnce

  useEffect(() => {
    if (request.defaultToNo) return
    const shownAt = performance.now()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return
      if (event.repeat || performance.now() - shownAt < 400) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable)) return
      event.preventDefault()
      void allowOnceRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [request.defaultToNo])

  return (
    <>
      <div className="perm__head">
        <ShieldAlert size={16} className="perm__icon" />
        <div className="perm__title">
          <strong>{request.title ?? permissionHeadline(request.toolName)}</strong>
          {request.description ? <span className="perm__sub">{request.description}</span> : null}
        </div>
        {request.actor ? <span className="badge badge--accent">{request.actor}</span> : null}
      </div>
      {request.decisionReason ? <p className="perm__reason">{request.decisionReason}</p> : null}
      {request.blockedPath ? (
        <p className="perm__reason">
          Outside the allowed folders: <span className="mono">{request.blockedPath}</span>
        </p>
      ) : null}
      <RiskFlags input={request.input} />
      <div className="perm__preview selectable">
        <ToolPreview request={request} cwd={cwd} />
      </div>
      <input
        className="input perm__note"
        placeholder="Tell the agent what to do instead (optional, sent with Deny)"
        value={note}
        onChange={(event) => setNote(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault()
            void deny()
          }
        }}
      />
      <div className="perm__actions">
        <Button
          variant={request.defaultToNo ? 'primary' : 'default'}
          data-testid="permission-deny"
          disabled={busy}
          onClick={() => void deny()}
        >
          Deny
        </Button>
        <span className="grow" />
        {request.canAlwaysAllow && hints.sessionHint ? (
          <Button
            data-testid="permission-session"
            disabled={busy}
            title={hints.sessionHint}
            onClick={() => void decide({ behavior: 'allow', scope: 'session' })}
          >
            Allow session
          </Button>
        ) : null}
        {request.canAlwaysAllow ? (
          <Button
            data-testid="permission-always"
            disabled={busy}
            title={hints.projectHint ?? hints.sessionHint ?? undefined}
            onClick={() => void decide({ behavior: 'allow', scope: 'project' })}
          >
            Always allow
          </Button>
        ) : null}
        <Button
          variant={request.defaultToNo ? 'default' : 'primary'}
          data-testid="permission-allow"
          disabled={busy}
          onClick={() => void allowOnce()}
        >
          Allow once
          {!request.defaultToNo ? <span className="kbd perm__kbd">Ctrl+Enter</span> : null}
        </Button>
      </div>
      {request.canAlwaysAllow && (hints.projectHint || hints.sessionHint) ? (
        <p className="perm__covers">{hints.projectHint ?? hints.sessionHint}</p>
      ) : null}
    </>
  )
}

// ---------------------------------------------------------------- questions

interface ParsedQuestion {
  question: string
  header: string
  multiSelect: boolean
  options: { label: string; description: string }[]
}

function parseQuestions(raw: unknown): ParsedQuestion[] {
  if (!Array.isArray(raw)) return []
  const parsed: ParsedQuestion[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const value = entry as Record<string, unknown>
    const question = str(value.question)
    if (!question) continue
    const options = Array.isArray(value.options)
      ? value.options.flatMap((option) => {
          if (!option || typeof option !== 'object') return []
          const label = str((option as Record<string, unknown>).label)
          return label ? [{ label, description: str((option as Record<string, unknown>).description) }] : []
        })
      : []
    parsed.push({ question, header: str(value.header), multiSelect: value.multiSelect === true, options })
  }
  return parsed
}

function QuestionCard({ sessionId, request }: { sessionId: string; request: PermissionRequest }) {
  const questions = useMemo(() => parseQuestions(request.input.questions), [request])
  const [decide, busy] = useDecide(sessionId, request.requestId)
  const [picked, setPicked] = useState<string[][]>(() => questions.map(() => []))
  const [other, setOther] = useState<string[]>(() => questions.map(() => ''))

  const answers = questions.map((question, index) => {
    const typed = (other[index] ?? '').trim()
    const chosen = picked[index] ?? []
    if (question.multiSelect) return [...chosen, ...(typed ? [typed] : [])].join(', ')
    return typed || chosen[0] || ''
  })
  const ready = questions.length > 0 && answers.every((answer) => answer.length > 0)

  const choose = (index: number, label: string): void => {
    const multi = questions[index].multiSelect
    setPicked((previous) =>
      previous.map((list, i) => {
        if (i !== index) return list
        if (!multi) return [label]
        return list.includes(label) ? list.filter((entry) => entry !== label) : [...list, label]
      })
    )
    if (!multi) setOther((previous) => previous.map((value, i) => (i === index ? '' : value)))
  }

  const type = (index: number, value: string): void => {
    setOther((previous) => previous.map((entry, i) => (i === index ? value : entry)))
    if (!questions[index].multiSelect && value.trim()) {
      setPicked((previous) => previous.map((list, i) => (i === index ? [] : list)))
    }
  }

  const submit = (): void => {
    if (!ready) return
    void decide({
      behavior: 'allow',
      scope: 'once',
      updatedInput: {
        questions: request.input.questions,
        answers: Object.fromEntries(questions.map((question, index) => [question.question, answers[index]]))
      }
    })
  }

  const skip = (): void => void decide({ behavior: 'deny', message: 'The user skipped the question.' })

  return (
    <>
      <div className="perm__head">
        <MessageCircleQuestionMark size={16} className="perm__icon perm__icon--question" />
        <div className="perm__title">
          <strong>{questions.length > 1 ? 'The agent has some questions' : 'The agent has a question'}</strong>
        </div>
        {request.actor ? <span className="badge badge--accent">{request.actor}</span> : null}
      </div>
      {questions.length === 0 ? (
        <p className="perm__reason">The agent sent a question this app could not read. Skip it and reply in the chat instead.</p>
      ) : (
        <div className="perm-q">
          {questions.map((question, index) => (
            <fieldset key={index} className="perm-q__group">
              <legend className="perm-q__legend">
                {question.header ? <span className="badge badge--accent">{question.header}</span> : null}
                <span>{question.question}</span>
              </legend>
              <div className="perm-q__options" role={question.multiSelect ? 'group' : 'radiogroup'}>
                {question.options.map((option) => {
                  const selected = (picked[index] ?? []).includes(option.label)
                  return (
                    <button
                      key={option.label}
                      type="button"
                      role={question.multiSelect ? 'checkbox' : 'radio'}
                      aria-checked={selected}
                      className={selected ? 'perm-q__option is-selected' : 'perm-q__option'}
                      data-testid="question-option"
                      data-label={option.label}
                      disabled={busy}
                      onClick={() => choose(index, option.label)}
                    >
                      <span className="perm-q__marker" aria-hidden="true" />
                      <span className="perm-q__text">
                        <span className="perm-q__label">{option.label}</span>
                        {option.description ? <span className="perm-q__desc">{option.description}</span> : null}
                      </span>
                    </button>
                  )
                })}
                <input
                  className="input perm-q__other"
                  placeholder="Other answer"
                  value={other[index] ?? ''}
                  disabled={busy}
                  onChange={(event) => type(index, event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                      event.preventDefault()
                      submit()
                    }
                  }}
                />
              </div>
            </fieldset>
          ))}
        </div>
      )}
      <div className="perm__actions">
        <Button disabled={busy} onClick={skip}>
          Skip
        </Button>
        <span className="grow" />
        <Button variant="primary" data-testid="question-submit" disabled={!ready || busy} onClick={submit}>
          Send {questions.length > 1 ? 'answers' : 'answer'}
        </Button>
      </div>
    </>
  )
}

// ---------------------------------------------------------------- plan review

function PlanCard({ sessionId, request }: { sessionId: string; request: PermissionRequest }) {
  const [decide, busy] = useDecide(sessionId, request.requestId)
  const [feedback, setFeedback] = useState('')
  const plan = typeof request.input.plan === 'string' ? request.input.plan : null

  return (
    <>
      <div className="perm__head">
        <ClipboardList size={16} className="perm__icon perm__icon--plan" />
        <div className="perm__title">
          <strong>Review the plan</strong>
          <span className="perm__sub">Nothing has been changed yet. Approve to let the agent start.</span>
        </div>
      </div>
      {plan ? (
        <div className="perm-plan">
          <Markdown text={plan} />
        </div>
      ) : (
        <p className="perm__reason">The plan is in the conversation above.</p>
      )}
      <textarea
        className="textarea perm__feedback"
        placeholder="What should change in the plan? (sent with Keep planning)"
        value={feedback}
        rows={2}
        onChange={(event) => setFeedback(event.target.value)}
      />
      <div className="perm__actions">
        <Button
          data-testid="plan-reject"
          disabled={busy}
          onClick={() => void decide({ behavior: 'deny', message: feedback.trim() || 'The user wants changes to the plan.' })}
        >
          Keep planning
        </Button>
        <span className="grow" />
        <Button
          data-testid="plan-approve-ask"
          disabled={busy}
          onClick={() => void decide({ behavior: 'allow', scope: 'once', setMode: 'default' })}
        >
          Approve, ask before each edit
        </Button>
        <Button
          variant="primary"
          data-testid="plan-approve-auto"
          disabled={busy}
          onClick={() => void decide({ behavior: 'allow', scope: 'once', setMode: 'acceptEdits' })}
        >
          Approve and auto-accept edits
        </Button>
      </div>
    </>
  )
}

// ---------------------------------------------------------------- dock

export function PermissionDock({ sessionId }: { sessionId: string }) {
  const permissions = useApp((state) => state.views[sessionId]?.permissions ?? EMPTY)
  if (permissions.length === 0) return null
  const request = permissions[0]
  return (
    <div className="perm-dock">
      <section className="perm card" data-testid="permission-card" aria-label="Waiting for your decision">
        {permissions.length > 1 ? <span className="perm__count">1 of {permissions.length}</span> : null}
        {request.agentId ? <span className="badge perm__agent">From a sub-agent</span> : null}
        {request.kind === 'question' ? (
          <QuestionCard key={request.requestId} sessionId={sessionId} request={request} />
        ) : request.kind === 'plan' ? (
          <PlanCard key={request.requestId} sessionId={sessionId} request={request} />
        ) : (
          <ToolApproval key={request.requestId} sessionId={sessionId} request={request} />
        )}
      </section>
    </div>
  )
}
