import {
  Archive,
  ArchiveArrowUp,
  Ellipsis,
  FolderOpen,
  GitFork,
  HelpCircle,
  KeyRound,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Settings,
  Trash,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SessionMeta } from '@shared/types'
import { invoke } from '../lib/api'
import { relativeTime } from '../lib/format'
import { folderName, useApp } from '../store/app'
import { Button, IconButton, Switch } from '../ui/Button'
import { Dialog } from '../ui/Dialog'
import { Menu } from '../ui/Menu'
import { BrandMark } from './BrandMark'
import './Sidebar.css'

function projectKey(session: SessionMeta): string {
  return session.worktree ? session.worktree.repoRoot : session.cwd
}

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}

function dotClass(session: SessionMeta, active: boolean): string {
  if (session.status === 'running') return 'dot dot--running'
  if (session.status === 'awaiting_input') return 'dot dot--waiting'
  if (session.status === 'error') return 'dot dot--error'
  if (session.unread && !active) return 'dot dot--unread'
  return 'dot'
}

const STATUS_TEXT: Record<SessionMeta['status'], string> = {
  idle: '',
  running: 'Working',
  awaiting_input: 'Waiting for you',
  error: 'Error'
}

function SessionRow({
  session,
  active,
  now,
  onDelete
}: {
  session: SessionMeta
  active: boolean
  now: number
  onDelete: (session: SessionMeta) => void
}) {
  const selectSession = useApp((state) => state.selectSession)
  const updateSession = useApp((state) => state.updateSession)
  const forkWorktree = useApp((state) => state.forkWorktree)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const settled = useRef(true)

  useEffect(() => {
    if (editing) {
      input.current?.focus()
      input.current?.select()
    }
  }, [editing])

  const beginRename = (): void => {
    setDraft(session.title)
    settled.current = false
    setEditing(true)
  }
  const finishRename = (save: boolean): void => {
    if (settled.current) return
    settled.current = true
    setEditing(false)
    const title = draft.trim()
    if (save && title && title !== session.title) void updateSession(session.id, { title })
  }

  const statusText = STATUS_TEXT[session.status]
  return (
    <div
      className={active ? 'sb-row is-active' : 'sb-row'}
      role="button"
      tabIndex={0}
      aria-current={active ? 'page' : undefined}
      data-testid="sidebar-session"
      data-session-id={session.id}
      title={`${session.title}${statusText ? ` — ${statusText}` : ''}`}
      onClick={() => {
        if (!editing) void selectSession(session.id)
      }}
      onKeyDown={(event) => {
        if (editing || event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          void selectSession(session.id)
        } else if (event.key === 'F2') {
          event.preventDefault()
          beginRename()
        }
      }}
    >
      <span className={dotClass(session, active)} aria-hidden="true" />
      {editing ? (
        <input
          ref={input}
          className="input sb-row__input"
          value={draft}
          maxLength={120}
          aria-label="Session name"
          onClick={(event) => event.stopPropagation()}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              finishRename(true)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              finishRename(false)
            }
          }}
          onBlur={() => finishRename(true)}
        />
      ) : (
        <span className="sb-row__title truncate">{session.title}</span>
      )}
      {!editing && session.worktree ? (
        <span className="sb-row__wt" title={`Isolated worktree: ${session.worktree.branch}`}>
          <GitFork size={11} />
        </span>
      ) : null}
      {!editing ? (
        <span className="sb-row__time" aria-label={`Updated ${relativeTime(session.updatedAt, now)} ago`}>
          {relativeTime(session.updatedAt, now)}
        </span>
      ) : null}
      {!editing ? (
        <span
          className="sb-row__more"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Menu
            align="right"
            width={220}
            trigger={(props) => (
              <IconButton label="Session actions" size="sm" {...props}>
                <Ellipsis size={14} />
              </IconButton>
            )}
            items={[
              { id: 'rename', label: 'Rename', icon: <Pencil size={14} />, onSelect: beginRename },
              {
                id: 'pin',
                label: session.pinned ? 'Unpin' : 'Pin to top',
                icon: session.pinned ? <PinOff size={14} /> : <Pin size={14} />,
                onSelect: () => void updateSession(session.id, { pinned: !session.pinned })
              },
              {
                id: 'archive',
                label: session.archived ? 'Unarchive' : 'Archive',
                icon: session.archived ? <ArchiveArrowUp size={14} /> : <Archive size={14} />,
                onSelect: () => void updateSession(session.id, { archived: !session.archived })
              },
              {
                id: 'fork-worktree',
                label: 'Fork in worktree',
                hint: 'Parallel isolated branch',
                icon: <GitFork size={14} />,
                onSelect: () => void forkWorktree(session.id)
              },
              {
                id: 'reveal',
                label: 'Show in file manager',
                icon: <FolderOpen size={14} />,
                onSelect: () => void invoke('app.revealPath', session.id, '.').catch(() => {})
              },
              { separator: true },
              { id: 'delete', label: 'Delete', icon: <Trash size={14} />, danger: true, onSelect: () => onDelete(session) }
            ]}
          />
        </span>
      ) : null}
    </div>
  )
}

interface Group {
  key: string
  label: string
  sessions: SessionMeta[]
}

export function Sidebar() {
  const sessions = useApp((state) => state.sessions)
  const activeId = useApp((state) => state.activeId)
  const auth = useApp((state) => state.auth)
  const mockEngine = useApp((state) => state.info?.mockEngine ?? false)
  const setUi = useApp((state) => state.setUi)
  const openSettings = useApp((state) => state.openSettings)
  const openGuide = useApp((state) => state.openGuide)
  const deleteSession = useApp((state) => state.deleteSession)
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [deleting, setDeleting] = useState<SessionMeta | null>(null)
  const now = useNow(60_000)

  const { pinned, groups, archivedCount, total } = useMemo(() => {
    const all = Object.values(sessions)
    const needle = query.trim().toLowerCase()
    const visible = all.filter(
      (session) =>
        (showArchived || !session.archived) &&
        (!needle || session.title.toLowerCase().includes(needle) || projectKey(session).toLowerCase().includes(needle))
    )
    const byRecent = (a: SessionMeta, b: SessionMeta): number => b.updatedAt - a.updatedAt
    const byProject = new Map<string, SessionMeta[]>()
    for (const session of visible) {
      if (session.pinned) continue
      const key = projectKey(session)
      const list = byProject.get(key)
      if (list) list.push(session)
      else byProject.set(key, [session])
    }
    const grouped: Group[] = [...byProject.entries()]
      .map(([key, list]) => ({ key, label: folderName(key), sessions: list.sort(byRecent) }))
      .sort((a, b) => b.sessions[0].updatedAt - a.sessions[0].updatedAt)
    return {
      pinned: visible.filter((session) => session.pinned).sort(byRecent),
      groups: grouped,
      archivedCount: all.filter((session) => session.archived).length,
      total: visible.length
    }
  }, [sessions, query, showArchived])

  const closeDelete = useCallback(() => setDeleting(null), [])
  const confirmDelete = async (): Promise<void> => {
    if (!deleting) return
    const id = deleting.id
    setDeleting(null)
    await deleteSession(id)
  }

  const needsKey = auth?.source === 'none' && !mockEngine

  return (
    <nav className="sidebar" aria-label="Sessions">
      <div className="sidebar__top">
        <div className="sidebar__brand">
          <BrandMark size={20} />
          <span>DRE Code</span>
        </div>
        <Button variant="primary" className="sidebar__new" data-testid="new-session-button" onClick={() => setUi({ newSessionOpen: true })}>
          <Plus size={15} />
          New session
          <span className="sidebar__shortcut">Ctrl+N</span>
        </Button>
        <label className="sidebar__search">
          <Search size={14} aria-hidden="true" />
          <input
            className="sidebar__search-input"
            placeholder="Search sessions"
            value={query}
            aria-label="Search sessions"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query) {
                event.stopPropagation()
                setQuery('')
              }
            }}
          />
          {query ? (
            <IconButton label="Clear search" size="sm" onClick={() => setQuery('')}>
              <X size={12} />
            </IconButton>
          ) : null}
        </label>
      </div>

      <div className="sidebar__list">
        {total === 0 ? (
          <p className="sidebar__empty">{query ? 'No sessions match.' : 'No sessions yet. Start one with New session.'}</p>
        ) : null}
        {pinned.length > 0 ? (
          <section className="sidebar__group">
            <h3 className="sidebar__group-title">Pinned</h3>
            {pinned.map((session) => (
              <SessionRow key={session.id} session={session} active={session.id === activeId} now={now} onDelete={setDeleting} />
            ))}
          </section>
        ) : null}
        {groups.map((group) => (
          <section key={group.key} className="sidebar__group">
            <h3 className="sidebar__group-title" title={group.key}>
              {group.label}
            </h3>
            {group.sessions.map((session) => (
              <SessionRow key={session.id} session={session} active={session.id === activeId} now={now} onDelete={setDeleting} />
            ))}
          </section>
        ))}
        {archivedCount > 0 ? (
          <div className="sidebar__archived">
            <Switch checked={showArchived} onChange={setShowArchived} label="Show archived sessions" />
            <span>Show archived ({archivedCount})</span>
          </div>
        ) : null}
      </div>

      <div className="sidebar__footer">
        {needsKey ? (
          <button type="button" className="sidebar__cred sidebar__cred--warn" onClick={() => openSettings('account')}>
            <KeyRound size={14} />
            Add an API key
          </button>
        ) : (
          <span className="sidebar__cred truncate" title={mockEngine ? undefined : auth?.detail}>
            {mockEngine ? 'Scripted demo engine, no credentials used' : (auth?.detail ?? '')}
          </span>
        )}
        {mockEngine ? <span className="badge badge--accent">Demo</span> : null}
        <IconButton label="DRE Code Guide" title="Open DRE Code Guide" data-testid="open-guide" onClick={() => openGuide()}>
          <HelpCircle size={16} />
        </IconButton>
        <IconButton label="Settings" title="Settings (Ctrl+,)" data-testid="open-settings" onClick={() => openSettings()}>
          <Settings size={16} />
        </IconButton>
      </div>

      <Dialog
        open={deleting !== null}
        onClose={closeDelete}
        title="Delete this session?"
        footer={
          <>
            <Button onClick={closeDelete}>Cancel</Button>
            <Button variant="danger" onClick={() => void confirmDelete()}>
              Delete session
            </Button>
          </>
        }
      >
        <p className="sidebar__dialog-text">
          <strong>{deleting?.title}</strong> and its conversation history will be removed from DRE Code. Files in the
          project folder are not touched.
        </p>
        {deleting?.worktree ? (
          <p className="sidebar__dialog-text muted">
            Its worktree is removed as well if it has no uncommitted changes. Otherwise it stays in place on the branch{' '}
            {deleting.worktree.branch}.
          </p>
        ) : null}
      </Dialog>
    </nav>
  )
}
