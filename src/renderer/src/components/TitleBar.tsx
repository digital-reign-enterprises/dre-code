// The bar across the top of the window. It is the window's drag region; every
// interactive or hoverable child opts out with .no-drag.

import {
  ChevronDown,
  Eye,
  FileDiff,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  GitBranch,
  GitFork,
  HelpCircle,
  ListChecks,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  ScrollText,
  Search,
  SquareTerminal,
  Trash
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { AccentSetting, SessionMeta } from '@shared/types'
import { invoke } from '../lib/api'
import { folderName, useApp, useSession, type RightPaneId } from '../store/app'
import { IconButton } from '../ui/Button'
import { Menu, type MenuEntry } from '../ui/Menu'
import { BrandMark } from './BrandMark'
import './TitleBar.css'

/** Gap between the window edge and the first control. */
const EDGE_INSET = 6
/** Room for the window buttons macOS draws at the left of the bar. */
const MAC_BUTTONS_INSET = 78

interface PaneToggle {
  id: RightPaneId
  label: string
  /** Key combination after the platform modifier, when the pane has a shortcut. */
  keys: string | null
  icon: ReactNode
}

const PANES: readonly PaneToggle[] = [
  { id: 'preview', label: 'Preview', keys: null, icon: <Eye size={16} /> },
  { id: 'output', label: 'Output', keys: null, icon: <ScrollText size={16} /> },
  { id: 'changes', label: 'Changes', keys: 'Shift+D', icon: <FileDiff size={16} /> },
  { id: 'terminal', label: 'Terminal', keys: 'J', icon: <SquareTerminal size={16} /> },
  { id: 'files', label: 'Files', keys: null, icon: <FolderTree size={16} /> },
  { id: 'tasks', label: 'Tasks', keys: null, icon: <ListChecks size={16} /> }
]

const ACCENT_OPTIONS: readonly { id: AccentSetting; label: string; swatch: string }[] = [
  { id: 'mint', label: 'DRE Green', swatch: '#35e0a1' },
  { id: 'azure', label: 'Azure', swatch: '#4da3ff' },
  { id: 'violet', label: 'Violet', swatch: '#9d8cff' },
  { id: 'amber', label: 'Amber', swatch: '#f5b94a' },
  { id: 'rose', label: 'Rose', swatch: '#ff7aa2' }
]

function withShortcut(label: string, keys: string | null, mac: boolean): string {
  return keys ? `${label} (${mac ? 'Cmd' : 'Ctrl'}+${keys})` : label
}

function errorDetail(lastError: string | null): string {
  if (!lastError) return 'The last turn ended with an error.'
  if (lastError === 'missing_credentials') return 'No API credential is configured.'
  return lastError
}

function SessionTitle({ session }: { session: SessionMeta }) {
  const updateSession = useApp((state) => state.updateSession)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const group = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  // Enter, Escape and the blur that follows them must settle an edit only once.
  const settled = useRef(true)
  const refocus = useRef(false)

  useEffect(() => {
    if (editing) {
      input.current?.focus()
      input.current?.select()
    } else if (refocus.current) {
      refocus.current = false
      group.current?.querySelector<HTMLButtonElement>('button')?.focus()
    }
  }, [editing])

  const begin = (): void => {
    setDraft(session.title)
    settled.current = false
    setEditing(true)
  }

  const finish = (save: boolean, viaKeyboard: boolean): void => {
    if (settled.current) return
    settled.current = true
    refocus.current = viaKeyboard
    setEditing(false)
    const title = draft.trim()
    if (save && title && title !== session.title) void updateSession(session.id, { title })
  }

  return (
    <div ref={group} className="titlebar__title-group no-drag">
      {editing ? (
        <input
          ref={input}
          className="input titlebar__title-input"
          value={draft}
          maxLength={120}
          spellCheck={false}
          aria-label="Session name"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              finish(true, true)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              finish(false, true)
            }
          }}
          onBlur={() => finish(true, false)}
        />
      ) : (
        <>
          <span className="titlebar__title truncate" title={session.title} onDoubleClick={begin}>
            {session.title}
          </span>
          <IconButton label="Rename session" size="sm" className="titlebar__rename" onClick={begin}>
            <Pencil size={12} />
          </IconButton>
        </>
      )}
    </div>
  )
}

function StatusLabel({ session }: { session: SessionMeta }) {
  switch (session.status) {
    case 'running':
      return (
        <span className="badge badge--accent titlebar__status">
          <span className="dot dot--running" aria-hidden="true" />
          Working
        </span>
      )
    case 'awaiting_input':
      return (
        <span className="badge badge--warn titlebar__status">
          <span className="dot dot--waiting" aria-hidden="true" />
          Waiting for you
        </span>
      )
    case 'error':
      return (
        <span className="badge badge--danger titlebar__status no-drag" title={errorDetail(session.lastError)}>
          <span className="dot dot--error" aria-hidden="true" />
          Error
        </span>
      )
    default:
      return null
  }
}

export function TitleBar() {
  const platform = useApp((state) => state.info?.platform ?? '')
  const collapsed = useApp((state) => state.ui.sidebarCollapsed)
  const sidebarWidth = useApp((state) => state.ui.sidebarWidth)
  const rightPane = useApp((state) => state.ui.rightPane)
  const activeId = useApp((state) => state.activeId)
  const accent = useApp((state) => state.settings.accent)
  const processes = useApp((state) => state.processes)
  const browser = useApp((state) => state.browser)
  const mobile = useApp((state) => state.mobile)
  const setUi = useApp((state) => state.setUi)
  const openRightPane = useApp((state) => state.openRightPane)
  const openSettings = useApp((state) => state.openSettings)
  const openGuide = useApp((state) => state.openGuide)
  const forkWorktree = useApp((state) => state.forkWorktree)
  const updateSettings = useApp((state) => state.updateSettings)
  const updateSession = useApp((state) => state.updateSession)
  const toast = useApp((state) => state.toast)
  const session = useSession(activeId)

  const mac = platform === 'darwin'
  const inset = mac ? MAC_BUTTONS_INSET : EDGE_INSET
  // A worktree session runs in a generated folder; the project it belongs to is the useful name.
  const projectDir = session ? (session.worktree ? session.worktree.repoRoot : session.cwd) : ''
  const extraDirs = session?.additionalDirs ?? []
  const runningServers = session
    ? processes.filter((p) => p.sessionId === session.id && p.status === 'running')
    : []

  const attachFolder = async (): Promise<void> => {
    if (!session) return
    const picked = await invoke('app.pickDirectory').catch(() => null)
    if (!picked) return
    if (picked.toLowerCase() === session.cwd.toLowerCase() || extraDirs.some((d) => d.toLowerCase() === picked.toLowerCase())) {
      toast('That folder is already attached to this session.')
      return
    }
    await updateSession(session.id, { additionalDirs: [...extraDirs, picked] })
    setUi({ rightPane: 'files' })
    toast(`Added folder ${folderName(picked)}`)
  }

  const detachFolder = async (dir: string): Promise<void> => {
    if (!session) return
    await updateSession(
      session.id,
      { additionalDirs: extraDirs.filter((d) => d !== dir) }
    )
    toast(`Removed folder ${folderName(dir)}`)
  }

  const folderMenuItems: MenuEntry[] = session
    ? [
        { heading: 'Workspace folders' },
        {
          id: 'primary',
          label: `${folderName(projectDir)} (Primary)`,
          hint: projectDir,
          icon: <FolderOpen size={14} />,
          onSelect: () => void invoke('app.revealPath', session.id, '.').catch(() => {})
        },
        ...extraDirs.map((dir) => ({
          id: `extra-${dir}`,
          label: `Remove ${folderName(dir)}`,
          hint: dir,
          icon: <Trash size={14} />,
          danger: true,
          onSelect: () => void detachFolder(dir)
        })),
        { separator: true },
        {
          id: 'add-folder',
          label: 'Add another folder…',
          icon: <FolderPlus size={14} />,
          onSelect: () => void attachFolder()
        }
      ]
    : []

  return (
    <header className="titlebar" data-controls={mac ? 'left' : 'right'} style={{ paddingLeft: inset }}>
      {/* While the sidebar is open this block is as wide as it, so the session sits above the conversation. */}
      <div className="titlebar__left" style={collapsed ? undefined : { width: Math.max(0, sidebarWidth - inset) }}>
        <IconButton
          label={collapsed ? 'Show sidebar' : 'Hide sidebar'}
          title={withShortcut(collapsed ? 'Show sidebar' : 'Hide sidebar', 'B', mac)}
          aria-expanded={!collapsed}
          onClick={() => setUi({ sidebarCollapsed: !collapsed })}
        >
          {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
        </IconButton>
        {collapsed ? (
          <span className="titlebar__brand">
            <BrandMark size={18} />
            DRE Code
          </span>
        ) : null}
      </div>

      {session ? (
        <>
          {collapsed ? <span className="titlebar__divider" aria-hidden="true" /> : null}
          <div className="titlebar__session">
            <SessionTitle key={session.id} session={session} />
            <Menu
              width={320}
              items={folderMenuItems}
              trigger={(props) => (
                <button
                  type="button"
                  className="titlebar__folder titlebar__folder--btn no-drag"
                  data-testid="titlebar-folder-menu"
                  title={
                    extraDirs.length > 0
                      ? `${session.cwd}\n+ ${extraDirs.join('\n+ ')}`
                      : `${session.cwd} (Click to add more folders)`
                  }
                  {...props}
                >
                  <Folder size={13} aria-hidden="true" />
                  <span className="truncate">{folderName(projectDir)}</span>
                  {extraDirs.length > 0 ? <span className="badge">+{extraDirs.length}</span> : null}
                  <ChevronDown size={11} aria-hidden="true" />
                </button>
              )}
            />
            {session.worktree ? (
              <span
                className="badge titlebar__branch no-drag"
                title={`Works in its own worktree on the branch ${session.worktree.branch}`}
              >
                <GitBranch size={11} aria-hidden="true" />
                <span className="truncate">{session.worktree.branch}</span>
              </span>
            ) : null}
            <IconButton
              label="Fork in worktree"
              title="Fork this session into an isolated Git worktree for parallel agent work"
              size="sm"
              className="no-drag"
              data-testid="titlebar-fork-worktree"
              onClick={() => void forkWorktree(session.id)}
            >
              <GitFork size={13} />
            </IconButton>
            <StatusLabel session={session} />
            {runningServers.length > 0 ? (
              <button
                type="button"
                className="badge badge--accent titlebar__servers no-drag"
                title={runningServers.map((s) => `${s.label}${s.urls[0] ? ` (${s.urls[0]})` : ''}`).join('\n')}
                onClick={() => openRightPane('tasks')}
              >
                <span className="dot dot--running" aria-hidden="true" />
                <span>
                  {runningServers.length} {runningServers.length === 1 ? 'server' : 'servers'}
                </span>
              </button>
            ) : null}
            {browser?.connected ? (
              <button
                type="button"
                className={browser.paused ? 'badge badge--warn titlebar__servers no-drag' : 'badge badge--accent titlebar__servers no-drag'}
                data-testid="titlebar-chrome-status"
                title={
                  browser.activeTab?.title
                    ? `${browser.browserName ?? 'Chrome'} (${browser.tabCount} tabs) — ${browser.activeTab.title}`
                    : `${browser.browserName ?? 'Chrome'} connected (${browser.tabCount} tabs)`
                }
                onClick={() => openSettings('browser')}
              >
                <span className={browser.paused ? 'dot dot--waiting' : 'dot dot--running'} aria-hidden="true" />
                <span>{browser.paused ? 'Chrome (Paused)' : 'Chrome'}</span>
              </button>
            ) : null}
            {mobile && mobile.connectedCount > 0 ? (
              <button
                type="button"
                className="badge badge--accent titlebar__servers no-drag"
                data-testid="titlebar-mobile-status"
                title={`${mobile.connectedCount} mobile device${mobile.connectedCount === 1 ? '' : 's'} connected over pinned TLS`}
                onClick={() => openSettings('mobile')}
              >
                <span className="dot dot--running" aria-hidden="true" />
                <span>Mobile ({mobile.connectedCount})</span>
              </button>
            ) : null}
          </div>
          <div className="titlebar__panes" role="group" aria-label="Side panes">
            <button
              type="button"
              className="titlebar__cmd no-drag"
              title={withShortcut('Command Palette', 'K', mac)}
              data-testid="open-command-palette"
              onClick={() => setUi({ commandPaletteOpen: true })}
            >
              <Search size={12} />
              <span>Commands</span>
              <kbd>{mac ? '⌘K' : 'Ctrl+K'}</kbd>
            </button>
            <IconButton
              label="DRE Code Guide"
              title="Open DRE Code Guide"
              className="no-drag"
              data-testid="open-guide-titlebar"
              onClick={() => openGuide()}
            >
              <HelpCircle size={15} />
            </IconButton>
            <Menu
              align="right"
              items={[
                { heading: 'Chat accent colour' },
                ...ACCENT_OPTIONS.map((option) => ({
                  id: option.id,
                  label: option.label,
                  checked: accent === option.id,
                  icon: <span className="titlebar__swatch titlebar__swatch--menu" style={{ background: option.swatch }} />,
                  onSelect: () => void updateSettings({ accent: option.id })
                }))
              ]}
              trigger={(props) => {
                const current = ACCENT_OPTIONS.find((o) => o.id === accent) ?? ACCENT_OPTIONS[0]
                return (
                  <IconButton
                    label="Chat accent colour"
                    title={`Accent: ${current.label}`}
                    className="no-drag"
                    {...props}
                  >
                    <span className="titlebar__swatch" style={{ background: current.swatch }} />
                  </IconButton>
                )
              }}
            />
            {PANES.map((pane) => {
              const active = rightPane === pane.id
              return (
                <IconButton
                  key={pane.id}
                  label={pane.label}
                  title={withShortcut(pane.label, pane.keys, mac)}
                  active={active}
                  aria-pressed={active}
                  data-testid={`titlebar-pane-${pane.id}`}
                  onClick={() => (active ? setUi({ rightPane: null }) : openRightPane(pane.id))}
                >
                  {pane.icon}
                </IconButton>
              )
            })}
          </div>
        </>
      ) : null}
    </header>
  )
}
