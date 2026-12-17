// Typed access to the main process. Everything the renderer asks of the system
// goes through here.

import type { DreEvents, DreInvoke, EventChannel, InvokeChannel } from '@shared/ipc'

export function invoke<K extends InvokeChannel>(
  channel: K,
  ...args: Parameters<DreInvoke[K]>
): Promise<ReturnType<DreInvoke[K]>> {
  return window.dre.invoke(channel, ...args)
}

export function listen<K extends EventChannel>(channel: K, listener: (payload: DreEvents[K]) => void): () => void {
  return window.dre.on(channel, listener)
}

/** Strips Electron's "Error invoking remote method ..." wrapper from an IPC error. */
export function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
}
