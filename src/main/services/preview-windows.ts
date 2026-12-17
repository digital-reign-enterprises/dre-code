import { BrowserWindow, screen } from 'electron'
import type { PreviewPopoutResult } from '@shared/types'
import { devServerUrl, isAppUrl, openExternalSafely, OVERLAY, preloadFile, rendererFile, resolveAppIconPath } from '../window'

export interface DisplayRect {
  x: number
  y: number
  width: number
  height: number
}

export interface DisplayInfoLike {
  id: number
  workArea: DisplayRect
}

const DEFAULT_POPOUT_WIDTH = 1120
const DEFAULT_POPOUT_HEIGHT = 780

export function previewPopoutTitle(target: string): string {
  const clean = target.trim()
  if (!clean) return 'Live Preview — DRE Code'
  const short = clean.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  return `Live Preview — ${short.slice(0, 64)} — DRE Code`
}

export function computePopoutBounds(
  displays: readonly DisplayInfoLike[],
  mainBounds: DisplayRect | null
): DisplayRect {
  const fallback: DisplayRect = { x: 80, y: 80, width: DEFAULT_POPOUT_WIDTH, height: DEFAULT_POPOUT_HEIGHT }
  if (displays.length === 0) return fallback

  let mainDisplay = displays[0]
  if (mainBounds) {
    const cx = mainBounds.x + mainBounds.width / 2
    const cy = mainBounds.y + mainBounds.height / 2
    const match = displays.find(
      (d) => cx >= d.workArea.x && cx <= d.workArea.x + d.workArea.width && cy >= d.workArea.y && cy <= d.workArea.y + d.workArea.height
    )
    if (match) mainDisplay = match
  }

  const secondary = displays.find((d) => d.id !== mainDisplay.id)
  if (secondary) {
    const area = secondary.workArea
    const width = Math.min(DEFAULT_POPOUT_WIDTH, Math.max(420, area.width - 40))
    const height = Math.min(DEFAULT_POPOUT_HEIGHT, Math.max(420, area.height - 40))
    const x = Math.round(area.x + Math.max(0, (area.width - width) / 2))
    const y = Math.round(area.y + Math.max(0, (area.height - height) / 2))
    return { x, y, width, height }
  }

  const area = mainDisplay.workArea
  const width = Math.min(DEFAULT_POPOUT_WIDTH, Math.max(420, area.width - 40))
  const height = Math.min(DEFAULT_POPOUT_HEIGHT, Math.max(420, area.height - 40))
  const rawX = mainBounds ? mainBounds.x + 48 : area.x + Math.max(0, (area.width - width) / 2)
  const rawY = mainBounds ? mainBounds.y + 48 : area.y + Math.max(0, (area.height - height) / 2)
  const x = Math.max(area.x, Math.min(area.x + Math.max(0, area.width - width), Math.round(rawX)))
  const y = Math.max(area.y, Math.min(area.y + Math.max(0, area.height - height), Math.round(rawY)))
  return { x, y, width, height }
}

interface ManagedPopout {
  win: BrowserWindow
  sessionId: string
  target: string
}

export class PreviewWindowManager {
  private readonly windows = new Map<number, ManagedPopout>()

  open(sessionId: string, target: string, mainWindow: BrowserWindow | null): PreviewPopoutResult {
    const normTarget = target.trim()
    for (const entry of this.windows.values()) {
      if (entry.win.isDestroyed()) continue
      if (entry.sessionId === sessionId && entry.target.toLowerCase() === normTarget.toLowerCase()) {
        if (entry.win.isMinimized()) entry.win.restore()
        entry.win.show()
        entry.win.focus()
        return { windowId: entry.win.id, reused: true }
      }
    }

    const displays = screen.getAllDisplays().map((d) => ({ id: d.id, workArea: d.workArea }))
    const mainBounds = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getBounds() : null
    const bounds = computePopoutBounds(displays, mainBounds)
    const isMac = process.platform === 'darwin'

    const win = new BrowserWindow({
      ...bounds,
      minWidth: 420,
      minHeight: 420,
      show: false,
      title: previewPopoutTitle(normTarget),
      icon: resolveAppIconPath(),
      backgroundColor: OVERLAY.dark.color,
      titleBarStyle: isMac ? 'hiddenInset' : 'hidden',
      ...(isMac ? {} : { titleBarOverlay: { ...OVERLAY.dark, height: 36 } }),
      webPreferences: {
        preload: preloadFile,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false
      }
    })

    const id = win.id
    this.windows.set(id, { win, sessionId, target: normTarget })
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.show()
    })
    win.on('closed', () => {
      this.windows.delete(id)
    })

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

    if (devServerUrl) {
      const url = new URL(devServerUrl)
      url.searchParams.set('popout', 'preview')
      url.searchParams.set('sessionId', sessionId)
      if (normTarget) url.searchParams.set('target', normTarget)
      void win.loadURL(url.toString())
    } else {
      void win.loadFile(rendererFile, {
        query: {
          popout: 'preview',
          sessionId,
          ...(normTarget ? { target: normTarget } : {})
        }
      })
    }

    return { windowId: id, reused: false }
  }

  allWindows(): BrowserWindow[] {
    const active: BrowserWindow[] = []
    for (const [id, entry] of this.windows.entries()) {
      if (entry.win.isDestroyed()) {
        this.windows.delete(id)
      } else {
        active.push(entry.win)
      }
    }
    return active
  }

  isManaged(win: BrowserWindow | null): boolean {
    if (!win || win.isDestroyed()) return false
    return this.windows.has(win.id)
  }

  setAlwaysOnTop(win: BrowserWindow, enabled: boolean): boolean {
    if (win.isDestroyed()) return false
    win.setAlwaysOnTop(enabled)
    return win.isAlwaysOnTop()
  }

  closeForSession(sessionId: string): void {
    for (const [id, entry] of this.windows.entries()) {
      if (entry.sessionId === sessionId) {
        this.windows.delete(id)
        if (!entry.win.isDestroyed()) entry.win.close()
      }
    }
  }

  closeAll(): void {
    for (const [id, entry] of this.windows.entries()) {
      this.windows.delete(id)
      if (!entry.win.isDestroyed()) entry.win.close()
    }
  }
}
