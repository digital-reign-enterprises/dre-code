import { app, BrowserWindow, Menu, Notification } from 'electron'
import { CHANNEL_PREFIX, type DreEvents, type EventChannel } from '@shared/ipc'
import type { McpHubState } from '@shared/types'
import { createMockBackend } from './agent/mock-backend'
import { createNativeBackendFactory } from './agent/native-backend'
import { SessionManager } from './agent/session-manager'
import { registerIpc } from './ipc'
import { McpClientManager } from './mcp/mcp-client-manager'
import { McpWorkspaceServer } from './mcp/mcp-workspace-server'
import { paths } from './paths'
import { PermissionRuleEngine } from './permissions/rule-engine'
import { ProviderRegistry } from './providers/provider-registry'
import { CheckpointService } from './services/checkpoints'
import { FileService } from './services/files'
import { GitService } from './services/git'
import { PreviewServer } from './services/preview-server'
import { PreviewWindowManager } from './services/preview-windows'
import { BackgroundProcessService } from './services/processes'
import { TerminalService } from './services/terminals'
import { VoiceService } from './services/voice'
import { SettingsStore } from './settings'
import { WorkspaceToolRegistry } from './tools/registry'
import { createSystemTray, type SystemTrayHandle } from './tray'
import { createMainWindow, resolveAppIconPath } from './window'

const mock = process.env.DRE_CODE_MOCK === '1'

// Tests point the app at a throwaway data folder before the single-instance lock.
if (process.env.DRE_CODE_USER_DATA) app.setPath('userData', process.env.DRE_CODE_USER_DATA)

let mainWindow: BrowserWindow | null = null
let tray: SystemTrayHandle | null = null
let isQuitting = false
let previewWindows: PreviewWindowManager | null = null

function send<K extends EventChannel>(channel: K, payload: DreEvents[K]): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(CHANNEL_PREFIX + channel, payload)
  }
  if (previewWindows && (channel === 'session.event' || channel === 'settings.changed')) {
    for (const win of previewWindows.allWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(CHANNEL_PREFIX + channel, payload)
      }
    }
  }
}

function focusWindow(): void {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

async function main(): Promise<void> {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }
  app.on('second-instance', focusWindow)
  app.setAppUserModelId('com.dre.code')

  await app.whenReady()
  Menu.setApplicationMenu(null)

  const settings = new SettingsStore()
  await settings.load()

  const git = new GitService(paths.worktreesDir)
  const files = new FileService()
  const checkpoints = new CheckpointService(files, (sessionId, list) =>
    send('session.event', { type: 'checkpoints', sessionId, checkpoints: list })
  )
  const voice = new VoiceService(settings)
  const terminals = new TerminalService({
    data: (event) => send('terminal.data', event),
    exit: (event) => send('terminal.exit', event)
  })
  const processes = new BackgroundProcessService((list) => send('processes.changed', list))

  const rules = new PermissionRuleEngine(
    () => settings.get().permissionRules,
    async (permissionRules) => {
      await settings.update({ permissionRules })
    }
  )

  const tools = new WorkspaceToolRegistry(files, rules, processes)
  const providers = new ProviderRegistry(settings)
  const mcpClients = new McpClientManager()

  // Initial local server discovery & outgoing MCP connection sync in background.
  if (!mock) {
    void providers.listModels(true).catch(() => {})
    void mcpClients.sync(settings.get().mcpServers).catch(() => {})
  }

  const nativeFactory = createNativeBackendFactory({
    providers,
    tools,
    mcpClients,
    git,
    appVersion: app.getVersion()
  })

  let lastActiveSessionId: string | null = null

  const sessions = new SessionManager({
    settings,
    tools,
    checkpoints,
    mock,
    backendFactory: mock ? createMockBackend : nativeFactory,
    emit: (event) => send('session.event', event),
    notify: (session, kind, body) => {
      if (!settings.get().notifications || !Notification.isSupported()) return
      if (mainWindow?.isFocused()) return
      const notification = new Notification({
        title: kind === 'needs_input' ? `${session.title} is waiting` : session.title,
        body,
        icon: resolveAppIconPath(),
        silent: kind === 'done'
      })
      notification.on('click', () => {
        focusWindow()
        send('app.openSession', session.id)
      })
      notification.show()
    },
    createWorktree: (repoDir, sessionId) => git.createWorktree(repoDir, sessionId),
    removeWorktreeIfClean: (worktree) => git.removeWorktreeIfClean(worktree),
    onSessionRemoved: (sessionId) => {
      terminals.killForSession(sessionId)
      processes.stopForSession(sessionId)
      previewWindows?.closeForSession(sessionId)
      if (lastActiveSessionId === sessionId) lastActiveSessionId = null
    },
    onRulesCleanup: (sessionId) => rules.clearSession(sessionId)
  })
  await sessions.load()

  const mcpWorkspace = new McpWorkspaceServer(settings, sessions, git)
  mcpWorkspace.setActiveSessionGetter(() => lastActiveSessionId)
  await mcpWorkspace.sync()

  const preview = new PreviewServer(
    files,
    (sessionId, relPath) => sessions.resolveTargetFolder(sessionId, relPath),
    (sessionId) => ({ cwd: sessions.cwdOf(sessionId), additionalDirs: sessions.additionalDirsOf(sessionId) })
  )
  previewWindows = new PreviewWindowManager()

  const pushMcpState = (): void => {
    const state: McpHubState = {
      workspaceServer: mcpWorkspace.status(),
      clientServers: mcpClients.statuses()
    }
    send('mcp.changed', state)
  }

  mcpClients.on('change', pushMcpState)
  mcpWorkspace.on('change', pushMcpState)

  settings.on('change', (next) => {
    send('settings.changed', next)
    tray?.refreshMenu()
    void mcpWorkspace.sync()
    if (!mock) void mcpClients.sync(next.mcpServers)
  })
  settings.on('auth', (state) => send('auth.changed', state))

  registerIpc({
    window: () => mainWindow,
    settings,
    providers,
    rules,
    mcpClients,
    mcpWorkspace,
    sessions,
    git,
    files,
    terminals,
    preview,
    previewWindows,
    focusMainWindow: focusWindow,
    emitPreviewAction: (action) => send('preview.action', action),
    processes,
    voice,
    mock,
    onActiveSessionObserved: (sessionId) => {
      lastActiveSessionId = sessionId
    }
  })

  const open = (): void => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      focusWindow()
      return
    }
    mainWindow = createMainWindow()
    mainWindow.on('close', (event) => {
      if (!isQuitting && !mock && process.platform !== 'darwin' && settings.get().closeToTray && tray) {
        event.preventDefault()
        mainWindow?.hide()
      }
    })
    mainWindow.on('closed', () => {
      mainWindow = null
    })
  }
  open()

  if (!mock) {
    tray = createSystemTray({
      settings,
      onShowWindow: () => open(),
      onNewSession: () => {
        open()
        send('app.command', 'new-session')
      },
      onOpenSettings: () => {
        open()
        send('app.command', 'open-settings')
      },
      onQuit: () => {
        isQuitting = true
        app.quit()
      }
    })
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) open()
    else focusWindow()
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && (isQuitting || mock || !settings.get().closeToTray || !tray)) {
      app.quit()
    }
  })

  let cleanedUp = false
  app.on('before-quit', (event) => {
    isQuitting = true
    if (cleanedUp) return
    event.preventDefault()
    tray?.destroy()
    tray = null
    terminals.dispose()
    processes.dispose()
    previewWindows?.closeAll()
    void Promise.allSettled([
      voice.dispose(),
      preview.stop(),
      sessions.dispose(),
      mcpWorkspace.stop(),
      mcpClients.dispose()
    ]).finally(() => {
      cleanedUp = true
      app.quit()
    })
  })
}

void main().catch((error) => {
  console.error('[dre-code] failed to start', error)
  app.exit(1)
})
