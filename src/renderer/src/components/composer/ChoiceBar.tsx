import { Check, ListTodo, Send, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { extractChoicesFromAssistantText } from '@shared/choices'
import { useApp, useSession } from '../../store/app'
import { Button, IconButton } from '../../ui/Button'
import './ChoiceBar.css'

export function ChoiceBar({ sessionId }: { sessionId: string }) {
  const session = useSession(sessionId)
  const items = useApp((state) => state.views[sessionId]?.transcript.items ?? [])
  const hasPendingPermission = useApp((state) => (state.views[sessionId]?.permissions.length ?? 0) > 0)
  const send = useApp((state) => state.send)

  const [dismissedMsgId, setDismissedMsgId] = useState<string | null>(null)
  const [selectedKeys, setSelectedKeys] = useState<Record<string, string[]>>({})
  const [customNote, setCustomNote] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const detected = useMemo(() => {
    if (!session || session.status !== 'idle' || hasPendingPermission) return null
    // Find the last user or assistant text item so we only inspect the latest assistant turn.
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i]
      if (item.kind === 'user') return null
      if (item.kind === 'text' && !item.streaming && item.text.trim()) {
        const parsed = extractChoicesFromAssistantText(item.text)
        if (!parsed) return null
        return { messageId: item.id, ...parsed }
      }
    }
    return null
  }, [session, hasPendingPermission, items])

  if (!detected || dismissedMsgId === detected.messageId) return null

  const picked = selectedKeys[detected.messageId] ?? []
  const toggleOption = (key: string): void => {
    setSelectedKeys((prev) => {
      const cur = prev[detected.messageId] ?? []
      const next = cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key]
      return { ...prev, [detected.messageId]: next }
    })
  }

  const selectAll = (): void => {
    setSelectedKeys((prev) => ({
      ...prev,
      [detected.messageId]:
        picked.length === detected.options.length ? [] : detected.options.map((o) => o.key)
    }))
  }

  const submitChoices = async (overrideKeys?: string[]): Promise<void> => {
    if (submitting) return
    const activeKeys = overrideKeys ?? picked
    const chosen = detected.options.filter((opt) => activeKeys.includes(opt.key))
    const extra = customNote.trim()
    if (chosen.length === 0 && !extra) return

    const parts: string[] = []
    if (chosen.length === 1) {
      parts.push(`Let's go with option ${chosen[0].key}: ${chosen[0].label}.`)
    } else if (chosen.length > 1) {
      parts.push(
        `Let's implement these selected options:\n${chosen.map((c) => `- ${c.key}. ${c.label}`).join('\n')}`
      )
    }
    if (extra) parts.push(extra)

    setSubmitting(true)
    const ok = await send(sessionId, { text: parts.join('\n\n') })
    setSubmitting(false)
    if (ok) {
      setCustomNote('')
      setDismissedMsgId(detected.messageId)
    }
  }

  return (
    <div className="choice-dock">
      <section className="choice-card card" data-testid="choice-bar" aria-label="Choose options">
        <div className="choice-card__head">
          <ListTodo size={15} className="choice-card__icon" />
          <span className="choice-card__title truncate">{detected.question}</span>
          <button type="button" className="choice-card__all" onClick={selectAll}>
            {picked.length === detected.options.length ? 'Clear all' : 'Select all'}
          </button>
          <IconButton label="Dismiss choices" size="sm" onClick={() => setDismissedMsgId(detected.messageId)}>
            <X size={13} />
          </IconButton>
        </div>

        <div className="choice-card__list">
          {detected.options.map((opt) => {
            const active = picked.includes(opt.key)
            return (
              <button
                key={opt.key}
                type="button"
                className={active ? 'choice-opt is-selected' : 'choice-opt'}
                aria-pressed={active}
                onClick={() => toggleOption(opt.key)}
                onDoubleClick={() => void submitChoices([opt.key])}
                title="Click to select (or double-click to run immediately)"
              >
                <span className={active ? 'choice-opt__check is-checked' : 'choice-opt__check'}>
                  {active ? <Check size={11} /> : opt.key}
                </span>
                <span className="choice-opt__body">
                  <span className="choice-opt__label">{opt.label}</span>
                  {opt.description ? <span className="choice-opt__desc">{opt.description}</span> : null}
                </span>
              </button>
            )
          })}
        </div>

        <div className="choice-card__foot">
          <input
            className="input choice-card__note"
            placeholder="Add extra details or custom choice (optional)…"
            value={customNote}
            onChange={(event) => setCustomNote(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault()
                void submitChoices()
              }
            }}
          />
          <Button
            variant="primary"
            size="sm"
            disabled={(picked.length === 0 && !customNote.trim()) || submitting}
            onClick={() => void submitChoices()}
          >
            <Send size={13} />
            {picked.length > 1 ? `Run ${picked.length} selected` : 'Run choice'}
          </Button>
        </div>
      </section>
    </div>
  )
}
