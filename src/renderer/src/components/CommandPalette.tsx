import {
  BookMarked,
  BookOpen,
  Bug,
  Cpu,
  Eye,
  FileCode,
  FileDiff,
  FileText,
  FolderTree,
  GitFork,
  Globe,
  HelpCircle,
  ListChecks,
  MessageSquare,
  Mic,
  Palette,
  PanelLeft,
  PictureInPicture2,
  Plus,
  ScrollText,
  Search,
  Settings,
  Sparkles,
  SquareSlash,
  SquareTerminal,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AccentSetting, SlashCommand, ThemeSetting } from '@shared/types'
import { errorText, invoke } from '../lib/api'
import { filterPaletteItems, type PaletteCategory, type PaletteItem } from '../lib/command-palette'
import { mergeTemplateIntoDraft } from '../lib/prompt-templates'
import { folderName, useApp } from '../store/app'
import './CommandPalette.css'

const FALLBACK_SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: 'review', description: 'Review uncommitted git changes or specified files' },
  { name: 'test', description: 'Run the project test suite and diagnose any failures' },
  { name: 'fix', description: 'Diagnose and fix an error, failing test, or build issue' },
  { name: 'commit', description: 'Audit changes, draft a commit message, and commit' },
  { name: 'skills', description: 'List discovered .dre/skills/ and slash commands' },
  { name: 'map', description: 'Show the compact Workspace Repo Map injected for this session' },
  { name: 'search', description: 'Search the live web and ground the response in current sources' },
  { name: 'plan', description: 'Switch to Plan mode and draft an implementation plan first' },
  { name: 'ask', description: 'Ask clarifying questions before making changes' },
  { name: 'compact', description: 'Summarise earlier turns to free up context window space' },
  { name: 'clear', description: 'Clear earlier conversation context' }
]

const ACCENT_OPTIONS: readonly { id: AccentSetting; label: string }[] = [
  { id: 'mint', label: 'DRE Green' },
  { id: 'azure', label: 'Azure' },
  { id: 'violet', label: 'Violet' },
  { id: 'amber', label: 'Amber' },
  { id: 'rose', label: 'Rose' }
]

const THEME_OPTIONS: readonly { id: ThemeSetting; label: string }[] = [
  { id: 'dark', label: 'Dark theme' },
  { id: 'light', label: 'Light theme' },
  { id: 'system', label: 'System theme' }
]

const GUIDE_CHAPTERS: readonly { id: string; label: string; hint: string }[] = [
  { id: 'start', label: 'Guide: Quick Start', hint: 'Sessions, folders, local/cloud models & approval modes' },
  { id: 'preview', label: 'Guide: Side Panes & Live Preview', hint: 'Click-to-Edit, Snap Preview & Pop-Out Window' },
  { id: 'git', label: 'Guide: Git & Changes Pane', hint: 'Staging, commits, branches & discarding changes' },
  { id: 'rewind', label: 'Guide: Checkpoints & Rewind', hint: 'Per-turn undo for files, chat history, or both' },
  { id: 'terminal', label: 'Guide: Output, Terminal & Servers', hint: 'Live shell logs, diffs & background servers' },
  { id: 'skills', label: 'Guide: Slash Commands & Skills', hint: 'Built-in workflows & .dre/skills/ markdown commands' },
  { id: 'routing', label: 'Guide: Smart Context & Auto-Verify', hint: 'Repo Map, model routing & post-edit verification' },
  { id: 'extras', label: 'Guide: Voice, Web Search & Shortcuts', hint: 'Kokoro Voice, Web search, Tray & keyboard shortcuts' }
]

function categoryIcon(category: PaletteCategory, id: string): ReactNode {
  switch (category) {
    case 'Panes':
      if (id === 'pane-preview') return <Eye size={14} />
      if (id === 'pane-output') return <ScrollText size={14} />
      if (id === 'pane-changes') return <FileDiff size={14} />
      if (id === 'pane-terminal') return <SquareTerminal size={14} />
      if (id === 'pane-files') return <FolderTree size={14} />
      return <ListChecks size={14} />
    case 'Files':
      return <FileCode size={14} />
    case 'Slash Commands':
      return <SquareSlash size={14} />
    case 'Templates':
      return <BookMarked size={14} />
    case 'Sessions':
      return <MessageSquare size={14} />
    case 'Models':
      return <Cpu size={14} />
    case 'Appearance':
      return <Palette size={14} />
    case 'Guide':
      return <BookOpen size={14} />
    case 'Actions':
    default:
      if (id === 'act-new-session') return <Plus size={14} />
      if (id === 'act-popout') return <PictureInPicture2 size={14} />
      if (id === 'act-fork-wt') return <GitFork size={14} />
      if (id === 'act-sidebar') return <PanelLeft size={14} />
      if (id === 'act-voice') return <Mic size={14} />
      if (id === 'act-web') return <Globe size={14} />
      if (id === 'act-settings') return <Settings size={14} />
      if (id === 'act-prompts') return <BookMarked size={14} />
      if (id === 'act-guide') return <HelpCircle size={14} />
      if (id === 'act-export-diag') return <FileText size={14} />
      if (id === 'act-report-bug') return <Bug size={14} />
      if (id === 'act-close-panes') return <X size={14} />
      return <Sparkles size={14} />
  }
}

export function CommandPalette() {
  const open = useApp((state) => state.ui.commandPaletteOpen)
  const rightPane = useApp((state) => state.ui.rightPane)
  const openRightPanes = useApp((state) => state.ui.openRightPanes)
  const sidebarCollapsed = useApp((state) => state.ui.sidebarCollapsed)
  const activeId = useApp((state) => state.activeId)
  const sessions = useApp((state) => state.sessions)
  const globalModels = useApp((state) => state.models)
  const settings = useApp((state) => state.settings)
  const views = useApp((state) => state.views)
  const previewSessions = useApp((state) => state.previewSessions)
  const setUi = useApp((state) => state.setUi)
  const selectSession = useApp((state) => state.selectSession)
  const openRightPane = useApp((state) => state.openRightPane)
  const closeAllRightPanes = useApp((state) => state.closeAllRightPanes)
  const showFile = useApp((state) => state.showFile)
  const openPreview = useApp((state) => state.openPreview)
  const openSettings = useApp((state) => state.openSettings)
  const openGuide = useApp((state) => state.openGuide)
  const openPromptLibrary = useApp((state) => state.openPromptLibrary)
  const forkWorktree = useApp((state) => state.forkWorktree)
  const setDraft = useApp((state) => state.setDraft)
  const setModel = useApp((state) => state.setModel)
  const updateSettings = useApp((state) => state.updateSettings)
  const toast = useApp((state) => state.toast)

  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(0)
  const [filePaths, setFilePaths] = useState<string[]>([])

  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const close = useCallback(() => {
    setUi({ commandPaletteOpen: false })
  }, [setUi])

  // Reset search state and focus input whenever the palette opens.
  useEffect(() => {
    if (!open) {
      setQuery('')
      setSelected(0)
      setFilePaths([])
      return
    }
    setQuery('')
    setSelected(0)
    const raf = requestAnimationFrame(() => inputRef.current?.focus())
    return () => cancelAnimationFrame(raf)
  }, [open])

  // Search workspace files when open in an active session.
  useEffect(() => {
    if (!open || !activeId) {
      setFilePaths([])
      return
    }
    let live = true
    const timer = setTimeout(() => {
      invoke('fs.searchFiles', activeId, query.trim(), 12)
        .then((paths) => {
          if (live) setFilePaths(paths)
        })
        .catch(() => {
          if (live) setFilePaths([])
        })
    }, 80)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [open, activeId, query])

  const allItems = useMemo((): PaletteItem[] => {
    const out: PaletteItem[] = []
    const activeSession = activeId ? sessions[activeId] : null

    // Actions
    out.push({
      id: 'act-new-session',
      category: 'Actions',
      label: 'New session',
      hint: 'Pick a project folder and start a fresh chat',
      shortcut: 'Ctrl+N',
      keywords: 'create project folder',
      run: () => setUi({ newSessionOpen: true })
    })
    if (activeSession) {
      const pv = previewSessions[activeSession.id]
      const activePvTab = pv?.tabs.find((t) => t.id === pv.activeTabId) ?? pv?.tabs[0]
      out.push({
        id: 'act-popout',
        category: 'Actions',
        label: 'Pop out Live Preview window',
        hint: 'Open standalone Live Preview window (auto-places on 2nd monitor)',
        keywords: 'multi monitor window detach preview',
        run: () => {
          void invoke('preview.popout', activeSession.id, activePvTab?.target ?? '')
            .then((res) =>
              toast(res.reused ? 'Focused existing Pop-Out Live Preview window.' : 'Opened Pop-Out Live Preview window.')
            )
            .catch((err) => toast(errorText(err), 'error'))
        }
      })
      out.push({
        id: 'act-fork-wt',
        category: 'Actions',
        label: 'Fork session in isolated worktree',
        hint: 'Launch a parallel session on its own Git worktree branch',
        keywords: 'parallel worktree fork branch isolate',
        run: () => void forkWorktree(activeSession.id)
      })
      out.push({
        id: 'act-focus-composer',
        category: 'Actions',
        label: 'Focus composer',
        hint: 'Jump cursor to the prompt input',
        shortcut: 'Ctrl+L',
        run: () => setUi({ focusComposerTick: useApp.getState().ui.focusComposerTick + 1 })
      })
    }
    out.push({
      id: 'act-sidebar',
      category: 'Actions',
      label: sidebarCollapsed ? 'Show sidebar' : 'Hide sidebar',
      shortcut: 'Ctrl+B',
      keywords: 'toggle sessions panel',
      run: () => setUi({ sidebarCollapsed: !sidebarCollapsed })
    })
    out.push({
      id: 'act-voice',
      category: 'Actions',
      label: settings.voiceMode ? 'Turn off Hands-Free Voice Mode' : 'Enable Hands-Free Voice Mode',
      hint: 'Local Whisper STT + Kokoro neural voice replies',
      badge: settings.voiceMode ? 'ON' : 'OFF',
      keywords: 'voice kokoro whisper speech tts',
      run: () => void updateSettings({ voiceMode: !settings.voiceMode })
    })
    out.push({
      id: 'act-web',
      category: 'Actions',
      label: settings.webSearchEnabled ? 'Disable Live Web Search' : 'Enable Live Web Search',
      hint: 'Allow zero-key DuckDuckGo / SearXNG / WebFetch lookups',
      badge: settings.webSearchEnabled ? 'ON' : 'OFF',
      keywords: 'web search internet browser',
      run: () => void updateSettings({ webSearchEnabled: !settings.webSearchEnabled })
    })
    out.push({
      id: 'act-settings',
      category: 'Actions',
      label: 'Open Settings',
      hint: 'Providers, models, MCP Hub, voice & verification',
      shortcut: 'Ctrl+,',
      run: () => openSettings()
    })
    out.push({
      id: 'act-updates',
      category: 'Actions',
      label: 'Check for DRE Code updates',
      hint: 'Opens Settings → About to check for new versions',
      keywords: 'update release version check',
      run: () => openSettings('about')
    })
    out.push({
      id: 'act-sync',
      category: 'Actions',
      label: 'Cross-Machine Profile Sync (Export / Import)',
      hint: 'Portable JSON backup of templates, skills, providers & settings',
      keywords: 'sync export import profile backup',
      run: () => openSettings('about')
    })
    out.push({
      id: 'act-export-diag',
      category: 'Actions',
      label: 'Export Diagnostic Report',
      hint: 'Save a local redacted log & environment snapshot for bug reports',
      keywords: 'diagnostics logs export debug crash report',
      run: () => {
        void invoke('diagnostics.exportReport')
          .then((res) => {
            if (!res.canceled) toast(`Saved diagnostic report (${res.lineCount ?? 0} lines).`)
          })
          .catch((err) => toast(errorText(err), 'error'))
      }
    })
    out.push({
      id: 'act-report-bug',
      category: 'Actions',
      label: 'Report a Bug on GitHub',
      hint: 'Opens a pre-filled GitHub issue with redacted environment & error details',
      keywords: 'bug report github issue crash error logs',
      run: () => {
        void invoke('diagnostics.summary')
          .then((summary) => invoke('app.openExternal', summary.githubIssueUrl))
          .catch((err) => toast(errorText(err), 'error'))
      }
    })
    out.push({
      id: 'act-prompts',
      category: 'Actions',
      label: 'Open Prompt Library',
      hint: 'Browse, save, and launch reusable prompt templates',
      keywords: 'templates saved prompts library',
      run: () => openPromptLibrary()
    })
    out.push({
      id: 'act-guide',
      category: 'Actions',
      label: 'Open DRE Code Guide',
      hint: 'Searchable walkthroughs for every feature & shortcut',
      keywords: 'help manual docs guide',
      run: () => openGuide()
    })
    if (openRightPanes.length > 0 || rightPane !== null) {
      out.push({
        id: 'act-close-panes',
        category: 'Actions',
        label: 'Close all side panes',
        run: () => closeAllRightPanes()
      })
    }

    // Panes
    if (activeSession) {
      out.push(
        {
          id: 'pane-preview',
          category: 'Panes',
          label: 'Open Preview pane',
          hint: 'Live HTML / localhost preview with Click-to-Edit & Snap',
          active: rightPane === 'preview',
          run: () => openRightPane('preview')
        },
        {
          id: 'pane-output',
          category: 'Panes',
          label: 'Open Output pane',
          hint: 'Streaming command logs & full file diffs',
          active: rightPane === 'output',
          run: () => openRightPane('output')
        },
        {
          id: 'pane-changes',
          category: 'Panes',
          label: 'Open Changes pane',
          hint: 'Git status, staging, branches & commit composer',
          shortcut: 'Ctrl+Shift+D',
          active: rightPane === 'changes',
          run: () => openRightPane('changes')
        },
        {
          id: 'pane-terminal',
          category: 'Panes',
          label: 'Open Terminal pane',
          hint: 'Interactive workspace shell',
          shortcut: 'Ctrl+J',
          active: rightPane === 'terminal',
          run: () => openRightPane('terminal')
        },
        {
          id: 'pane-files',
          category: 'Panes',
          label: 'Open Files pane',
          hint: 'Browse & preview workspace folders',
          active: rightPane === 'files',
          run: () => openRightPane('files')
        },
        {
          id: 'pane-tasks',
          category: 'Panes',
          label: 'Open Tasks pane',
          hint: 'Agent checklist & running background dev servers',
          active: rightPane === 'tasks',
          run: () => openRightPane('tasks')
        }
      )
    }

    // Workspace files
    if (activeSession && filePaths.length > 0) {
      for (const path of filePaths) {
        out.push({
          id: `file-${path}`,
          category: 'Files',
          label: path,
          hint: 'Open in Files pane',
          run: () => showFile(path)
        })
        if (/\.html?$/i.test(path)) {
          out.push({
            id: `file-pv-${path}`,
            category: 'Files',
            label: `Live Preview: ${path}`,
            hint: 'Open in Live Preview pane',
            keywords: 'preview html',
            run: () => openPreview(path)
          })
        }
      }
    }

    // Slash commands & skills
    if (activeSession) {
      const caps = views[activeSession.id]?.capabilities
      const cmds = caps?.commands.length ? caps.commands : FALLBACK_SLASH_COMMANDS
      for (const cmd of cmds) {
        out.push({
          id: `cmd-${cmd.name}`,
          category: 'Slash Commands',
          label: `/${cmd.name}`,
          hint: cmd.description,
          keywords: 'slash skill command',
          run: () => {
            setDraft(activeSession.id, `/${cmd.name} `)
            setUi({ focusComposerTick: useApp.getState().ui.focusComposerTick + 1 })
          }
        })
      }
    }

    // Saved Prompt Templates
    if (activeSession) {
      for (const tpl of settings.promptTemplates) {
        out.push({
          id: `tpl-${tpl.id}`,
          category: 'Templates',
          label: `Template: ${tpl.title}`,
          hint: tpl.category,
          keywords: `prompt template ${tpl.category} ${tpl.prompt.slice(0, 120)}`,
          run: () => {
            const current = useApp.getState().drafts[activeSession.id] ?? ''
            setDraft(activeSession.id, mergeTemplateIntoDraft(current, tpl.prompt))
            setUi({ focusComposerTick: useApp.getState().ui.focusComposerTick + 1 })
            toast(`Inserted "${tpl.title}" into composer.`)
          }
        })
      }
    }

    // Sessions
    const sessionList = Object.values(sessions)
      .filter((s) => !s.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt)
    for (const s of sessionList) {
      out.push({
        id: `sess-${s.id}`,
        category: 'Sessions',
        label: s.title,
        hint: folderName(s.cwd),
        active: s.id === activeId,
        badge: s.id === activeId ? 'Current' : undefined,
        keywords: s.cwd,
        run: () => void selectSession(s.id)
      })
    }

    // Models
    if (activeSession) {
      const availableModels = views[activeSession.id]?.capabilities?.models.length
        ? views[activeSession.id].capabilities!.models
        : globalModels
      out.push({
        id: 'model-auto',
        category: 'Models',
        label: 'Model: Auto (Default provider)',
        active: activeSession.model === null,
        run: () => {
          void setModel(activeSession.id, null)
          toast('Switched to Auto model')
        }
      })
      for (const m of availableModels) {
        if (m.value === 'default') continue
        out.push({
          id: `model-${m.value}`,
          category: 'Models',
          label: `Model: ${m.displayName}`,
          hint: m.providerName,
          active: activeSession.model === m.value || activeSession.model === m.modelId,
          keywords: `${m.providerName} ${m.modelId}`,
          run: () => {
            void setModel(activeSession.id, m.value)
            toast(`Switched model to ${m.displayName}`)
          }
        })
      }
    }

    // Appearance
    for (const acc of ACCENT_OPTIONS) {
      out.push({
        id: `accent-${acc.id}`,
        category: 'Appearance',
        label: `Accent: ${acc.label}`,
        active: settings.accent === acc.id,
        keywords: 'color theme accent',
        run: () => void updateSettings({ accent: acc.id })
      })
    }
    for (const th of THEME_OPTIONS) {
      out.push({
        id: `theme-${th.id}`,
        category: 'Appearance',
        label: th.label,
        active: settings.theme === th.id,
        keywords: 'appearance dark light',
        run: () => void updateSettings({ theme: th.id })
      })
    }

    // Guide chapters
    for (const ch of GUIDE_CHAPTERS) {
      out.push({
        id: `guide-${ch.id}`,
        category: 'Guide',
        label: ch.label,
        hint: ch.hint,
        keywords: 'help docs guide',
        run: () => openGuide(ch.id)
      })
    }

    return out
  }, [
    activeId,
    closeAllRightPanes,
    filePaths,
    globalModels,
    openGuide,
    openPreview,
    openPromptLibrary,
    openRightPane,
    openRightPanes.length,
    openSettings,
    previewSessions,
    rightPane,
    selectSession,
    sessions,
    setDraft,
    setModel,
    setUi,
    settings.accent,
    settings.promptTemplates,
    settings.theme,
    settings.voiceMode,
    settings.webSearchEnabled,
    showFile,
    sidebarCollapsed,
    toast,
    updateSettings,
    views
  ])

  const filtered = useMemo(() => filterPaletteItems(allItems, query, 40), [allItems, query])

  useEffect(() => {
    setSelected(0)
  }, [query, filtered.length])

  useEffect(() => {
    if (!open || !listRef.current) return
    const activeEl = listRef.current.querySelector<HTMLElement>('[data-selected="true"]')
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [open, selected, filtered.length])

  const runItem = useCallback(
    (item: PaletteItem | undefined) => {
      if (!item) return
      close()
      item.run()
    },
    [close]
  )

  if (!open) return null

  return (
    <div
      className="palette-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <div className="palette" role="dialog" aria-modal="true" aria-label="Command Palette" data-testid="command-palette">
        <div className="palette__head">
          <Search size={15} className="palette__search-icon" aria-hidden="true" />
          <input
            ref={inputRef}
            className="palette__input"
            data-testid="command-palette-input"
            placeholder="Type a command, file, session, model, or guide topic…"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                close()
                return
              }
              if (filtered.length === 0) return
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setSelected((prev) => (prev + 1) % filtered.length)
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                setSelected((prev) => (prev - 1 + filtered.length) % filtered.length)
              } else if (event.key === 'Enter') {
                event.preventDefault()
                runItem(filtered[Math.min(selected, filtered.length - 1)])
              }
            }}
          />
          {query ? (
            <button type="button" className="palette__clear" onClick={() => setQuery('')} aria-label="Clear search">
              Clear
            </button>
          ) : null}
        </div>

        <div ref={listRef} className="palette__list" role="listbox" aria-label="Commands">
          {filtered.length === 0 ? (
            <div className="palette__empty">No matching commands, files, or sessions.</div>
          ) : (
            filtered.map((item, idx) => {
              const showGroup = idx === 0 || filtered[idx - 1].category !== item.category
              const isSelected = idx === Math.min(selected, filtered.length - 1)
              return (
                <div key={item.id}>
                  {showGroup ? <div className="palette__group">{item.category}</div> : null}
                  <button
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-selected={isSelected ? 'true' : 'false'}
                    data-testid="command-palette-item"
                    className={isSelected ? 'palette__item is-selected' : 'palette__item'}
                    onMouseEnter={() => setSelected(idx)}
                    onClick={() => runItem(item)}
                  >
                    <span className="palette__item-icon" aria-hidden="true">
                      {categoryIcon(item.category, item.id)}
                    </span>
                    <span className="palette__item-main">
                      <span className="palette__item-label truncate">{item.label}</span>
                      {item.hint ? <span className="palette__item-hint truncate">{item.hint}</span> : null}
                    </span>
                    {item.active ? <span className="palette__active-dot" title="Active" /> : null}
                    {item.badge ? <span className="badge">{item.badge}</span> : null}
                    {item.shortcut ? <kbd className="palette__kbd">{item.shortcut}</kbd> : null}
                  </button>
                </div>
              )
            })
          )}
        </div>

        <div className="palette__foot">
          <span>↑↓ Navigate</span>
          <span>↵ Run</span>
          <span>Esc Close</span>
          <span className="grow" />
          <span className="muted">Ctrl+K / Ctrl+Shift+P</span>
        </div>
      </div>
    </div>
  )
}
