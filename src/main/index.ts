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
import { DiagnosticLogger } from './services/logger'
import { BackgroundProcessService } from './services/processes'
import { BrowserBridgeService } from './services/browser-bridge'
import { MobileBridgeService, isPathInsideWorkspace } from './services/mobile-bridge'
import { TerminalService } from './services/terminals'
import { VoiceService } from './services/voice'
import { SettingsStore } from './settings'
import { WorkspaceToolRegistry } from './tools/registry'
import { createSystemTray, type SystemTrayHandle } from './tray'
import { createMainWindow, resolveAppIconPath } from './window'

const mock = process.env.DRE_CODE_MOCK === '1'

// Tests point the app at a throwaway data folder before the single-instance lock.
if (process.env.DRE_CODE_USER_DATA) app.setPath('userData', process.env.DRE_CODE_USER_DATA)

const logger = new DiagnosticLogger({ logDir: paths.logsDir() })

process.on('uncaughtException', (error) => {
  logger.error('main:uncaughtException', error.message || 'Uncaught exception', error)
})

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason)
  logger.error('main:unhandledRejection', msg || 'Unhandled promise rejection', reason)
})

app.on('render-process-gone', (_event, _webContents, details) => {
  logger.error('electron:render-process-gone', `reason=${details.reason} exitCode=${details.exitCode}`)
})

app.on('child-process-gone', (_event, details) => {
  if (details.reason !== 'clean-exit') {
    logger.warn('electron:child-process-gone', `type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`)
  }
})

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
  logger.info('app', `DRE Code v${app.getVersion()} starting on ${process.platform}/${process.arch} (mock=${mock})`)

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
  const processes = new BackgroundProcessService((list) => {
    send('processes.changed', list)
    mobileBridge?.broadcastProcesses(list)
  })

  const rules = new PermissionRuleEngine(
    () => settings.get().permissionRules,
    async (permissionRules) => {
      await settings.update({ permissionRules })
    }
  )

  const browserBridge = new BrowserBridgeService(settings, app.getVersion())
  const tools = new WorkspaceToolRegistry(files, rules, processes, browserBridge)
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
  let mobileBridge: MobileBridgeService | null = null

  const sessions = new SessionManager({
    settings,
    tools,
    checkpoints,
    mock,
    backendFactory: mock ? createMockBackend : nativeFactory,
    emit: (event) => {
      send('session.event', event)
      mobileBridge?.broadcastSessionEvent(event)
    },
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
  await browserBridge.sync()

  mobileBridge = new MobileBridgeService(
    {
      enabled: () => settings.get().mobileBridgeEnabled,
      port: () => settings.get().mobileBridgePort,
      pairToken: () => settings.mobileBridgeToken(),
      rotatePairToken: () => settings.rotateMobileToken()
    },
    paths.userData(),
    app.getVersion(),
    {
      listSessions: () => sessions.list(),
      openSession: async (sessionId) => {
        const [snapshot, list] = await Promise.all([
          sessions.open(sessionId),
          checkpoints.list(sessionId)
        ])
        return {
          ...snapshot,
          checkpoints: Array.isArray(list) ? list : []
        }
      },
      createSession: (input) => sessions.create(input as unknown as Parameters<SessionManager['create']>[0]),
      sendToSession: (sessionId, input) => sessions.send(sessionId, input),
      interruptSession: (sessionId) => sessions.interrupt(sessionId),
      setPermissionMode: (sessionId, mode) => sessions.setPermissionMode(sessionId, mode),
      setModel: (sessionId, model) => sessions.setModel(sessionId, model),
      setEffort: (sessionId, effort) => sessions.setEffort(sessionId, effort),
      respondPermission: (sessionId, requestId, decision) => sessions.respondPermission(sessionId, requestId, decision),
      listCheckpoints: (sessionId) => checkpoints.list(sessionId),
      rewindSession: (sessionId, checkpointId, mode) => sessions.rewind(sessionId, checkpointId, mode),
      listModels: () => providers.listModels(),
      listDir: (sessionId, relPath) => files.listDir(sessions.cwdOf(sessionId), relPath),
      readFile: (sessionId, relPath) => files.readFile(sessions.cwdOf(sessionId), relPath),
      searchFiles: (sessionId, query, limit) => files.searchFiles(sessions.cwdOf(sessionId), query, limit),
      gitStatus: (sessionId) => git.status(sessions.cwdOf(sessionId)),
      gitFileDiff: (sessionId, filePath, scope) => git.fileDiff(sessions.cwdOf(sessionId), filePath, scope),
      gitStage: (sessionId, targetPaths) => git.stage(sessions.cwdOf(sessionId), targetPaths),
      gitUnstage: (sessionId, targetPaths) => git.unstage(sessions.cwdOf(sessionId), targetPaths),
      gitCommit: (sessionId, message) => git.commit(sessions.cwdOf(sessionId), message),
      gitSuggestCommitMessage: (sessionId) => git.generateCommitDraft(sessions.cwdOf(sessionId)),
      gitPush: (sessionId) => git.push(sessions.cwdOf(sessionId)),
      gitPull: (sessionId) => git.pull(sessions.cwdOf(sessionId)),
      gitBranches: (sessionId) => git.listBranches(sessions.cwdOf(sessionId)),
      gitSwitchBranch: (sessionId, branch, create) => git.switchBranch(sessions.cwdOf(sessionId), branch, create),
      listProcesses: (sessionId) => processes.list(sessionId),
      stopProcess: (processId) => processes.stop(processId),
      transcribeVoice: (pcm16Base64) => voice.transcribePcm16k(pcm16Base64),
      synthesizeVoice: (text, voiceId) => voice.synthesizeSpeech(text, voiceId),
      isWorkspaceAllowed: (cwd) => {
        const knownRoots = [
          ...settings.get().recentProjects,
          ...sessions.list().filter((s) => !s.archived).map((s) => s.cwd)
        ]
        return knownRoots.some((root) => root && isPathInsideWorkspace(cwd, root))
      }
    }
  )
  mobileBridge.on('change', (status) => send('mobile.changed', status))
  await mobileBridge.sync()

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
    void browserBridge.sync()
    void mobileBridge?.sync()
    if (!mock) void mcpClients.sync(next.mcpServers)
  })
  settings.on('auth', (state) => send('auth.changed', state))

  browserBridge.on('change', (status) => send('browser.changed', status))
  browserBridge.on('policy', (policy) => {
    if (JSON.stringify(policy) !== JSON.stringify(settings.get().browserPolicy)) {
      void settings.update({ browserPolicy: policy })
    }
  })
  browserBridge.on('context', (push) => {
    const targetSessionId = lastActiveSessionId ?? sessions.list().find((s) => !s.archived)?.id ?? null
    if (push.kind === 'page') {
      const content = [
        `URL: ${push.url}`,
        `Title: ${push.title}`,
        ...(push.selection ? [`\nSelected text:\n${push.selection}`] : []),
        ...(push.text ? [`\nVisible page text:\n${push.text}`] : [])
      ].join('\n')
      send('browser.action', {
        kind: 'context_file',
        sessionId: targetSessionId,
        label: push.title || push.url || 'Chrome Page',
        contextFile: {
          name: `chrome-page-${Date.now().toString(36)}.txt`,
          path: push.url || 'chrome://active-tab',
          content,
          size: Buffer.byteLength(content, 'utf8')
        }
      })
    } else if (push.kind === 'element') {
      const content = [
        `URL: ${push.url}`,
        `Title: ${push.title}`,
        `Selector: ${push.selector}`,
        `Tag: <${push.tag}>`,
        ...(push.rect ? [`Dimensions: ${Math.round(push.rect.width)}x${Math.round(push.rect.height)}`] : []),
        ...(push.styles ? [`Computed styles: ${JSON.stringify(push.styles)}`] : []),
        ...(push.text ? [`\nText:\n${push.text}`] : []),
        ...(push.html ? [`\nHTML:\n${push.html}`] : [])
      ].join('\n')
      send('browser.action', {
        kind: 'context_file',
        sessionId: targetSessionId,
        label: push.selector || `<${push.tag}>`,
        contextFile: {
          name: `chrome-element-${Date.now().toString(36)}.txt`,
          path: `${push.url} (${push.selector})`,
          content,
          size: Buffer.byteLength(content, 'utf8')
        }
      })
    } else if (push.kind === 'screenshot') {
      send('browser.action', {
        kind: 'snap_image',
        sessionId: targetSessionId,
        label: push.title || push.url || 'Chrome Screenshot',
        image: {
          name: `chrome-screenshot-${Date.now().toString(36)}.${push.mediaType === 'image/jpeg' ? 'jpg' : 'png'}`,
          mediaType: push.mediaType,
          dataBase64: push.dataBase64
        },
        width: push.width,
        height: push.height
      })
    } else if (push.kind === 'console_errors') {
      const lines = push.entries.map(
        (e) => `[${e.level}] ${e.message}${e.source ? ` (${e.source})` : ''}`
      )
      const prompt = [
        `Please diagnose these console/network errors from Chrome (${push.url}):`,
        '',
        '```',
        ...lines,
        '```'
      ].join('\n')
      send('browser.action', {
        kind: 'send_errors',
        sessionId: targetSessionId,
        label: `${push.entries.length} console/network error${push.entries.length === 1 ? '' : 's'}`,
        prompt
      })
    }
    focusWindow()
  })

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
    browserBridge,
    mobileBridge,
    logger,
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
      browserBridge.stop(),
      mobileBridge?.stop() ?? Promise.resolve(),
      mcpClients.dispose(),
      logger.flush()
    ]).finally(() => {
      cleanedUp = true
      app.quit()
    })
  })
}

void main().catch(async (error) => {
  console.error('[dre-code] failed to start', error)
  logger.error('app:startup', error instanceof Error ? error.message : String(error), error)
  await logger.flush()
  app.exit(1)
})
