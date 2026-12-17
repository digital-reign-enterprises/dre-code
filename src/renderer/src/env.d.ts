/// <reference types="vite/client" />

import type { DreBridge } from '@shared/ipc'

declare global {
  interface Window {
    dre: DreBridge
  }
}

export {}
