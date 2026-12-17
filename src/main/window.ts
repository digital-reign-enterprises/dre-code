import { fileURLToPath } from 'node:url'
import { BrowserWindow, shell, type IpcMainInvokeEvent } from 'electron'
import iconIco from '../../resources/icon.ico?asset'
import iconPng from '../../resources/icon.png?asset'

export function resolveAppIconPath(): string {
  return process.platform === 'win32' ? iconIco : iconPng
}

export const OVERLAY = {
  dark: { color: '#0b0e13', symbolColor: '#b4bdcc' },
  light: { color: '#f1f3f6', symbolColor: '#3b4454' }
} as const

export const devServerUrl = process.env.ELECTRON_RENDERER_URL ?? null
export const rendererFile = fileURLToPath(new URL('../renderer/index.html', import.meta.url))
export const preloadFile = fileURLToPath(new URL('../preload/index.cjs', import.meta.url))

export function isAppUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (devServerUrl) return parsed.origin === new URL(devServerUrl).origin
    if (parsed.protocol === 'file:') {
      parsed.search = ''
      parsed.hash = ''
      return fileURLToPath(parsed).toLowerCase() === rendererFile.toLowerCase()
    }
    return false
  } catch {
    return false
  }
}

export function openExternalSafely(url: string): void {
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') void shell.openExternal(parsed.toString())
  } catch {
    // not a URL; ignore
  }
}

export function createMainWindow(): BrowserWindow {
  const isMac = process.platform === 'darwin'
  const win = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 940,
    minHeight: 600,
    show: false,
    title: 'DRE Code',
    icon: resolveAppIconPath(),
    backgroundColor: OVERLAY.dark.color,
    titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
    ...(isMac ? {} : { titleBarOverlay: { ...OVERLAY.dark, height: 40 } }),
    webPreferences: {
      preload: preloadFile,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false
    }
  })

  win.once('ready-to-show', () => win.show())

  // The window only ever shows the app itself. Links open in the system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (!isAppUrl(url)) {
      event.preventDefault()
      openExternalSafely(url)
    }
  })
  win.webContents.on('will-attach-webview', (event) => event.preventDefault())
  win.webContents.session.setPermissionCheckHandler((contents, permission) => {
    if (permission === 'clipboard-sanitized-write') return true
    if (permission === 'media' && contents && isAppUrl(contents.getURL())) return true
    return false
  })
  win.webContents.session.setPermissionRequestHandler((contents, permission, callback) => {
    if (permission === 'clipboard-sanitized-write') {
      callback(true)
      return
    }
    if (permission === 'media' && isAppUrl(contents.getURL())) {
      callback(true)
      return
    }
    callback(false)
  })

  if (devServerUrl) {
    void win.loadURL(devServerUrl)
    win.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools()
    })
  } else {
    void win.loadFile(rendererFile)
  }
  return win
}

export function setTitleBarTheme(win: BrowserWindow, theme: 'dark' | 'light'): void {
  if (win.isDestroyed()) return
  win.setBackgroundColor(OVERLAY[theme].color)
  if (process.platform === 'darwin') return
  try {
    win.setTitleBarOverlay({ ...OVERLAY[theme], height: 40 })
  } catch {
    // Title bar overlays are not available on every platform.
  }
}

/** True when an IPC call comes from the app's own top-level page in `allowed`. */
export function isTrustedSender(
  event: IpcMainInvokeEvent,
  allowed: BrowserWindow | null | readonly (BrowserWindow | null)[]
): boolean {
  const candidates = Array.isArray(allowed) ? allowed : [allowed]
  const frame = event.senderFrame
  if (!frame || !isAppUrl(frame.url)) return false
  return candidates.some(
    (win) =>
      !!win && !win.isDestroyed() && event.sender === win.webContents && frame === win.webContents.mainFrame
  )
}
