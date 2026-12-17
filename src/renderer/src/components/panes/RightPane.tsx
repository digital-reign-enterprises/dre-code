import { Eye, FileDiff, FolderTree, ListChecks, Plus, ScrollText, SquareTerminal, X } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useApp, type RightPaneId } from '../../store/app'
import { IconButton } from '../../ui/Button'
import { Menu, type MenuEntry } from '../../ui/Menu'
import { ChangesPane } from './ChangesPane'
import { FilesPane } from './FilesPane'
import { OutputPane } from './OutputPane'
import { PreviewPane } from './PreviewPane'
import { TasksPane } from './TasksPane'
import { TerminalPane } from './TerminalPane'
import './panes.css'

const TABS: { id: RightPaneId; label: string; icon: ReactNode }[] = [
  { id: 'preview', label: 'Preview', icon: <Eye size={14} /> },
  { id: 'output', label: 'Output', icon: <ScrollText size={14} /> },
  { id: 'changes', label: 'Changes', icon: <FileDiff size={14} /> },
  { id: 'terminal', label: 'Terminal', icon: <SquareTerminal size={14} /> },
  { id: 'files', label: 'Files', icon: <FolderTree size={14} /> },
  { id: 'tasks', label: 'Tasks', icon: <ListChecks size={14} /> }
]

export function RightPane({ sessionId }: { sessionId: string }) {
  const tab = useApp((state) => state.ui.rightPane)
  const openRightPanes = useApp((state) => state.ui.openRightPanes)
  const setUi = useApp((state) => state.setUi)
  const openRightPane = useApp((state) => state.openRightPane)
  const closeRightPane = useApp((state) => state.closeRightPane)
  const closeAllRightPanes = useApp((state) => state.closeAllRightPanes)

  // Keep the shell alive while switching between open tabs or hiding the pane,
  // but tear it down if the user explicitly closes the Terminal tab.
  const terminalOpen = openRightPanes.includes('terminal')
  const [terminalStarted, setTerminalStarted] = useState(tab === 'terminal')
  useEffect(() => {
    if (tab === 'terminal') setTerminalStarted(true)
    else if (!terminalOpen) setTerminalStarted(false)
  }, [tab, terminalOpen])

  const visibleTabs = useMemo(() => {
    const ids = new Set<RightPaneId>(openRightPanes)
    if (tab) ids.add(tab)
    const ordered: { id: RightPaneId; label: string; icon: ReactNode }[] = []
    for (const id of openRightPanes) {
      const found = TABS.find((t) => t.id === id)
      if (found) ordered.push(found)
    }
    if (tab && !openRightPanes.includes(tab)) {
      const found = TABS.find((t) => t.id === tab)
      if (found) ordered.push(found)
    }
    return ordered
  }, [openRightPanes, tab])

  const addMenuItems: MenuEntry[] = useMemo(
    () =>
      TABS.filter((t) => !openRightPanes.includes(t.id) && t.id !== tab).map((entry) => ({
        id: entry.id,
        label: entry.label,
        icon: entry.icon,
        onSelect: () => openRightPane(entry.id)
      })),
    [openRightPanes, tab, openRightPane]
  )

  return (
    <aside className="rpane" aria-label="Side pane">
      <div className="rpane__head">
        <div className="tabs rpane__tabs" role="tablist" aria-label="Side pane">
          {visibleTabs.map((entry) => {
            const active = tab === entry.id
            return (
              <div key={entry.id} className={active ? 'rpane__tab is-active' : 'rpane__tab'}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className="rpane__tab-btn"
                  data-testid={`pane-tab-${entry.id}`}
                  onClick={() => setUi({ rightPane: entry.id })}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      event.preventDefault()
                      closeRightPane(entry.id)
                    }
                  }}
                >
                  {entry.icon}
                  <span>{entry.label}</span>
                </button>
                <button
                  type="button"
                  className="rpane__tab-close"
                  aria-label={`Close ${entry.label}`}
                  title={`Close ${entry.label}`}
                  data-testid={`pane-tab-close-${entry.id}`}
                  onClick={(event) => {
                    event.stopPropagation()
                    closeRightPane(entry.id)
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            )
          })}
          {addMenuItems.length > 0 ? (
            <Menu
              align="left"
              items={addMenuItems}
              trigger={(props) => (
                <IconButton label="Open pane tab" title="Open another pane tab" size="sm" data-testid="rpane-tab-add" {...props}>
                  <Plus size={13} />
                </IconButton>
              )}
            />
          ) : null}
        </div>
        <IconButton label="Close all panes" title="Close all panes" onClick={() => closeAllRightPanes()}>
          <X size={15} />
        </IconButton>
      </div>
      <div className="rpane__body">
        {tab === 'preview' ? <PreviewPane sessionId={sessionId} /> : null}
        {tab === 'output' ? <OutputPane sessionId={sessionId} /> : null}
        {tab === 'changes' ? <ChangesPane sessionId={sessionId} /> : null}
        {terminalStarted ? (
          <div className="rpane__keep" style={{ display: tab === 'terminal' ? 'flex' : 'none' }}>
            <TerminalPane sessionId={sessionId} />
          </div>
        ) : null}
        {tab === 'files' ? <FilesPane sessionId={sessionId} /> : null}
        {tab === 'tasks' ? <TasksPane sessionId={sessionId} /> : null}
      </div>
    </aside>
  )
}
