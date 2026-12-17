import { BookMarked, Copy, Pencil, Plus, RotateCcw, Send, Sparkles, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { DEFAULT_PROMPT_TEMPLATES } from '@shared/types'
import {
  filterPromptTemplates,
  mergeTemplateIntoDraft,
  promptTemplateCategories,
  upsertPromptTemplate
} from '../lib/prompt-templates'
import { useApp } from '../store/app'
import { Button } from '../ui/Button'
import { Dialog } from '../ui/Dialog'
import './PromptLibraryDialog.css'

const SUGGESTED_CATEGORIES = ['General', 'Security', 'Design', 'Testing', 'Research', 'Quality']

export function PromptLibraryDialog() {
  const open = useApp((state) => state.ui.promptLibraryOpen)
  const templates = useApp((state) => state.settings.promptTemplates)
  const activeId = useApp((state) => state.activeId)
  const activeSession = useApp((state) => (state.activeId ? state.sessions[state.activeId] ?? null : null))
  const activeDraft = useApp((state) => (state.activeId ? state.drafts[state.activeId] ?? '' : ''))
  const setUi = useApp((state) => state.setUi)
  const setDraft = useApp((state) => state.setDraft)
  const send = useApp((state) => state.send)
  const updateSettings = useApp((state) => state.updateSettings)
  const toast = useApp((state) => state.toast)

  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('All')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [editId, setEditId] = useState<string | undefined>(undefined)
  const [editTitle, setEditTitle] = useState('')
  const [editCategory, setEditCategory] = useState('General')
  const [editPrompt, setEditPrompt] = useState('')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const close = useCallback(() => setUi({ promptLibraryOpen: false }), [setUi])

  useEffect(() => {
    if (!open) {
      setEditing(false)
      setConfirmDeleteId(null)
    }
  }, [open])

  const categories = useMemo(() => promptTemplateCategories(templates), [templates])
  const filtered = useMemo(() => filterPromptTemplates(templates, query, category), [templates, query, category])
  const selected = useMemo(
    () => filtered.find((t) => t.id === selectedId) ?? filtered[0] ?? templates[0] ?? null,
    [filtered, selectedId, templates]
  )

  const startCreate = (prefillPrompt = ''): void => {
    setEditId(undefined)
    setEditTitle('')
    setEditCategory(category !== 'All' ? category : 'General')
    setEditPrompt(prefillPrompt)
    setEditing(true)
    setConfirmDeleteId(null)
  }

  const startEdit = (tpl: NonNullable<typeof selected>): void => {
    setEditId(tpl.id)
    setEditTitle(tpl.title)
    setEditCategory(tpl.category)
    setEditPrompt(tpl.prompt)
    setEditing(true)
    setConfirmDeleteId(null)
  }

  const saveTemplate = async (): Promise<void> => {
    if (!editTitle.trim() || !editPrompt.trim()) {
      toast('Enter both a template title and prompt.', 'error')
      return
    }
    const { templates: next, saved } = upsertPromptTemplate(templates, {
      id: editId,
      title: editTitle,
      category: editCategory,
      prompt: editPrompt
    })
    await updateSettings({ promptTemplates: next })
    setSelectedId(saved.id)
    setCategory('All')
    setEditing(false)
    toast(editId ? `Updated "${saved.title}"` : `Saved "${saved.title}"`)
  }

  const duplicateTemplate = async (tpl: NonNullable<typeof selected>): Promise<void> => {
    const { templates: next, saved } = upsertPromptTemplate(templates, {
      title: `${tpl.title} (Copy)`,
      category: tpl.category,
      prompt: tpl.prompt
    })
    await updateSettings({ promptTemplates: next })
    setSelectedId(saved.id)
    toast(`Duplicated "${tpl.title}"`)
  }

  const deleteTemplate = async (id: string): Promise<void> => {
    if (confirmDeleteId !== id) {
      setConfirmDeleteId(id)
      return
    }
    setConfirmDeleteId(null)
    const next = templates.filter((t) => t.id !== id)
    await updateSettings({ promptTemplates: next })
    if (selectedId === id) setSelectedId(next[0]?.id ?? null)
    toast('Deleted prompt template.')
  }

  const restoreStarters = async (): Promise<void> => {
    const existingIds = new Set(templates.map((t) => t.id))
    const missing = DEFAULT_PROMPT_TEMPLATES.filter((t) => !existingIds.has(t.id))
    if (missing.length === 0) {
      toast('All starter templates are already in your library.')
      return
    }
    await updateSettings({ promptTemplates: [...templates, ...missing] })
    toast(`Restored ${missing.length} starter template${missing.length === 1 ? '' : 's'}.`)
  }

  const insertIntoComposer = (tpl: NonNullable<typeof selected>): void => {
    if (!activeId) {
      toast('Open or create a session first to insert a template.', 'error')
      return
    }
    setDraft(activeId, mergeTemplateIntoDraft(activeDraft, tpl.prompt))
    setUi({ promptLibraryOpen: false, focusComposerTick: useApp.getState().ui.focusComposerTick + 1 })
    toast(`Inserted "${tpl.title}" into composer.`)
  }

  const sendNow = async (tpl: NonNullable<typeof selected>): Promise<void> => {
    if (!activeId || !activeSession) return
    if (activeSession.status === 'running' || activeSession.status === 'awaiting_input') {
      insertIntoComposer(tpl)
      return
    }
    close()
    const ok = await send(activeId, { text: tpl.prompt })
    if (ok) toast(`Sent "${tpl.title}".`)
  }

  if (!open) return null

  const sessionBusy = activeSession?.status === 'running' || activeSession?.status === 'awaiting_input'

  return (
    <Dialog
      open={open}
      onClose={close}
      title="Prompt Library"
      width={860}
      footer={
        <Button variant="primary" onClick={close}>
          Done
        </Button>
      }
    >
      <div className="plib" data-testid="prompt-library-dialog">
        <aside className="plib__left">
          <input
            className="input plib__search"
            placeholder="Search templates…"
            aria-label="Search prompt templates"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />

          <div className="plib__cats" role="tablist" aria-label="Template categories">
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                role="tab"
                aria-selected={category === cat}
                className={category === cat ? 'plib__cat is-active' : 'plib__cat'}
                onClick={() => setCategory(cat)}
              >
                {cat}
              </button>
            ))}
          </div>

          <div className="plib__list">
            {filtered.length === 0 ? (
              <p className="muted" style={{ fontSize: 12, padding: '8px 4px', margin: 0 }}>
                No matching templates.
              </p>
            ) : (
              filtered.map((tpl) => {
                const isSelected = !editing && selected?.id === tpl.id
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    className={isSelected ? 'plib__item is-active' : 'plib__item'}
                    onClick={() => {
                      setEditing(false)
                      setConfirmDeleteId(null)
                      setSelectedId(tpl.id)
                    }}
                  >
                    <span className="plib__item-title truncate">{tpl.title}</span>
                    <span className="plib__item-cat">{tpl.category}</span>
                  </button>
                )
              })
            )}
          </div>

          <div className="plib__left-actions">
            <Button
              size="sm"
              variant="primary"
              data-testid="prompt-library-new"
              onClick={() => startCreate('')}
            >
              <Plus size={13} />
              New template
            </Button>
            {activeDraft.trim() ? (
              <Button size="sm" onClick={() => startCreate(activeDraft.trim())}>
                <Sparkles size={13} />
                Save draft
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" title="Restore built-in starter templates" onClick={() => void restoreStarters()}>
              <RotateCcw size={12} />
            </Button>
          </div>
        </aside>

        <section className="plib__right">
          {editing ? (
            <div className="plib__editor">
              <div className="field">
                <label className="field__label" htmlFor="plib-title-input">
                  Title
                </label>
                <input
                  id="plib-title-input"
                  className="input"
                  data-testid="prompt-library-title"
                  placeholder="e.g. Audit & Harden Security"
                  maxLength={100}
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                />
              </div>

              <div className="field">
                <label className="field__label" htmlFor="plib-cat-input">
                  Category
                </label>
                <div className="plib__cat-row">
                  <input
                    id="plib-cat-input"
                    className="input"
                    placeholder="General"
                    maxLength={40}
                    value={editCategory}
                    onChange={(e) => setEditCategory(e.target.value)}
                  />
                  <div className="plib__cat-pills">
                    {SUGGESTED_CATEGORIES.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className={editCategory === c ? 'plib__cat is-active' : 'plib__cat'}
                        onClick={() => setEditCategory(c)}
                      >
                        {c}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="field plib__prompt-field">
                <label className="field__label" htmlFor="plib-prompt-input">
                  Prompt
                </label>
                <textarea
                  id="plib-prompt-input"
                  className="textarea plib__textarea"
                  data-testid="prompt-library-body"
                  placeholder="Write your reusable prompt instructions…"
                  value={editPrompt}
                  onChange={(e) => setEditPrompt(e.target.value)}
                />
              </div>

              <div className="plib__editor-actions">
                <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                  Cancel
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  data-testid="prompt-library-save"
                  disabled={!editTitle.trim() || !editPrompt.trim()}
                  onClick={() => void saveTemplate()}
                >
                  Save template
                </Button>
              </div>
            </div>
          ) : selected ? (
            <div className="plib__detail">
              <div className="plib__detail-head">
                <div>
                  <h3 className="plib__detail-title">{selected.title}</h3>
                  <span className="badge">{selected.category}</span>
                </div>
                <div className="plib__detail-tools">
                  <Button size="sm" variant="ghost" onClick={() => startEdit(selected)}>
                    <Pencil size={12} />
                    Edit
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void duplicateTemplate(selected)}>
                    <Copy size={12} />
                    Duplicate
                  </Button>
                  <Button
                    size="sm"
                    variant={confirmDeleteId === selected.id ? 'danger' : 'ghost'}
                    onClick={() => void deleteTemplate(selected.id)}
                  >
                    <Trash2 size={12} />
                    {confirmDeleteId === selected.id ? 'Sure?' : 'Delete'}
                  </Button>
                </div>
              </div>

              <pre className="plib__preview selectable">{selected.prompt}</pre>

              <div className="plib__detail-foot">
                <Button
                  size="sm"
                  variant="primary"
                  data-testid="prompt-library-insert"
                  disabled={!activeId}
                  onClick={() => insertIntoComposer(selected)}
                >
                  <BookMarked size={13} />
                  Insert into composer
                </Button>
                <Button
                  size="sm"
                  disabled={!activeId || sessionBusy}
                  title={sessionBusy ? 'Wait for the active turn to finish before sending directly' : 'Send immediately'}
                  onClick={() => void sendNow(selected)}
                >
                  <Send size={13} />
                  Send now
                </Button>
              </div>
            </div>
          ) : (
            <div className="plib__empty">
              <BookMarked size={26} />
              <p>Create your first reusable prompt template to launch common workflows in one click.</p>
              <Button size="sm" variant="primary" onClick={() => startCreate('')}>
                <Plus size={13} />
                New template
              </Button>
            </div>
          )}
        </section>
      </div>
    </Dialog>
  )
}
