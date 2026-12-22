// The IPC contract between the renderer and the main process.
// `DreInvoke` maps every request channel to its handler signature; `DreEvents`
// maps every push channel to its payload. The preload bridge, the main-process
// router and the renderer client are all typed from these two maps.

import type {
  AppInfo,
  AuthState,
  BackgroundProcessInfo,
  BrowserBridgeStatus,
  BrowserExtensionAction,
  BrowserPairingInfo,
  CheckpointSummary,
  CreateSessionInput,
  DiagnosticExportResult,
  DiagnosticsSummary,
  DirEntry,
  EffortLevel,
  FileContent,
  FileDiff,
  GitBranchList,
  GitCommitResult,
  GitDiffScope,
  GitPrInput,
  GitPrResult,
  GitStatus,
  GitSyncResult,
  LogEntry,
  McpConfigSnippet,
  McpHubState,
  MobileBridgeStatus,
  MobilePairingInfo,
  ModelInfo,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
  PermissionRule,
  PickedContextFile,
  PreviewCaptureRect,
  PreviewCaptureResult,
  PreviewInfo,
  PreviewPopoutAction,
  PreviewPopoutResult,
  ProfileExportResult,
  ProfileImportResult,
  RendererErrorReport,
  RewindMode,
  RewindResult,
  SessionCapabilities,
  SessionEvent,
  SessionMeta,
  Settings,
  TerminalDataEvent,
  TerminalExitEvent,
  TerminalInfo,
  UpdateCheckResult,
  UpdateSessionInput,
  UserInput,
  WorktreeCompareInfo,
  WorktreeMergeResult
} from './types'

export interface SessionSnapshot {
  session: SessionMeta
  log: LogEntry[]
  pendingPermissions: PermissionRequest[]
  capabilities: SessionCapabilities | null
  checkpoints: CheckpointSummary[]
}

export interface DreInvoke {
  // app
  'app.info': () => AppInfo
  'app.pickDirectory': () => string | null
  'app.pickDirectories': () => string[]
  'app.pickFiles': () => PickedContextFile[]
  'app.openExternal': (url: string) => void
  'app.revealPath': (sessionId: string, relPath: string) => void
  'app.setTitleBarTheme': (theme: 'dark' | 'light') => void
  'app.checkForUpdates': () => UpdateCheckResult
  'sync.exportProfile': () => ProfileExportResult
  'sync.importProfile': () => ProfileImportResult

  // settings, providers and credentials
  'settings.get': () => Settings
  'settings.update': (patch: Partial<Settings>) => Settings
  'auth.state': () => AuthState
  'auth.setApiKey': (providerId: string, apiKey: string) => AuthState
  'auth.clearApiKey': (providerId: string) => AuthState
  'providers.models': () => ModelInfo[]
  'providers.refreshModels': () => ModelInfo[]

  // permission rules
  'rules.list': () => PermissionRule[]
  'rules.delete': (ruleId: string) => PermissionRule[]

  // MCP Hub (incoming workspace server + outgoing client servers)
  'mcp.state': () => McpHubState
  'mcp.snippet': (sessionId: string | null) => McpConfigSnippet
  'mcp.reconnectClients': () => McpHubState

  // sessions
  'sessions.list': () => SessionMeta[]
  'sessions.create': (input: CreateSessionInput) => SessionMeta
  'sessions.update': (sessionId: string, patch: UpdateSessionInput) => SessionMeta
  'sessions.delete': (sessionId: string) => void
  'sessions.open': (sessionId: string) => SessionSnapshot
  'sessions.send': (sessionId: string, input: UserInput) => void
  'sessions.interrupt': (sessionId: string) => void
  'sessions.setPermissionMode': (sessionId: string, mode: PermissionMode) => SessionMeta
  'sessions.setModel': (sessionId: string, model: string | null) => SessionMeta
  'sessions.setEffort': (sessionId: string, effort: EffortLevel | null) => SessionMeta
  'sessions.respondPermission': (sessionId: string, requestId: string, decision: PermissionDecision) => void
  'sessions.readAttachment': (sessionId: string, attachmentId: string) => string | null
  'sessions.importLegacy': () => { imported: number; skipped: number }
  'sessions.importFromDirectory': () => { imported: number; skipped: number } | null
  'sessions.checkpoints': (sessionId: string) => CheckpointSummary[]
  'sessions.rewind': (sessionId: string, checkpointId: string, mode: RewindMode) => RewindResult
  'sessions.forkWorktree': (sessionId: string, title?: string) => SessionMeta

  // git
  'git.status': (sessionId: string) => GitStatus
  'git.fileDiff': (sessionId: string, path: string, scope?: GitDiffScope) => FileDiff
  'git.init': (sessionId: string) => GitStatus
  'git.stage': (sessionId: string, paths?: string[]) => GitStatus
  'git.unstage': (sessionId: string, paths?: string[]) => GitStatus
  'git.discard': (sessionId: string, path: string) => GitStatus
  'git.stageHunk': (sessionId: string, path: string, hunkIndex: number) => GitStatus
  'git.unstageHunk': (sessionId: string, path: string, hunkIndex: number) => GitStatus
  'git.discardHunk': (sessionId: string, path: string, hunkIndex: number) => GitStatus
  'git.commit': (sessionId: string, message: string) => GitCommitResult
  'git.branches': (sessionId: string) => GitBranchList
  'git.switchBranch': (sessionId: string, branch: string, create?: boolean) => GitStatus
  'git.suggestCommitMessage': (sessionId: string) => string
  'git.push': (sessionId: string) => GitSyncResult
  'git.pull': (sessionId: string) => GitSyncResult
  'git.createPr': (sessionId: string, input: GitPrInput) => GitPrResult
  'git.compareWorktree': (sessionId: string) => WorktreeCompareInfo | null
  'git.mergeWorktree': (sessionId: string) => WorktreeMergeResult

  // files
  'fs.listDir': (sessionId: string, relPath: string) => DirEntry[]
  'fs.readFile': (sessionId: string, relPath: string) => FileContent
  'fs.searchFiles': (sessionId: string, query: string, limit: number) => string[]

  // live preview
  'preview.info': (sessionId: string) => PreviewInfo
  'preview.capture': (rect: PreviewCaptureRect) => PreviewCaptureResult
  'preview.popout': (sessionId: string, target: string) => PreviewPopoutResult
  'preview.setAlwaysOnTop': (alwaysOnTop: boolean) => boolean
  'preview.relayAction': (action: PreviewPopoutAction) => void

  // terminal
  'terminal.create': (sessionId: string, cols: number, rows: number) => TerminalInfo
  'terminal.write': (terminalId: string, data: string) => void
  'terminal.resize': (terminalId: string, cols: number, rows: number) => void
  'terminal.kill': (terminalId: string) => void

  // background processes / dev servers
  'processes.list': (sessionId?: string) => BackgroundProcessInfo[]
  'processes.stop': (processId: string) => boolean
  'processes.remove': (processId: string) => void

  // voice
  'voice.warmup': () => { ok: boolean }
  'voice.transcribe': (pcm16Base64: string) => { text: string; engine: string }
  'voice.synthesize': (text: string, voiceId?: string) => { audioBase64: string; mimeType: string; engine: string }

  // Chrome browser bridge
  'browser.state': () => BrowserBridgeStatus
  'browser.pairing': () => BrowserPairingInfo
  'browser.openExtensionFolder': () => void
  'browser.rotateToken': () => BrowserPairingInfo

  // Diagnostics & local error logging
  'diagnostics.logRendererError': (report: RendererErrorReport) => void
  'diagnostics.summary': () => DiagnosticsSummary
  'diagnostics.exportReport': () => DiagnosticExportResult
  'diagnostics.openLogsFolder': () => void

  // Mobile companion bridge (Android & iOS)
  'mobile.state': () => MobileBridgeStatus
  'mobile.pairing': (preferredHost?: string) => MobilePairingInfo
  'mobile.rotateToken': () => MobilePairingInfo
  'mobile.revokeDevice': (deviceId: string) => MobileBridgeStatus
}

export interface DreEvents {
  'session.event': SessionEvent
  'settings.changed': Settings
  'auth.changed': AuthState
  'mcp.changed': McpHubState
  'terminal.data': TerminalDataEvent
  'terminal.exit': TerminalExitEvent
  'processes.changed': BackgroundProcessInfo[]
  'app.command': AppCommand
  /** Ask the renderer to show this session (a notification was clicked or external MCP opened it). */
  'app.openSession': string
  /** Actions relayed from a detached Pop-Out Live Preview window back to the main window. */
  'preview.action': PreviewPopoutAction
  /** Live Chrome extension bridge connection/tab state changes. */
  'browser.changed': BrowserBridgeStatus
  /** Context pushed from the Chrome extension (page, element, screenshot, console errors). */
  'browser.action': BrowserExtensionAction
  /** Live Mobile companion bridge state and connected device changes. */
  'mobile.changed': MobileBridgeStatus
}

/** Commands the main process can push to the renderer (menus, shortcuts). */
export type AppCommand = 'new-session' | 'open-settings' | 'toggle-sidebar' | 'focus-composer'

export type InvokeChannel = keyof DreInvoke
export type EventChannel = keyof DreEvents

export const INVOKE_CHANNELS: readonly InvokeChannel[] = [
  'app.info',
  'app.pickDirectory',
  'app.pickDirectories',
  'app.pickFiles',
  'app.openExternal',
  'app.revealPath',
  'app.setTitleBarTheme',
  'app.checkForUpdates',
  'sync.exportProfile',
  'sync.importProfile',
  'settings.get',
  'settings.update',
  'auth.state',
  'auth.setApiKey',
  'auth.clearApiKey',
  'providers.models',
  'providers.refreshModels',
  'rules.list',
  'rules.delete',
  'mcp.state',
  'mcp.snippet',
  'mcp.reconnectClients',
  'sessions.list',
  'sessions.create',
  'sessions.update',
  'sessions.delete',
  'sessions.open',
  'sessions.send',
  'sessions.interrupt',
  'sessions.setPermissionMode',
  'sessions.setModel',
  'sessions.setEffort',
  'sessions.respondPermission',
  'sessions.readAttachment',
  'sessions.importLegacy',
  'sessions.importFromDirectory',
  'sessions.checkpoints',
  'sessions.rewind',
  'sessions.forkWorktree',
  'git.status',
  'git.fileDiff',
  'git.init',
  'git.stage',
  'git.unstage',
  'git.discard',
  'git.stageHunk',
  'git.unstageHunk',
  'git.discardHunk',
  'git.commit',
  'git.branches',
  'git.switchBranch',
  'git.suggestCommitMessage',
  'git.push',
  'git.pull',
  'git.createPr',
  'git.compareWorktree',
  'git.mergeWorktree',
  'fs.listDir',
  'fs.readFile',
  'fs.searchFiles',
  'preview.info',
  'preview.capture',
  'preview.popout',
  'preview.setAlwaysOnTop',
  'preview.relayAction',
  'terminal.create',
  'terminal.write',
  'terminal.resize',
  'terminal.kill',
  'processes.list',
  'processes.stop',
  'processes.remove',
  'voice.warmup',
  'voice.transcribe',
  'voice.synthesize',
  'browser.state',
  'browser.pairing',
  'browser.openExtensionFolder',
  'browser.rotateToken',
  'diagnostics.logRendererError',
  'diagnostics.summary',
  'diagnostics.exportReport',
  'diagnostics.openLogsFolder',
  'mobile.state',
  'mobile.pairing',
  'mobile.rotateToken',
  'mobile.revokeDevice'
]

export const EVENT_CHANNELS: readonly EventChannel[] = [
  'session.event',
  'settings.changed',
  'auth.changed',
  'mcp.changed',
  'terminal.data',
  'terminal.exit',
  'processes.changed',
  'app.command',
  'app.openSession',
  'preview.action',
  'browser.changed',
  'browser.action',
  'mobile.changed'
]

/** Prefix that keeps DRE Code channels apart from anything else on ipcMain. */
export const CHANNEL_PREFIX = 'dre:'

/** What the preload script exposes on `window.dre`. */
export interface DreBridge {
  invoke<K extends InvokeChannel>(
    channel: K,
    ...args: Parameters<DreInvoke[K]>
  ): Promise<ReturnType<DreInvoke[K]>>
  on<K extends EventChannel>(channel: K, listener: (payload: DreEvents[K]) => void): () => void
}
