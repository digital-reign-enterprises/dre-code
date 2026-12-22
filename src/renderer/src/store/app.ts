// The renderer's single store. Session metadata comes from the main process; each
// opened session also gets a `view` holding its reduced transcript, the approvals
// waiting on the user and what the engine reported about itself.

import { create } from 'zustand'
import {
  DEFAULT_SETTINGS,
  type AppInfo,
  type AuthState,
  type BackgroundProcessInfo,
  type BrowserBridgeStatus,
  type CheckpointSummary,
  type ContextFileAttachment,
  type CreateSessionInput,
  type EffortLevel,
  type ImageAttachment,
  type McpHubState,
  type MobileBridgeStatus,
  type ModelInfo,
  type PermissionDecision,
  type PermissionMode,
  type PermissionRequest,
  type RewindMode,
  type RewindResult,
  type SessionCapabilities,
  type SessionEvent,
  type SessionMeta,
  type Settings,
  type UpdateSessionInput,
  type UserInput
} from '@shared/types'
import { applyEntry, applyPartial, buildTranscript, createTranscript, type TranscriptState } from '@shared/transcript'
import { errorText, invoke, listen } from '../lib/api'
import {
  autoPopProducedFilePane,
  closePreviewTabState,
  closeRightPaneState,
  extractProducedFileToolId,
  openPreviewTabState,
  openRightPaneState,
  updatePreviewTabState,
  type PreviewTab,
  type RightPaneId,
  type SessionPreviewState
} from './pane-tabs'

export type { PreviewTab, RightPaneId, SessionPreviewState }
export type SettingsTab = 'general' | 'agent' | 'account' | 'mcp' | 'browser' | 'mobile' | 'about'

export interface SessionView {
  loaded: boolean
  transcript: TranscriptState
  permissions: PermissionRequest[]
  capabilities: SessionCapabilities | null
  checkpoints: CheckpointSummary[]
}

export interface UiState {
  sidebarCollapsed: boolean
  sidebarWidth: number
  rightPane: RightPaneId | null
  openRightPanes: RightPaneId[]
  rightPaneWidth: number
  settingsOpen: boolean
  settingsTab: SettingsTab
  guideOpen: boolean
  guideSection: string
  commandPaletteOpen: boolean
  promptLibraryOpen: boolean
  newSessionOpen: boolean
  /** File shown in the Files pane, relative to the session folder. */
  previewPath: string | null
  /** Target relative HTML file or localhost URL shown in the Live Preview pane. */
  previewTarget: string | null
  /** Tool call id currently inspected in the Output right pane. */
  inspectedToolId: string | null
  /** Bumped to ask the composer to take focus. */
  focusComposerTick: number
}

export interface Toast {
  id: number
  level: 'info' | 'error'
  text: string
}

export interface QueuedComposerAttachment {
  id: string
  kind: 'image' | 'contextFile'
  image?: ImageAttachment
  contextFile?: ContextFileAttachment & { size: number }
}

export interface AppState {
  ready: boolean
  info: AppInfo | null
  settings: Settings
  auth: AuthState | null
  models: ModelInfo[]
  mcp: McpHubState | null
  browser: BrowserBridgeStatus | null
  mobile: MobileBridgeStatus | null
  processes: BackgroundProcessInfo[]
  sessions: Record<string, SessionMeta>
  views: Record<string, SessionView>
  activeId: string | null
  drafts: Record<string, string>
  queuedAttachments: Record<string, QueuedComposerAttachment[]>
  previewSessions: Record<string, SessionPreviewState>
  ui: UiState
  toasts: Toast[]

  init(): Promise<void>
  refreshModels(force?: boolean): Promise<void>
  selectSession(sessionId: string | null): Promise<void>
  createSession(input: CreateSessionInput): Promise<SessionMeta | null>
  forkWorktree(sessionId: string): Promise<SessionMeta | null>
  updateSession(sessionId: string, patch: UpdateSessionInput): Promise<void>
  deleteSession(sessionId: string): Promise<void>
  send(sessionId: string, input: UserInput): Promise<boolean>
  interrupt(sessionId: string): Promise<void>
  setPermissionMode(sessionId: string, mode: PermissionMode): Promise<void>
  setModel(sessionId: string, model: string | null): Promise<void>
  setEffort(sessionId: string, effort: EffortLevel | null): Promise<void>
  respondPermission(sessionId: string, requestId: string, decision: PermissionDecision): Promise<void>
  rewind(sessionId: string, checkpointId: string, mode: RewindMode): Promise<RewindResult | null>
  updateSettings(patch: Partial<Settings>): Promise<void>
  setDraft(sessionId: string, text: string): void
  queueComposerImage(sessionId: string, image: ImageAttachment): void
  queueComposerContextFile(sessionId: string, file: ContextFileAttachment & { size: number }): void
  drainComposerAttachments(sessionId: string): QueuedComposerAttachment[]
  setUi(patch: Partial<UiState>): void
  openRightPane(id: RightPaneId): void
  closeRightPane(id: RightPaneId): void
  closeAllRightPanes(): void
  inspectTool(toolId: string): void
  openSettings(tab?: SettingsTab): void
  openGuide(section?: string): void
  openPromptLibrary(): void
  showFile(path: string): void
  openPreview(target?: string | null): void
  selectPreviewTab(sessionId: string, tabId: string | null): void
  closePreviewTab(sessionId: string, tabId: string): void
  updatePreviewTab(sessionId: string, tabId: string | null, target: string): void
  closeAllPreviewTabs(sessionId: string): void
  stopProcess(processId: string): Promise<void>
  removeProcess(processId: string): Promise<void>
  toast(text: string, level?: Toast['level']): void
  dismissToast(id: number): void
}

const UI_KEY = 'dre-code.ui'
const VALID_RIGHT_PANES = new Set<RightPaneId>(['changes', 'terminal', 'files', 'tasks', 'preview', 'output'])

function isRightPaneId(value: unknown): value is RightPaneId {
  return typeof value === 'string' && VALID_RIGHT_PANES.has(value as RightPaneId)
}

function loadUi(): UiState {
  const base: UiState = {
    sidebarCollapsed: false,
    sidebarWidth: 272,
    rightPane: null,
    openRightPanes: [],
    rightPaneWidth: 460,
    settingsOpen: false,
    settingsTab: 'general',
    guideOpen: false,
    guideSection: 'start',
    commandPaletteOpen: false,
    promptLibraryOpen: false,
    newSessionOpen: false,
    previewPath: null,
    previewTarget: null,
    inspectedToolId: null,
    focusComposerTick: 0
  }
  try {
    const saved = JSON.parse(localStorage.getItem(UI_KEY) ?? '{}') as Partial<UiState>
    if (typeof saved.sidebarCollapsed === 'boolean') base.sidebarCollapsed = saved.sidebarCollapsed
    if (typeof saved.sidebarWidth === 'number') base.sidebarWidth = Math.min(480, Math.max(200, saved.sidebarWidth))
    if (typeof saved.rightPaneWidth === 'number') base.rightPaneWidth = Math.min(1100, Math.max(300, saved.rightPaneWidth))
    if (Array.isArray(saved.openRightPanes)) {
      const seen = new Set<RightPaneId>()
      for (const entry of saved.openRightPanes) {
        if (isRightPaneId(entry) && !seen.has(entry)) {
          seen.add(entry)
          base.openRightPanes.push(entry)
        }
      }
    }
    if (isRightPaneId(saved.rightPane)) {
      base.rightPane = saved.rightPane
      if (!base.openRightPanes.includes(saved.rightPane)) {
        base.openRightPanes.push(saved.rightPane)
      }
    }
  } catch {
    // Storage can be unavailable or hold junk; defaults are fine.
  }
  return base
}

function saveUi(ui: UiState): void {
  try {
    const { sidebarCollapsed, sidebarWidth, rightPane, openRightPanes, rightPaneWidth } = ui
    localStorage.setItem(UI_KEY, JSON.stringify({ sidebarCollapsed, sidebarWidth, rightPane, openRightPanes, rightPaneWidth }))
  } catch {
    // ignore
  }
}

function emptyView(): SessionView {
  return { loaded: false, transcript: createTranscript(), permissions: [], capabilities: null, checkpoints: [] }
}

let toastCounter = 0
let queuedAttachmentCounter = 0
let previewTabCounter = 0
const nextPreviewTabId = (): string => `pv-${++previewTabCounter}`
let initStarted = false
let queue: SessionEvent[] = []
let frame: number | null = null
const buffered = new Map<string, SessionEvent[]>()

export const useApp = create<AppState>()((set, get) => {
  function applyEvents(events: SessionEvent[]): void {
    set((state) => {
      let sessions = state.sessions
      let views = state.views
      let activeId = state.activeId
      let previewSessions = state.previewSessions
      let queuedAttachments = state.queuedAttachments
      let ui = state.ui
      for (const event of events) {
        if (event.type === 'meta') {
          sessions = { ...sessions, [event.session.id]: event.session }
          if (event.session.unread && event.session.id === activeId && document.hasFocus()) {
            const id = event.session.id
            queueMicrotask(() => void invoke('sessions.update', id, { unread: false }).catch(() => {}))
          }
          continue
        }
        if (event.type === 'removed') {
          const { [event.sessionId]: _gone, ...rest } = sessions
          sessions = rest
          const { [event.sessionId]: _view, ...restViews } = views
          views = restViews
          if (event.sessionId in previewSessions) {
            const { [event.sessionId]: _pv, ...restPreview } = previewSessions
            previewSessions = restPreview
          }
          if (event.sessionId in queuedAttachments) {
            const { [event.sessionId]: _qa, ...restQa } = queuedAttachments
            queuedAttachments = restQa
          }
          if (activeId === event.sessionId) activeId = null
          continue
        }
        if (event.type === 'reset') {
          sessions = { ...sessions, [event.sessionId]: event.session }
          const prev = views[event.sessionId] ?? emptyView()
          views = {
            ...views,
            [event.sessionId]: {
              loaded: true,
              transcript: buildTranscript(event.log),
              permissions: [],
              capabilities: prev.capabilities,
              checkpoints: event.checkpoints
            }
          }
          buffered.delete(event.sessionId)
          continue
        }
        const view = views[event.sessionId]
        if (!view) continue
        if (!view.loaded) {
          const pending = buffered.get(event.sessionId) ?? []
          pending.push(event)
          buffered.set(event.sessionId, pending)
          continue
        }
        const next = reduceView(view, event)
        if (next !== view) {
          views = { ...views, [event.sessionId]: next }
          // Auto-pop produced/edited files straight into the Output side pane (keeping active Live Preview undisturbed).
          if (
            event.sessionId === activeId &&
            event.type === 'log' &&
            (event.entry.kind === 'agent' || event.entry.kind === 'sdk') &&
            event.entry.message.type === 'assistant'
          ) {
            const producedToolId = extractProducedFileToolId(event.entry.message.message.content)
            if (producedToolId) {
              ui = { ...ui, ...autoPopProducedFilePane(ui.openRightPanes, ui.rightPane, producedToolId) }
              saveUi(ui)
            } else if (ui.rightPane === null) {
              const madeDir = event.entry.message.message.content.some(
                (b) =>
                  b &&
                  typeof b === 'object' &&
                  (b as { type?: unknown }).type === 'tool_use' &&
                  String((b as { name?: unknown }).name ?? '') === 'MakeDirectory'
              )
              if (madeDir) {
                ui = { ...ui, ...openRightPaneState(ui.openRightPanes, 'files') }
                saveUi(ui)
              }
            }
          }
        }
      }
      if (
        sessions === state.sessions &&
        views === state.views &&
        activeId === state.activeId &&
        previewSessions === state.previewSessions &&
        queuedAttachments === state.queuedAttachments &&
        ui === state.ui
      ) {
        return state
      }
      return { sessions, views, activeId, previewSessions, queuedAttachments, ui }
    })
  }

  function enqueue(event: SessionEvent): void {
    queue.push(event)
    if (frame !== null) return
    frame = requestAnimationFrame(() => {
      frame = null
      const batch = queue
      queue = []
      applyEvents(batch)
    })
  }

  async function guarded<T>(action: () => Promise<T>): Promise<T | null> {
    try {
      return await action()
    } catch (error) {
      get().toast(errorText(error), 'error')
      return null
    }
  }

  return {
    ready: false,
    info: null,
    settings: DEFAULT_SETTINGS,
    auth: null,
    models: [],
    mcp: null,
    browser: null,
    mobile: null,
    processes: [],
    sessions: {},
    views: {},
    activeId: null,
    drafts: {},
    queuedAttachments: {},
    previewSessions: {},
    ui: loadUi(),
    toasts: [],

    async init() {
      if (initStarted) return
      initStarted = true
      listen('session.event', enqueue)
      listen('settings.changed', (settings) => {
        set({ settings })
        void get().refreshModels(false)
      })
      listen('auth.changed', (auth) => {
        set({ auth })
        void get().refreshModels(false)
      })
      listen('mcp.changed', (mcp) => set({ mcp }))
      listen('browser.changed', (browser) => set({ browser }))
      listen('mobile.changed', (mobile) => set({ mobile }))
      listen('browser.action', (action) => {
        const state = get()
        const targetId =
          (action.sessionId && state.sessions[action.sessionId] ? action.sessionId : null) ??
          (state.activeId && state.sessions[state.activeId] ? state.activeId : null) ??
          Object.values(state.sessions).find((s) => !s.archived)?.id ??
          null
        if (!targetId) {
          get().toast('Open or create a session in DRE Code to receive context from Chrome.')
          return
        }
        const attach = async (): Promise<void> => {
          if (state.activeId !== targetId) {
            await get().selectSession(targetId)
          }
          if (action.kind === 'context_file') {
            get().queueComposerContextFile(targetId, action.contextFile)
            get().setUi({ focusComposerTick: get().ui.focusComposerTick + 1 })
            get().toast(`Attached ${action.label} from Chrome.`)
          } else if (action.kind === 'snap_image') {
            get().queueComposerImage(targetId, action.image)
            get().setUi({ focusComposerTick: get().ui.focusComposerTick + 1 })
            get().toast(`Attached screenshot (${action.width}×${action.height}) from Chrome.`)
          } else if (action.kind === 'send_errors') {
            get().setDraft(targetId, action.prompt)
            get().setUi({ focusComposerTick: get().ui.focusComposerTick + 1 })
            get().toast(`Loaded ${action.label} from Chrome into composer.`)
          }
        }
        void attach()
      })
      listen('processes.changed', (processes) => set({ processes }))
      listen('app.openSession', (sessionId) => void get().selectSession(sessionId))
      listen('preview.action', (action) => {
        if (action.kind === 'picked_element') {
          get().queueComposerContextFile(action.sessionId, action.contextFile)
          get().toast(`Picked ${action.selector} from Pop-Out Preview — attached to composer.`)
          return
        }
        if (action.kind === 'snap_image') {
          get().queueComposerImage(action.sessionId, action.image)
          get().toast(`Snapped Pop-Out Preview (${action.width}×${action.height}) — attached to composer.`)
          return
        }
        if (action.kind === 'send_errors') {
          const s = get().sessions[action.sessionId]
          if (s && (s.status === 'running' || s.status === 'awaiting_input')) {
            get().setDraft(action.sessionId, action.prompt)
            get().setUi({ focusComposerTick: get().ui.focusComposerTick + 1 })
            get().toast('Copied Pop-Out Preview errors into composer draft.')
          } else {
            void get()
              .send(action.sessionId, { text: action.prompt })
              .then((ok) => {
                if (ok) get().toast('Sent Pop-Out Preview errors to the agent.')
              })
          }
          return
        }
        if (action.kind === 'dock_back') {
          void get()
            .selectSession(action.sessionId)
            .then(() => {
              get().openPreview(action.target || undefined)
            })
        }
      })
      listen('app.command', (command) => {
        if (command === 'new-session') get().setUi({ newSessionOpen: true })
        else if (command === 'open-settings') get().openSettings()
        else if (command === 'toggle-sidebar') get().setUi({ sidebarCollapsed: !get().ui.sidebarCollapsed })
        else if (command === 'focus-composer') get().setUi({ focusComposerTick: get().ui.focusComposerTick + 1 })
      })
      const [info, settings, auth, list, models, mcp, browser, mobile, processes] = await Promise.all([
        invoke('app.info'),
        invoke('settings.get'),
        invoke('auth.state'),
        invoke('sessions.list'),
        invoke('providers.models').catch(() => [] as ModelInfo[]),
        invoke('mcp.state').catch(() => null),
        invoke('browser.state').catch(() => null),
        invoke('mobile.state').catch(() => null),
        invoke('processes.list').catch(() => [] as BackgroundProcessInfo[])
      ])
      const sessions: Record<string, SessionMeta> = {}
      for (const session of list) sessions[session.id] = session
      set({ ready: true, info, settings, auth, models, mcp, browser, mobile, processes, sessions })
      const first = list.find((session) => !session.archived)
      if (first) await get().selectSession(first.id)
    },

    async refreshModels(force = false) {
      try {
        const models = await invoke(force ? 'providers.refreshModels' : 'providers.models')
        set({ models })
      } catch {
        // ignore
      }
    },

    async selectSession(sessionId) {
      if (sessionId === null) {
        set({ activeId: null })
        return
      }
      if (!get().sessions[sessionId]) return
      set((state) => ({
        activeId: sessionId,
        views: state.views[sessionId] ? state.views : { ...state.views, [sessionId]: emptyView() },
        ui: { ...state.ui, previewPath: null, previewTarget: null, inspectedToolId: null }
      }))
      const existing = get().views[sessionId]
      if (existing?.loaded) {
        if (get().sessions[sessionId]?.unread) void invoke('sessions.update', sessionId, { unread: false }).catch(() => {})
        void invoke('sessions.open', sessionId).catch(() => {})
        return
      }
      const snapshot = await guarded(() => invoke('sessions.open', sessionId))
      if (!snapshot) return
      let view: SessionView = {
        loaded: true,
        transcript: buildTranscript(snapshot.log),
        permissions: snapshot.pendingPermissions,
        capabilities: snapshot.capabilities,
        checkpoints: snapshot.checkpoints ?? []
      }
      for (const event of buffered.get(sessionId) ?? []) view = reduceView(view, event)
      buffered.delete(sessionId)
      set((state) => ({
        sessions: { ...state.sessions, [sessionId]: snapshot.session },
        views: { ...state.views, [sessionId]: view }
      }))
    },

    async createSession(input) {
      const session = await guarded(() => invoke('sessions.create', input))
      if (!session) return null
      set((state) => ({
        sessions: { ...state.sessions, [session.id]: session },
        views: { ...state.views, [session.id]: { ...emptyView(), loaded: true } },
        activeId: session.id,
        ui: {
          ...state.ui,
          newSessionOpen: false,
          previewPath: null,
          previewTarget: null,
          inspectedToolId: null,
          focusComposerTick: state.ui.focusComposerTick + 1
        }
      }))
      return session
    },

    async forkWorktree(sessionId) {
      const forked = await guarded(() => invoke('sessions.forkWorktree', sessionId))
      if (!forked) return null
      set((state) => ({
        sessions: { ...state.sessions, [forked.id]: forked },
        views: state.views[forked.id] ? state.views : { ...state.views, [forked.id]: emptyView() }
      }))
      await get().selectSession(forked.id)
      get().setUi({ focusComposerTick: get().ui.focusComposerTick + 1 })
      get().toast(
        forked.worktree
          ? `Forked into isolated worktree (${forked.worktree.branch})`
          : 'Forked session into worktree.'
      )
      return forked
    },

    async updateSession(sessionId, patch) {
      await guarded(() => invoke('sessions.update', sessionId, patch))
    },

    async deleteSession(sessionId) {
      await guarded(() => invoke('sessions.delete', sessionId))
    },

    async send(sessionId, input) {
      const sent = await guarded(async () => {
        await invoke('sessions.send', sessionId, input)
        return true
      })
      return sent === true
    },

    async interrupt(sessionId) {
      await guarded(() => invoke('sessions.interrupt', sessionId))
    },

    async setPermissionMode(sessionId, mode) {
      await guarded(() => invoke('sessions.setPermissionMode', sessionId, mode))
    },

    async setModel(sessionId, model) {
      await guarded(() => invoke('sessions.setModel', sessionId, model))
    },

    async setEffort(sessionId, effort) {
      await guarded(() => invoke('sessions.setEffort', sessionId, effort))
    },

    async respondPermission(sessionId, requestId, decision) {
      await guarded(() => invoke('sessions.respondPermission', sessionId, requestId, decision))
    },

    async rewind(sessionId, checkpointId, mode) {
      const res = await guarded(() => invoke('sessions.rewind', sessionId, checkpointId, mode))
      if (!res) return null
      set((state) => {
        const prevView = state.views[sessionId] ?? emptyView()
        const nextView: SessionView = {
          loaded: true,
          transcript: buildTranscript(res.log),
          permissions: mode === 'files_only' ? prevView.permissions : [],
          capabilities: prevView.capabilities,
          checkpoints: res.checkpoints
        }
        const drafts =
          res.restoredPrompt && mode !== 'files_only'
            ? { ...state.drafts, [sessionId]: res.restoredPrompt }
            : state.drafts
        const ui =
          res.restoredPrompt && mode !== 'files_only'
            ? { ...state.ui, focusComposerTick: state.ui.focusComposerTick + 1 }
            : state.ui
        return {
          sessions: { ...state.sessions, [sessionId]: res.session },
          views: { ...state.views, [sessionId]: nextView },
          drafts,
          ui
        }
      })
      const fileSummary: string[] = []
      if (res.restoredFiles > 0) fileSummary.push(`${res.restoredFiles} restored`)
      if (res.deletedFiles > 0) fileSummary.push(`${res.deletedFiles} removed`)
      if (mode === 'chat_only') {
        get().toast('Chat rewound to this turn.')
      } else if (fileSummary.length > 0) {
        get().toast(
          mode === 'both'
            ? `Rewound chat & files (${fileSummary.join(', ')}).`
            : `Restored files (${fileSummary.join(', ')}).`
        )
      } else {
        get().toast(mode === 'both' ? 'Rewound chat to this turn.' : 'No tracked file changes needed restoring.')
      }
      return res
    },

    async updateSettings(patch) {
      const settings = await guarded(() => invoke('settings.update', patch))
      if (settings) set({ settings })
    },

    setDraft(sessionId, text) {
      set((state) => (state.drafts[sessionId] === text ? state : { drafts: { ...state.drafts, [sessionId]: text } }))
    },

    queueComposerImage(sessionId, image) {
      const item: QueuedComposerAttachment = {
        id: `qa-${++queuedAttachmentCounter}`,
        kind: 'image',
        image
      }
      set((state) => {
        const list = state.queuedAttachments[sessionId] ?? []
        const ui = { ...state.ui, focusComposerTick: state.ui.focusComposerTick + 1 }
        return {
          queuedAttachments: { ...state.queuedAttachments, [sessionId]: [...list, item] },
          ui
        }
      })
    },

    queueComposerContextFile(sessionId, file) {
      const item: QueuedComposerAttachment = {
        id: `qa-${++queuedAttachmentCounter}`,
        kind: 'contextFile',
        contextFile: file
      }
      set((state) => {
        const list = state.queuedAttachments[sessionId] ?? []
        const ui = { ...state.ui, focusComposerTick: state.ui.focusComposerTick + 1 }
        return {
          queuedAttachments: { ...state.queuedAttachments, [sessionId]: [...list, item] },
          ui
        }
      })
    },

    drainComposerAttachments(sessionId) {
      const current = get().queuedAttachments[sessionId]
      if (!current || current.length === 0) return []
      set((state) => {
        if (!(sessionId in state.queuedAttachments)) return state
        const { [sessionId]: _removed, ...rest } = state.queuedAttachments
        return { queuedAttachments: rest }
      })
      return current
    },

    setUi(patch) {
      set((state) => {
        const ui = { ...state.ui, ...patch }
        if (patch.rightPane && !patch.openRightPanes && !ui.openRightPanes.includes(patch.rightPane)) {
          ui.openRightPanes = [...ui.openRightPanes, patch.rightPane]
        }
        saveUi(ui)
        return { ui }
      })
    },

    openRightPane(id) {
      set((state) => {
        const ui = { ...state.ui, ...openRightPaneState(state.ui.openRightPanes, id) }
        saveUi(ui)
        return { ui }
      })
    },

    closeRightPane(id) {
      set((state) => {
        const ui = { ...state.ui, ...closeRightPaneState(state.ui.openRightPanes, state.ui.rightPane, id) }
        saveUi(ui)
        return { ui }
      })
    },

    closeAllRightPanes() {
      set((state) => {
        const ui = { ...state.ui, rightPane: null, openRightPanes: [] }
        saveUi(ui)
        return { ui }
      })
    },

    inspectTool(toolId) {
      set((state) => {
        const ui = {
          ...state.ui,
          ...openRightPaneState(state.ui.openRightPanes, 'output'),
          inspectedToolId: toolId
        }
        saveUi(ui)
        return { ui }
      })
    },

    openSettings(tab) {
      set((state) => ({ ui: { ...state.ui, settingsOpen: true, settingsTab: tab ?? state.ui.settingsTab } }))
    },

    openGuide(section) {
      set((state) => ({
        ui: {
          ...state.ui,
          guideOpen: true,
          guideSection: section ?? state.ui.guideSection
        }
      }))
    },

    openPromptLibrary() {
      set((state) => ({ ui: { ...state.ui, promptLibraryOpen: true } }))
    },

    showFile(path) {
      set((state) => {
        const ui = { ...state.ui, ...openRightPaneState(state.ui.openRightPanes, 'files'), previewPath: path }
        saveUi(ui)
        return { ui }
      })
    },

    openPreview(target) {
      set((state) => {
        const ui = {
          ...state.ui,
          ...openRightPaneState(state.ui.openRightPanes, 'preview'),
          ...(target !== undefined ? { previewTarget: target } : {})
        }
        saveUi(ui)
        if (target && target.trim() && state.activeId) {
          const sid = state.activeId
          return {
            ui,
            previewSessions: {
              ...state.previewSessions,
              [sid]: openPreviewTabState(state.previewSessions[sid], target, nextPreviewTabId)
            }
          }
        }
        return { ui }
      })
    },

    selectPreviewTab(sessionId, tabId) {
      set((state) => {
        const current = state.previewSessions[sessionId]
        if (!current) return state
        return {
          previewSessions: {
            ...state.previewSessions,
            [sessionId]: { ...current, activeTabId: tabId }
          }
        }
      })
    },

    closePreviewTab(sessionId, tabId) {
      set((state) => ({
        previewSessions: {
          ...state.previewSessions,
          [sessionId]: closePreviewTabState(state.previewSessions[sessionId], tabId)
        }
      }))
    },

    updatePreviewTab(sessionId, tabId, target) {
      set((state) => ({
        previewSessions: {
          ...state.previewSessions,
          [sessionId]: updatePreviewTabState(state.previewSessions[sessionId], tabId, target, nextPreviewTabId)
        }
      }))
    },

    closeAllPreviewTabs(sessionId) {
      set((state) => ({
        previewSessions: {
          ...state.previewSessions,
          [sessionId]: { tabs: [], activeTabId: null, dismissedDefaults: true }
        }
      }))
    },

    async stopProcess(processId) {
      await guarded(() => invoke('processes.stop', processId))
    },

    async removeProcess(processId) {
      await guarded(() => invoke('processes.remove', processId))
    },

    toast(text, level = 'info') {
      const id = ++toastCounter
      set((state) => ({ toasts: [...state.toasts.slice(-3), { id, level, text }] }))
      setTimeout(() => get().dismissToast(id), level === 'error' ? 8000 : 4000)
    },

    dismissToast(id) {
      set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) }))
    }
  }
})

function reduceView(view: SessionView, event: SessionEvent): SessionView {
  switch (event.type) {
    case 'log': {
      if (event.entry.seq <= view.transcript.lastSeq) return view
      const transcript = applyEntry(view.transcript, event.entry)
      return transcript === view.transcript ? view : { ...view, transcript }
    }
    case 'partial': {
      const transcript = applyPartial(view.transcript, event.message)
      return transcript === view.transcript ? view : { ...view, transcript }
    }
    case 'permission_request':
      if (view.permissions.some((request) => request.requestId === event.request.requestId)) return view
      return { ...view, permissions: [...view.permissions, event.request] }
    case 'permission_closed': {
      const permissions = view.permissions.filter((request) => request.requestId !== event.requestId)
      return permissions.length === view.permissions.length ? view : { ...view, permissions }
    }
    case 'capabilities':
      return { ...view, capabilities: event.capabilities }
    case 'checkpoints':
      return { ...view, checkpoints: event.checkpoints }
    default:
      return view
  }
}

// ---------------------------------------------------------------- selectors

const EMPTY_VIEW: SessionView = emptyView()

export function useSession(sessionId: string | null): SessionMeta | null {
  return useApp((state) => (sessionId ? (state.sessions[sessionId] ?? null) : null))
}

export function useView(sessionId: string): SessionView {
  return useApp((state) => state.views[sessionId] ?? EMPTY_VIEW)
}

export function shortenHome(path: string, homeDir: string | undefined): string {
  if (!homeDir) return path
  const norm = path.replace(/\\/g, '/')
  const home = homeDir.replace(/\\/g, '/')
  return norm.toLowerCase().startsWith(home.toLowerCase()) ? `~${norm.slice(home.length)}` : norm
}

export function folderName(path: string): string {
  const parts = path.replace(/\\/g, '/').replace(/\/+$/, '').split('/')
  return parts[parts.length - 1] || path
}
