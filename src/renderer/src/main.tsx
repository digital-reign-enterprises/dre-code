import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { PopoutPreviewApp } from './components/panes/PopoutPreviewApp'
import { invoke } from './lib/api'
import './styles/tokens.css'
import './styles/base.css'

// Rate-limited global renderer error forwarding (max 20 reports per 60s).
const recentErrorTimestamps: number[] = []
function forwardRendererError(source: string, message: string, stack?: string): void {
  const now = Date.now()
  while (recentErrorTimestamps.length > 0 && now - recentErrorTimestamps[0] > 60_000) {
    recentErrorTimestamps.shift()
  }
  if (recentErrorTimestamps.length >= 20) return
  recentErrorTimestamps.push(now)
  void invoke('diagnostics.logRendererError', {
    level: 'error',
    source,
    message,
    stack
  }).catch(() => {})
}

window.addEventListener('error', (event) => {
  const err = event.error instanceof Error ? event.error : null
  forwardRendererError(
    'window.error',
    err?.message || event.message || 'Uncaught window error',
    err?.stack
  )
})

window.addEventListener('unhandledrejection', (event) => {
  const reason = event.reason
  const err = reason instanceof Error ? reason : null
  forwardRendererError(
    'window.unhandledrejection',
    err?.message || String(reason ?? 'Unhandled promise rejection'),
    err?.stack
  )
})

const params = new URLSearchParams(window.location.search)
const isPopoutPreview = params.get('popout') === 'preview'

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    <ErrorBoundary>
      {isPopoutPreview ? (
        <PopoutPreviewApp sessionId={params.get('sessionId') ?? ''} initialTarget={params.get('target') ?? ''} />
      ) : (
        <App />
      )}
    </ErrorBoundary>
  </StrictMode>
)
