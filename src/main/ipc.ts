// Registers every request channel. Each call is checked twice before it reaches a
// service: the sender must be the app's own page, and the arguments must have the
// expected shape. Paths are never taken from the renderer as-is; file, git and
// terminal calls name a session and the folder is looked up here.

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { arch, homedir, release } from 'node:os'
import { basename, extname } from 'node:path'
import { generateText } from 'ai'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { CHANNEL_PREFIX, INVOKE_CHANNELS, type DreInvoke, type InvokeChannel } from '@shared/ipc'
import {
  DEFAULT_BROWSER_POLICY,
  type AppInfo,
  CreateSessionInput,
  DiagnosticLogLevel,
  DiagnosticsSummary,
  GitDiffScope,
  ImageMediaType,
  McpHubState,
  PermissionDecision,
  PermissionMode,
  PermissionScope,
  PickedContextFile,
  PreviewPopoutAction,
  RewindMode,
  UpdateSessionInput,
  UserInput
} from '@shared/types'
import type { SessionManager } from './agent/session-manager'
import type { McpClientManager } from './mcp/mcp-client-manager'
import type { McpWorkspaceServer } from './mcp/mcp-workspace-server'
import type { PermissionRuleEngine } from './permissions/rule-engine'
import type { ProviderRegistry } from './providers/provider-registry'
import type { FileService } from './services/files'
import type { GitService } from './services/git'
import type { PreviewServer } from './services/preview-server'
import type { PreviewWindowManager } from './services/preview-windows'
import { buildGithubBugReportUrl, formatDiagnosticReport, type DiagnosticLogger } from './services/logger'
import {
  buildPortableProfileBundle,
  checkForUpdates,
  mergeImportedProfile,
  readGlobalSkills,
  writeGlobalSkills
} from './services/sync-updates'
import type { BackgroundProcessService } from './services/processes'
import type { BrowserBridgeService } from './services/browser-bridge'
import type { MobileBridgeService } from './services/mobile-bridge'
import type { TerminalService } from './services/terminals'
import type { VoiceService } from './services/voice'
import type { SettingsStore } from './settings'
import { isTrustedSender, setTitleBarTheme } from './window'

export interface IpcDeps {
  window: () => BrowserWindow | null
  settings: SettingsStore
  providers: ProviderRegistry
  rules: PermissionRuleEngine
  mcpClients: McpClientManager
  mcpWorkspace: McpWorkspaceServer
  sessions: SessionManager
  git: GitService
  files: FileService
  terminals: TerminalService
  preview: PreviewServer
  previewWindows: PreviewWindowManager
  focusMainWindow: () => void
  emitPreviewAction: (action: PreviewPopoutAction) => void
  processes: BackgroundProcessService
  voice: VoiceService
  browserBridge?: BrowserBridgeService
  mobileBridge?: MobileBridgeService | null
  logger: DiagnosticLogger
  mock: boolean
  onActiveSessionObserved?: (sessionId: string) => void
}

type Handlers = {
  [K in InvokeChannel]: (...args: Parameters<DreInvoke[K]>) => ReturnType<DreInvoke[K]> | Promise<ReturnType<DreInvoke[K]>>
}

const PERMISSION_MODES: readonly string[] = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']
const PERMISSION_SCOPES: readonly PermissionScope[] = ['once', 'session', 'project', 'always']
const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']

function fail(message: string): never {
  throw new Error(message)
}

function str(value: unknown, max = 4096): string {
  if (typeof value !== 'string' || value.length > max) fail('Invalid argument.')
  return value
}

function int(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) fail('Invalid argument.')
  return value
}

function obj(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('Invalid argument.')
  return value as Record<string, unknown>
}

function mode(value: unknown): PermissionMode {
  if (typeof value !== 'string' || !PERMISSION_MODES.includes(value)) fail('Invalid permission mode.')
  return value as PermissionMode
}

function decision(value: unknown): PermissionDecision {
  const raw = obj(value)
  if (raw.behavior === 'allow') {
    const scope: PermissionScope =
      typeof raw.scope === 'string' && PERMISSION_SCOPES.includes(raw.scope as PermissionScope)
        ? (raw.scope as PermissionScope)
        : 'once'
    return {
      behavior: 'allow',
      scope,
      ...(raw.updatedInput !== undefined ? { updatedInput: obj(raw.updatedInput) } : {}),
      ...(raw.setMode !== undefined ? { setMode: mode(raw.setMode) } : {})
    }
  }
  if (raw.behavior === 'deny') {
    return {
      behavior: 'deny',
      ...(typeof raw.message === 'string' ? { message: raw.message.slice(0, 8000) } : {}),
      ...(raw.interrupt === true ? { interrupt: true } : {})
    }
  }
  return fail('Invalid decision.')
}

export function registerIpc(deps: IpcDeps): void {
  const {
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
    processes,
    voice,
    browserBridge,
    mobileBridge
  } = deps
  let activeSenderWindow: BrowserWindow | null = null

  const hubState = (): McpHubState => ({
    workspaceServer: mcpWorkspace.status(),
    clientServers: mcpClients.statuses()
  })

  const buildDiagnosticsSummary = async (): Promise<DiagnosticsSummary> => {
    const { logDir, logFile } = deps.logger.getPaths()
    const recentLines = await deps.logger.readRecentLines(80)
    const recentErrors = deps.logger.recentErrorLines(10)
    const auth = settings.authState()
    const mcp = hubState()
    const reportText = formatDiagnosticReport({
      appVersion: app.getVersion(),
      engineVersion: `DRE Native Engine ${app.getVersion()} (Vercel AI SDK + MCP)`,
      electronVersion: process.versions.electron,
      chromeVersion: process.versions.chrome,
      nodeVersion: process.versions.node,
      platform: process.platform,
      release: release(),
      arch: arch(),
      providers: auth.providers.map((p) => ({
        kind: p.kind,
        enabled: p.ready,
        source: p.source
      })),
      mcpServerRunning: mcp.workspaceServer.running,
      mcpClientCount: mcp.clientServers.length,
      browserBridgeConnected: browserBridge?.status().connected ?? false,
      recentLines
    })
    const githubIssueUrl = buildGithubBugReportUrl({
      appVersion: app.getVersion(),
      platform: process.platform,
      arch: arch(),
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      recentErrors
    })
    return {
      logDir,
      logFile,
      recentErrorCount: recentErrors.length,
      reportText,
      githubIssueUrl
    }
  }

  const handlers: Handlers = {
    'app.info': (): AppInfo => ({
      name: app.getName(),
      version: app.getVersion(),
      license: 'MIT',
      platform: process.platform,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      engineVersion: `DRE Native Engine ${app.getVersion()} (Vercel AI SDK + MCP)`,
      mockEngine: deps.mock,
      homeDir: homedir()
    }),
    'app.pickDirectory': async () => {
      const win = deps.window()
      if (!win) return null
      const result = await dialog.showOpenDialog(win, {
        title: 'Choose a project folder',
        properties: ['openDirectory', 'createDirectory']
      })
      return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
    },
    'app.pickDirectories': async () => {
      const win = deps.window()
      if (!win) return []
      const result = await dialog.showOpenDialog(win, {
        title: 'Add workspace folders',
        properties: ['openDirectory', 'createDirectory', 'multiSelections']
      })
      return result.canceled ? [] : result.filePaths.slice(0, 16)
    },
    'app.pickFiles': async () => {
      const win = deps.window()
      if (!win) return []
      const result = await dialog.showOpenDialog(win, {
        title: 'Attach files to context',
        properties: ['openFile', 'multiSelections']
      })
      if (result.canceled || result.filePaths.length === 0) return []
      const imgMimeByExt: Record<string, ImageMediaType> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp'
      }
      const picked: PickedContextFile[] = []
      for (const filePath of result.filePaths.slice(0, 12)) {
        try {
          const info = await stat(filePath)
          if (!info.isFile()) continue
          const name = basename(filePath)
          const ext = extname(filePath).toLowerCase()
          const imgMime = imgMimeByExt[ext]
          if (imgMime) {
            if (info.size > 8 * 1024 * 1024) {
              picked.push({ path: filePath, name, kind: 'too_large', size: info.size })
            } else {
              const buf = await readFile(filePath)
              picked.push({
                path: filePath,
                name,
                kind: 'image',
                size: info.size,
                mediaType: imgMime,
                dataBase64: buf.toString('base64')
              })
            }
            continue
          }
          if (info.size > 512 * 1024) {
            picked.push({ path: filePath, name, kind: 'too_large', size: info.size })
            continue
          }
          const buf = await readFile(filePath)
          if (buf.subarray(0, 8192).includes(0)) {
            picked.push({ path: filePath, name, kind: 'binary', size: info.size })
            continue
          }
          picked.push({ path: filePath, name, kind: 'text', size: info.size, text: buf.toString('utf8') })
        } catch {
          // skip unreadable file
        }
      }
      return picked
    },
    'app.openExternal': (url) => {
      const parsed = new URL(str(url, 2048))
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') fail('Only web links can be opened.')
      void shell.openExternal(parsed.toString())
    },
    'app.revealPath': (sessionId, relPath) => {
      const target = sessions.resolveTargetFolder(str(sessionId, 64), str(relPath))
      shell.showItemInFolder(files.resolveInside(target.root, target.relPath || '.'))
    },
    'app.setTitleBarTheme': (theme) => {
      const win = activeSenderWindow ?? deps.window()
      if (win && !win.isDestroyed()) setTitleBarTheme(win, theme === 'light' ? 'light' : 'dark')
    },
    'app.checkForUpdates': () => checkForUpdates(app.getVersion()),
    'sync.exportProfile': async () => {
      const win = deps.window()
      if (!win) return { canceled: true, filePath: null, templatesCount: 0, skillsCount: 0 }
      const picked = await dialog.showSaveDialog(win, {
        title: 'Export DRE Code Portable Profile',
        defaultPath: 'dre-code-profile.json',
        filters: [{ name: 'DRE Code Profile (JSON)', extensions: ['json'] }]
      })
      if (picked.canceled || !picked.filePath) {
        return { canceled: true, filePath: null, templatesCount: 0, skillsCount: 0 }
      }
      const current = settings.get()
      const skills = await readGlobalSkills()
      const bundle = buildPortableProfileBundle(current, skills)
      await writeFile(picked.filePath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8')
      return {
        canceled: false,
        filePath: picked.filePath,
        templatesCount: current.promptTemplates.length,
        skillsCount: skills.length
      }
    },
    'sync.importProfile': async () => {
      const win = deps.window()
      if (!win) return { canceled: true, filePath: null, templatesImported: 0, skillsImported: 0 }
      const picked = await dialog.showOpenDialog(win, {
        title: 'Import DRE Code Portable Profile',
        properties: ['openFile'],
        filters: [{ name: 'DRE Code Profile (JSON)', extensions: ['json'] }]
      })
      if (picked.canceled || picked.filePaths.length === 0) {
        return { canceled: true, filePath: null, templatesImported: 0, skillsImported: 0 }
      }
      const filePath = picked.filePaths[0]
      const rawText = await readFile(filePath, 'utf8')
      let parsed: unknown
      try {
        parsed = JSON.parse(rawText)
      } catch {
        fail('The selected file is not valid JSON.')
      }
      const merged = mergeImportedProfile(settings.get(), parsed)
      await settings.update(merged.patch)
      const skillsImported = await writeGlobalSkills(merged.skills)
      return {
        canceled: false,
        filePath,
        templatesImported: merged.templatesImported,
        skillsImported
      }
    },

    'settings.get': () => settings.get(),
    'settings.update': (patch) => settings.update(obj(patch)),
    'auth.state': () => settings.authState(),
    'auth.setApiKey': (providerId, apiKey) => settings.setApiKey(str(providerId, 64), str(apiKey, 512)),
    'auth.clearApiKey': (providerId) => settings.clearApiKey(str(providerId, 64)),
    'providers.models': () => providers.listModels(false),
    'providers.refreshModels': () => providers.listModels(true),

    'rules.list': () => rules.listAll(),
    'rules.delete': (ruleId) => rules.deleteRule(str(ruleId, 80)),

    'mcp.state': () => hubState(),
    'mcp.snippet': (sessionId) => mcpWorkspace.snippet(sessionId === null ? null : str(sessionId, 64)),
    'mcp.reconnectClients': async () => {
      await mcpClients.reconnectAll(settings.get().mcpServers)
      return hubState()
    },

    'sessions.list': () => sessions.list(),
    'sessions.create': async (input) => {
      const raw = obj(input)
      const rawExtras = Array.isArray(raw.additionalDirs)
        ? raw.additionalDirs.filter((d): d is string => typeof d === 'string').slice(0, 16).map((d) => str(d, 2048))
        : undefined
      const parsed: CreateSessionInput = {
        cwd: str(raw.cwd, 2048),
        ...(rawExtras ? { additionalDirs: rawExtras } : {}),
        ...(typeof raw.title === 'string' ? { title: raw.title.slice(0, 120) } : {}),
        ...(raw.model === null || typeof raw.model === 'string' ? { model: raw.model === null ? null : str(raw.model, 200) } : {}),
        ...(raw.effort === null || (typeof raw.effort === 'string' && EFFORTS.includes(raw.effort))
          ? { effort: raw.effort as CreateSessionInput['effort'] }
          : {}),
        ...(raw.permissionMode !== undefined ? { permissionMode: mode(raw.permissionMode) } : {}),
        isolateInWorktree: raw.isolateInWorktree === true
      }
      const created = await sessions.create(parsed)
      deps.onActiveSessionObserved?.(created.id)
      return created
    },
    'sessions.update': (sessionId, patch) => sessions.update(str(sessionId, 64), obj(patch) as UpdateSessionInput),
    'sessions.delete': (sessionId) => sessions.delete(str(sessionId, 64)),
    'sessions.open': (sessionId) => {
      const id = str(sessionId, 64)
      deps.onActiveSessionObserved?.(id)
      return sessions.open(id)
    },
    'sessions.send': (sessionId, input) => {
      const id = str(sessionId, 64)
      deps.onActiveSessionObserved?.(id)
      const raw = obj(input)
      const images = Array.isArray(raw.images) ? raw.images : []
      const rawFiles = Array.isArray(raw.contextFiles) ? raw.contextFiles : []
      const rawUrls = Array.isArray(raw.contextUrls) ? raw.contextUrls : []
      const parsed: UserInput = {
        text: typeof raw.text === 'string' ? raw.text : '',
        images: images.slice(0, 8).map((entry) => {
          const image = obj(entry)
          return {
            name: typeof image.name === 'string' ? image.name.slice(0, 200) : 'image',
            mediaType: str(image.mediaType, 32) as NonNullable<UserInput['images']>[number]['mediaType'],
            dataBase64: str(image.dataBase64, 12_000_000)
          }
        }),
        contextFiles: rawFiles.slice(0, 12).map((entry) => {
          const f = obj(entry)
          return {
            name: typeof f.name === 'string' ? f.name.slice(0, 200) : 'file',
            ...(typeof f.path === 'string' ? { path: f.path.slice(0, 2048) } : {}),
            content: str(f.content, 600_000)
          }
        }),
        contextUrls: rawUrls
          .filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u.trim()))
          .slice(0, 6)
          .map((u) => str(u.trim(), 2048))
      }
      return sessions.send(id, parsed)
    },
    'sessions.interrupt': (sessionId) => sessions.interrupt(str(sessionId, 64)),
    'sessions.setPermissionMode': (sessionId, value) => sessions.setPermissionMode(str(sessionId, 64), mode(value)),
    'sessions.setModel': (sessionId, model) => sessions.setModel(str(sessionId, 64), model === null ? null : str(model, 200)),
    'sessions.setEffort': (sessionId, effort) => {
      if (effort !== null && (typeof effort !== 'string' || !EFFORTS.includes(effort))) fail('Invalid effort level.')
      return sessions.setEffort(str(sessionId, 64), effort)
    },
    'sessions.respondPermission': (sessionId, requestId, value) =>
      sessions.respondPermission(str(sessionId, 64), str(requestId, 64), decision(value)),
    'sessions.readAttachment': (sessionId, attachmentId) => sessions.readAttachment(str(sessionId, 64), str(attachmentId, 80)),
    'sessions.importLegacy': () => sessions.importSessions(),
    'sessions.importFromDirectory': async () => {
      const win = deps.window()
      if (!win) return null
      const picked = await dialog.showOpenDialog(win, {
        title: 'Choose DRE Code backup folder (containing sessions/index.json)',
        properties: ['openDirectory']
      })
      if (picked.canceled || picked.filePaths.length === 0) return null
      return sessions.importSessions(picked.filePaths[0])
    },
    'sessions.checkpoints': (sessionId) => sessions.listCheckpoints(str(sessionId, 64)),
    'sessions.rewind': (sessionId, checkpointId, rewindMode) => {
      if (rewindMode !== 'both' && rewindMode !== 'files_only' && rewindMode !== 'chat_only') {
        fail('Invalid rewind mode.')
      }
      return sessions.rewind(str(sessionId, 64), str(checkpointId, 64), rewindMode as RewindMode)
    },
    'sessions.forkWorktree': async (sessionId, title) => {
      const created = await sessions.forkInWorktree(
        str(sessionId, 64),
        title === undefined ? undefined : str(title, 120)
      )
      deps.onActiveSessionObserved?.(created.id)
      return created
    },

    'git.status': (sessionId) => git.status(sessions.cwdOf(str(sessionId, 64))),
    'git.fileDiff': (sessionId, path, scope) => {
      const cleanScope: GitDiffScope =
        scope === 'staged' || scope === 'unstaged' || scope === 'all' ? scope : 'all'
      return git.fileDiff(sessions.cwdOf(str(sessionId, 64)), str(path), cleanScope)
    },
    'git.init': (sessionId) => git.initRepo(sessions.cwdOf(str(sessionId, 64))),
    'git.stage': (sessionId, paths) => {
      const cwd = sessions.cwdOf(str(sessionId, 64))
      const cleanPaths = Array.isArray(paths) ? paths.map((p) => str(p)) : undefined
      return git.stage(cwd, cleanPaths)
    },
    'git.unstage': (sessionId, paths) => {
      const cwd = sessions.cwdOf(str(sessionId, 64))
      const cleanPaths = Array.isArray(paths) ? paths.map((p) => str(p)) : undefined
      return git.unstage(cwd, cleanPaths)
    },
    'git.discard': (sessionId, path) => git.discard(sessions.cwdOf(str(sessionId, 64)), str(path)),
    'git.stageHunk': (sessionId, path, hunkIndex) =>
      git.stageHunk(sessions.cwdOf(str(sessionId, 64)), str(path), int(hunkIndex, 0, 5000)),
    'git.unstageHunk': (sessionId, path, hunkIndex) =>
      git.unstageHunk(sessions.cwdOf(str(sessionId, 64)), str(path), int(hunkIndex, 0, 5000)),
    'git.discardHunk': (sessionId, path, hunkIndex) =>
      git.discardHunk(sessions.cwdOf(str(sessionId, 64)), str(path), int(hunkIndex, 0, 5000)),
    'git.commit': (sessionId, message) => git.commit(sessions.cwdOf(str(sessionId, 64)), str(message, 4096)),
    'git.branches': (sessionId) => git.listBranches(sessions.cwdOf(str(sessionId, 64))),
    'git.switchBranch': (sessionId, branch, create) =>
      git.switchBranch(sessions.cwdOf(str(sessionId, 64)), str(branch, 128), create === true),
    'git.push': (sessionId) => git.push(sessions.cwdOf(str(sessionId, 64))),
    'git.pull': (sessionId) => git.pull(sessions.cwdOf(str(sessionId, 64))),
    'git.createPr': (sessionId, input) => {
      const cwd = sessions.cwdOf(str(sessionId, 64))
      const raw = obj(input)
      return git.createPullRequest(cwd, {
        title: str(raw.title, 200),
        body: typeof raw.body === 'string' ? raw.body.slice(0, 16_000) : '',
        draft: raw.draft === true
      })
    },
    'git.compareWorktree': (sessionId) => {
      const wt = sessions.worktreeOf(str(sessionId, 64))
      if (!wt) return null
      return git.compareWorktree(wt.path, wt.repoRoot, wt.branch)
    },
    'git.mergeWorktree': (sessionId) => {
      const wt = sessions.worktreeOf(str(sessionId, 64))
      if (!wt) fail('This session is not running inside a Git worktree.')
      return git.mergeWorktreeBranch(wt.path, wt.repoRoot, wt.branch)
    },
    'git.suggestCommitMessage': async (sessionId) => {
      const cwd = sessions.cwdOf(str(sessionId, 64))
      const { files: changedFiles, diffExcerpt } = await git.diffSummaryForCommit(cwd)
      if (changedFiles.length === 0) return 'chore: update workspace'
      const cfg = settings.get()
      try {
        const target = await providers.resolveModel(cfg.fastModel ?? cfg.defaultModel, 'low', false)
        const prompt = [
          'Write a single-line Conventional Commit message (max 72 chars, no quotes, no backticks) for these changes:',
          '',
          `Files:\n${changedFiles.slice(0, 25).join('\n')}`,
          diffExcerpt ? `\nDiff excerpt:\n${diffExcerpt.slice(0, 3500)}` : ''
        ]
          .filter(Boolean)
          .join('\n')
        const res = await generateText({
          model: target.model,
          abortSignal: AbortSignal.timeout(8000),
          maxOutputTokens: 80,
          system: 'Output ONLY one concise Conventional Commit subject line (e.g. "feat: add dark mode toggle").',
          prompt
        })
        const firstLine = res.text
          .trim()
          .split(/\r?\n/)[0]
          .replace(/^[`"']+|[`"']+$/g, '')
          .trim()
        if (firstLine && firstLine.length <= 100) return firstLine
      } catch {
        // Fall back to deterministic commit message draft when offline or unconfigured.
      }
      return git.generateCommitDraft(cwd)
    },

    'fs.listDir': async (sessionId, relPath) => {
      const target = sessions.resolveTargetFolder(str(sessionId, 64), str(relPath))
      const entries = await files.listDir(target.root, target.relPath)
      if (!target.prefix) return entries
      return entries.map((entry) => ({
        ...entry,
        path: `${target.prefix}/${entry.path}`
      }))
    },
    'fs.readFile': async (sessionId, relPath) => {
      const rawRel = str(relPath)
      const target = sessions.resolveTargetFolder(str(sessionId, 64), rawRel)
      const content = await files.readFile(target.root, target.relPath)
      return target.prefix ? { ...content, path: rawRel } : content
    },
    'fs.searchFiles': async (sessionId, query, limit) => {
      const id = str(sessionId, 64)
      const q = str(query, 256)
      const max = int(limit, 1, 200)
      const primary = await files.searchFiles(sessions.cwdOf(id), q, max)
      const extras = sessions.additionalDirsOf(id)
      if (extras.length === 0 || primary.length >= max) return primary
      const out = [...primary]
      for (const extraDir of extras) {
        if (out.length >= max) break
        const sub = await files.searchFiles(extraDir, q, max - out.length).catch(() => [])
        const prefix = basename(extraDir)
        for (const item of sub) out.push(`${prefix}/${item}`)
      }
      return out.slice(0, max)
    },

    'preview.info': (sessionId) => preview.infoForSession(str(sessionId, 64)),
    'preview.capture': async (rect) => {
      const win = activeSenderWindow ?? deps.window()
      const raw = obj(rect)
      const rawX = Number(raw.x)
      const rawY = Number(raw.y)
      const rawW = Number(raw.width)
      const rawH = Number(raw.height)
      if (!Number.isFinite(rawX) || !Number.isFinite(rawY) || !Number.isFinite(rawW) || !Number.isFinite(rawH)) {
        fail('Invalid capture rectangle.')
      }
      if (rawW < 10 || rawH < 10) fail('Preview area is too small to capture.')
      if (!win || win.isDestroyed()) fail('Main window is unavailable.')
      const [cw, ch] = win.getContentSize()
      const x = Math.max(0, Math.min(Math.max(0, cw - 1), Math.round(rawX)))
      const y = Math.max(0, Math.min(Math.max(0, ch - 1), Math.round(rawY)))
      const width = Math.max(10, Math.min(Math.max(10, cw - x), Math.round(rawW)))
      const height = Math.max(10, Math.min(Math.max(10, ch - y), Math.round(rawH)))
      let image = await win.webContents.capturePage({ x, y, width, height })
      if (image.isEmpty()) fail('Live Preview area is empty or hidden.')
      const size = image.getSize()
      if (size.width > 1600) {
        image = image.resize({ width: 1600 })
      }
      const finalSize = image.getSize()
      return {
        dataBase64: image.toPNG().toString('base64'),
        mediaType: 'image/png',
        width: finalSize.width,
        height: finalSize.height
      }
    },
    'preview.popout': (sessionId, target) => {
      const id = str(sessionId, 64)
      sessions.cwdOf(id)
      const cleanTarget = typeof target === 'string' ? target.trim().slice(0, 2048) : ''
      return previewWindows.open(id, cleanTarget, deps.window())
    },
    'preview.setAlwaysOnTop': (alwaysOnTop) => {
      const win = activeSenderWindow
      if (!win || !previewWindows.isManaged(win)) return false
      return previewWindows.setAlwaysOnTop(win, alwaysOnTop === true)
    },
    'preview.relayAction': (action) => {
      const win = activeSenderWindow
      const raw = obj(action)
      const kind = str(raw.kind, 32)
      const sessionId = str(raw.sessionId, 64)
      sessions.cwdOf(sessionId)

      if (kind === 'picked_element') {
        const cf = obj(raw.contextFile)
        const parsed: PreviewPopoutAction = {
          kind: 'picked_element',
          sessionId,
          selector: str(raw.selector, 300),
          contextFile: {
            name: str(cf.name, 200),
            ...(typeof cf.path === 'string' ? { path: cf.path.slice(0, 2048) } : {}),
            content: str(cf.content, 600_000),
            size: typeof cf.size === 'number' && Number.isFinite(cf.size) ? Math.max(0, Math.round(cf.size)) : 0
          }
        }
        deps.emitPreviewAction(parsed)
        return
      }
      if (kind === 'snap_image') {
        const img = obj(raw.image)
        const parsed: PreviewPopoutAction = {
          kind: 'snap_image',
          sessionId,
          image: {
            name: str(img.name, 200),
            mediaType: str(img.mediaType, 32) as ImageMediaType,
            dataBase64: str(img.dataBase64, 12_000_000)
          },
          width: typeof raw.width === 'number' && Number.isFinite(raw.width) ? Math.round(raw.width) : 0,
          height: typeof raw.height === 'number' && Number.isFinite(raw.height) ? Math.round(raw.height) : 0
        }
        deps.emitPreviewAction(parsed)
        return
      }
      if (kind === 'send_errors') {
        deps.emitPreviewAction({
          kind: 'send_errors',
          sessionId,
          prompt: str(raw.prompt, 16_000)
        })
        return
      }
      if (kind === 'dock_back') {
        const target = typeof raw.target === 'string' ? raw.target.trim().slice(0, 2048) : ''
        deps.emitPreviewAction({
          kind: 'dock_back',
          sessionId,
          target
        })
        if (win && previewWindows.isManaged(win) && !win.isDestroyed()) win.close()
        deps.focusMainWindow()
        return
      }
      fail('Unknown preview action.')
    },

    'terminal.create': (sessionId, cols, rows) => {
      const id = str(sessionId, 64)
      return terminals.create(id, sessions.cwdOf(id), int(cols, 2, 1000), int(rows, 2, 1000))
    },
    'terminal.write': (terminalId, data) => terminals.write(str(terminalId, 64), str(data, 1_000_000)),
    'terminal.resize': (terminalId, cols, rows) => terminals.resize(str(terminalId, 64), int(cols, 2, 1000), int(rows, 2, 1000)),
    'terminal.kill': (terminalId) => terminals.kill(str(terminalId, 64)),

    'processes.list': (sessionId) => processes.list(sessionId === undefined ? undefined : str(sessionId, 64)),
    'processes.stop': (processId) => processes.stop(str(processId, 64)),
    'processes.remove': (processId) => processes.remove(str(processId, 64)),

    'voice.warmup': () => voice.warmup(true),
    'voice.transcribe': (pcm16Base64) => voice.transcribePcm16k(str(pcm16Base64, 16_000_000)),
    'voice.synthesize': (text, voiceId) =>
      voice.synthesizeSpeech(str(text, 4000), voiceId === undefined ? undefined : str(voiceId, 64)),

    'browser.state': () =>
      browserBridge?.status() ?? {
        enabled: false,
        running: false,
        port: null,
        connected: false,
        paused: false,
        browserName: null,
        extensionVersion: null,
        activeTab: null,
        tabCount: 0,
        policy: DEFAULT_BROWSER_POLICY,
        error: null
      },
    'browser.pairing': () =>
      browserBridge?.pairingInfo() ?? {
        port: null,
        token: '',
        pairingCode: '',
        extensionDir: ''
      },
    'browser.openExtensionFolder': async () => {
      const dir = browserBridge?.pairingInfo().extensionDir
      if (dir) await shell.openPath(dir)
    },
    'browser.rotateToken': async () => {
      await settings.rotateBrowserToken()
      browserBridge?.disconnectClient('Pairing token rotated')
      return (
        browserBridge?.pairingInfo() ?? {
          port: null,
          token: settings.browserBridgeToken(),
          pairingCode: '',
          extensionDir: ''
        }
      )
    },

    'diagnostics.logRendererError': (report) => {
      const raw = obj(report)
      const level: DiagnosticLogLevel =
        raw.level === 'info' || raw.level === 'warn' || raw.level === 'error' ? raw.level : 'error'
      const source = typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim().slice(0, 64) : 'renderer'
      const message = typeof raw.message === 'string' ? raw.message.slice(0, 1500) : 'Unknown renderer error'
      const stack = typeof raw.stack === 'string' ? raw.stack.slice(0, 2500) : undefined
      const componentStack = typeof raw.componentStack === 'string' ? raw.componentStack.slice(0, 1500) : undefined
      const detail = [stack, componentStack].filter(Boolean).join('\nComponent stack:\n') || undefined
      deps.logger.log(level, `renderer:${source}`, message, detail)
    },
    'diagnostics.summary': () => buildDiagnosticsSummary(),
    'diagnostics.exportReport': async () => {
      const summary = await buildDiagnosticsSummary()
      const win = activeSenderWindow ?? deps.window()
      const dateTag = new Date().toISOString().slice(0, 10)
      const opts = {
        title: 'Export DRE Code Diagnostic Report',
        defaultPath: `dre-code-diagnostics-${dateTag}.txt`,
        filters: [{ name: 'Text Files', extensions: ['txt', 'log'] }]
      }
      const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
      if (res.canceled || !res.filePath) return { canceled: true }
      await writeFile(res.filePath, summary.reportText, 'utf8')
      return {
        canceled: false,
        path: res.filePath,
        lineCount: summary.reportText.split(/\r?\n/).length
      }
    },
    'diagnostics.openLogsFolder': async () => {
      const { logDir } = deps.logger.getPaths()
      await mkdir(logDir, { recursive: true })
      await shell.openPath(logDir)
    },

    'mobile.state': () =>
      mobileBridge?.status() ?? {
        enabled: false,
        running: false,
        port: null,
        shortFingerprint: null,
        connectedCount: 0,
        endpoints: [],
        devices: [],
        error: null
      },
    'mobile.pairing': async (preferredHost) => {
      if (!mobileBridge) throw new Error('Mobile bridge is not initialized.')
      return mobileBridge.pairingInfo(preferredHost === undefined ? undefined : str(preferredHost, 255))
    },
    'mobile.rotateToken': async () => {
      if (!mobileBridge) throw new Error('Mobile bridge is not initialized.')
      return mobileBridge.rotateToken()
    },
    'mobile.revokeDevice': async (deviceId) => {
      if (!mobileBridge) throw new Error('Mobile bridge is not initialized.')
      return mobileBridge.revokeDevice(str(deviceId, 64))
    }
  }

  for (const channel of INVOKE_CHANNELS) {
    const handler = handlers[channel] as (...args: unknown[]) => unknown
    ipcMain.handle(CHANNEL_PREFIX + channel, async (event, ...args) => {
      if (!isTrustedSender(event, [deps.window(), ...previewWindows.allWindows()])) {
        throw new Error('Rejected: untrusted sender.')
      }
      activeSenderWindow = BrowserWindow.fromWebContents(event.sender) ?? deps.window()
      try {
        return await handler(...args)
      } catch (err) {
        deps.logger.error(`ipc:${channel}`, err instanceof Error ? err.message : String(err), err)
        throw err
      } finally {
        activeSenderWindow = null
      }
    })
  }
}
