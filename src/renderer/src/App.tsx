import { X } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { ChoiceBar } from './components/composer/ChoiceBar'
import { CommandPalette } from './components/CommandPalette'
import { Composer } from './components/composer/Composer'
import { EmptyState } from './components/EmptyState'
import { GuideDialog } from './components/GuideDialog'
import { NewSessionDialog } from './components/NewSessionDialog'
import { RightPane } from './components/panes/RightPane'
import { PermissionDock } from './components/permissions/PermissionDock'
import { PromptLibraryDialog } from './components/PromptLibraryDialog'
import { SettingsDialog } from './components/SettingsDialog'
import { Sidebar } from './components/Sidebar'
import { TitleBar } from './components/TitleBar'
import { Transcript } from './components/transcript/Transcript'
import { invoke } from './lib/api'
import { useApp } from './store/app'
import { IconButton, Spinner } from './ui/Button'
import { ResizeHandle } from './ui/ResizeHandle'

function useTheme(): void {
  const theme = useApp((state) => state.settings.theme)
  const accent = useApp((state) => state.settings.accent)
  const fontSize = useApp((state) => state.settings.fontSize)

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const apply = (): void => {
      const resolved = theme === 'system' ? (media.matches ? 'light' : 'dark') : theme
      const root = document.documentElement
      root.dataset.theme = resolved
      root.dataset.accent = accent
      root.dataset.font = fontSize
      void invoke('app.setTitleBarTheme', resolved).catch(() => {})
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [theme, accent, fontSize])
}

function useShortcuts(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const mod = event.ctrlKey || event.metaKey
      if (!mod || event.altKey) return
      // Keys typed into the terminal belong to the shell (Ctrl+L clears it, Ctrl+J is a newline).
      if ((event.target as HTMLElement | null)?.closest?.('.xterm')) return
      const { setUi, openSettings, ui } = useApp.getState()
      const key = event.key.toLowerCase()
      if (key === 'n' && !event.shiftKey) {
        event.preventDefault()
        setUi({ newSessionOpen: true })
      } else if (key === ',') {
        event.preventDefault()
        openSettings()
      } else if (key === 'b' && !event.shiftKey) {
        event.preventDefault()
        setUi({ sidebarCollapsed: !ui.sidebarCollapsed })
      } else if (key === 'j' && !event.shiftKey) {
        event.preventDefault()
        setUi({ rightPane: ui.rightPane === 'terminal' ? null : 'terminal' })
      } else if (key === 'd' && event.shiftKey) {
        event.preventDefault()
        setUi({ rightPane: ui.rightPane === 'changes' ? null : 'changes' })
      } else if (key === 'l' && !event.shiftKey) {
        event.preventDefault()
        setUi({ focusComposerTick: ui.focusComposerTick + 1 })
      } else if ((key === 'k' && !event.shiftKey) || (key === 'p' && event.shiftKey)) {
        event.preventDefault()
        setUi({ commandPaletteOpen: !ui.commandPaletteOpen })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

function Toasts() {
  const toasts = useApp((state) => state.toasts)
  const dismiss = useApp((state) => state.dismissToast)
  if (toasts.length === 0) return null
  return (
    <div className="toasts" role="status">
      {toasts.map((toast) => (
        <div key={toast.id} className={toast.level === 'error' ? 'toast toast--error' : 'toast'}>
          <span className="grow">{toast.text}</span>
          <IconButton label="Dismiss" size="sm" onClick={() => dismiss(toast.id)}>
            <X size={13} />
          </IconButton>
        </div>
      ))}
    </div>
  )
}

export function App() {
  const ready = useApp((state) => state.ready)
  const activeId = useApp((state) => state.activeId)
  const hasActive = useApp((state) => (state.activeId ? !!state.sessions[state.activeId] : false))
  const sidebarCollapsed = useApp((state) => state.ui.sidebarCollapsed)
  const sidebarWidth = useApp((state) => state.ui.sidebarWidth)
  const rightPane = useApp((state) => state.ui.rightPane)
  const rightPaneWidth = useApp((state) => state.ui.rightPaneWidth)
  const setUi = useApp((state) => state.setUi)
  const dragStart = useRef(0)

  useTheme()
  useShortcuts()

  useEffect(() => {
    void useApp.getState().init()
  }, [])

  if (!ready) {
    return (
      <div className="app" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <Spinner />
      </div>
    )
  }

  const showRight = hasActive && rightPane !== null
  return (
    <div className="app">
      <TitleBar />
      <div className="app__body">
        {!sidebarCollapsed ? (
          <>
            <div style={{ width: sidebarWidth, flex: 'none', minHeight: 0, display: 'flex' }}>
              <Sidebar />
            </div>
            <ResizeHandle
              label="Resize sidebar"
              onStart={() => {
                dragStart.current = sidebarWidth
              }}
              onResize={(delta) => setUi({ sidebarWidth: Math.min(480, Math.max(200, dragStart.current + delta)) })}
            />
          </>
        ) : null}
        <main className={sidebarCollapsed ? 'app__main app__main--flush' : 'app__main'}>
          {hasActive && activeId ? (
            <>
              <Transcript key={`t-${activeId}`} sessionId={activeId} />
              <PermissionDock key={`p-${activeId}`} sessionId={activeId} />
              <ChoiceBar key={`ch-${activeId}`} sessionId={activeId} />
              <Composer key={`c-${activeId}`} sessionId={activeId} />
            </>
          ) : (
            <EmptyState />
          )}
        </main>
        {hasActive && activeId ? (
          <>
            {showRight ? (
              <ResizeHandle
                label="Resize side pane"
                onStart={() => {
                  dragStart.current = rightPaneWidth
                }}
                onResize={(delta) => setUi({ rightPaneWidth: Math.min(1100, Math.max(300, dragStart.current - delta)) })}
              />
            ) : null}
            {/* Stays mounted while closed so a running terminal survives hiding the pane. */}
            <div style={{ width: rightPaneWidth, flex: 'none', minHeight: 0, display: showRight ? 'flex' : 'none' }}>
              <RightPane key={`r-${activeId}`} sessionId={activeId} />
            </div>
          </>
        ) : null}
      </div>
      <NewSessionDialog />
      <SettingsDialog />
      <GuideDialog />
      <CommandPalette />
      <PromptLibraryDialog />
      <Toasts />
    </div>
  )
}
