import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { PopoutPreviewApp } from './components/panes/PopoutPreviewApp'
import './styles/tokens.css'
import './styles/base.css'

const params = new URLSearchParams(window.location.search)
const isPopoutPreview = params.get('popout') === 'preview'

createRoot(document.getElementById('root') as HTMLElement).render(
  <StrictMode>
    {isPopoutPreview ? (
      <PopoutPreviewApp sessionId={params.get('sessionId') ?? ''} initialTarget={params.get('target') ?? ''} />
    ) : (
      <App />
    )}
  </StrictMode>
)
