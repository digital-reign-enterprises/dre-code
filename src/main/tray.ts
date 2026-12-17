// System Tray (Windows Taskbar Notification Area / macOS Menu Bar / Linux StatusNotifier)
// integration for DRE Code. Keeps quick actions, Voice Mode, and MCP status one click away.

import { Menu, nativeImage, Tray } from 'electron'
import type { SettingsStore } from './settings'
import { resolveAppIconPath } from './window'

export interface SystemTrayCallbacks {
  settings: SettingsStore
  onShowWindow: () => void
  onNewSession: () => void
  onOpenSettings: () => void
  onQuit: () => void
}

export interface SystemTrayHandle {
  refreshMenu: () => void
  destroy: () => void
}

export function createSystemTray(callbacks: SystemTrayCallbacks): SystemTrayHandle | null {
  try {
    let image = nativeImage.createFromPath(resolveAppIconPath())
    if (process.platform === 'darwin' && !image.isEmpty()) {
      image = image.resize({ width: 18, height: 18 })
    }

    const tray = new Tray(image)
    tray.setToolTip('DRE Code — AI Coding Workspace & MCP Hub')

    const rebuildMenu = (): void => {
      const cfg = callbacks.settings.get()
      const contextMenu = Menu.buildFromTemplate([
        {
          label: 'Open DRE Code',
          click: () => callbacks.onShowWindow()
        },
        {
          label: 'New Session',
          click: () => callbacks.onNewSession()
        },
        { type: 'separator' },
        {
          label: 'Hands-Free Voice Mode',
          type: 'checkbox',
          checked: cfg.voiceMode,
          click: (item) => {
            void callbacks.settings.update({ voiceMode: item.checked })
          }
        },
        {
          label: 'MCP Workspace Server',
          type: 'checkbox',
          checked: cfg.mcpWorkspaceServerEnabled,
          click: (item) => {
            void callbacks.settings.update({ mcpWorkspaceServerEnabled: item.checked })
          }
        },
        {
          label: 'Keep Running in System Tray',
          type: 'checkbox',
          checked: cfg.closeToTray,
          click: (item) => {
            void callbacks.settings.update({ closeToTray: item.checked })
          }
        },
        { type: 'separator' },
        {
          label: 'Settings…',
          click: () => callbacks.onOpenSettings()
        },
        { type: 'separator' },
        {
          label: 'Quit DRE Code',
          click: () => callbacks.onQuit()
        }
      ])
      tray.setContextMenu(contextMenu)
    }

    rebuildMenu()

    tray.on('click', () => {
      callbacks.onShowWindow()
    })
    tray.on('double-click', () => {
      callbacks.onShowWindow()
    })

    return {
      refreshMenu: rebuildMenu,
      destroy: () => {
        try {
          tray.destroy()
        } catch {
          // ignore
        }
      }
    }
  } catch (err) {
    console.warn('[dre-code] could not initialize system tray:', err)
    return null
  }
}
