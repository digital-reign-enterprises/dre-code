// Preload bridge. Runs sandboxed with context isolation: the renderer never gets
// ipcRenderer itself, only `window.dre` with a fixed list of channels.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { CHANNEL_PREFIX, EVENT_CHANNELS, INVOKE_CHANNELS, type DreBridge } from '@shared/ipc'

const invokeChannels = new Set<string>(INVOKE_CHANNELS)
const eventChannels = new Set<string>(EVENT_CHANNELS)

const bridge: DreBridge = {
  invoke(channel, ...args) {
    if (!invokeChannels.has(channel)) {
      return Promise.reject(new Error(`Unknown channel: ${String(channel)}`))
    }
    return ipcRenderer.invoke(CHANNEL_PREFIX + channel, ...args)
  },
  on(channel, listener) {
    if (!eventChannels.has(channel)) throw new Error(`Unknown event channel: ${String(channel)}`)
    const deliver = listener as (payload: unknown) => void
    const wrapped = (_event: IpcRendererEvent, payload: unknown): void => deliver(payload)
    ipcRenderer.on(CHANNEL_PREFIX + channel, wrapped)
    return () => {
      ipcRenderer.removeListener(CHANNEL_PREFIX + channel, wrapped)
    }
  }
}

contextBridge.exposeInMainWorld('dre', bridge)
