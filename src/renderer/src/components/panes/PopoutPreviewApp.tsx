import {
  AlertTriangle,
  Camera,
  ChevronDown,
  ChevronUp,
  Crosshair,
  ExternalLink,
  Globe,
  Monitor,
  PanelRight,
  Pin,
  PinOff,
  RefreshCw,
  Send,
  Smartphone,
  Tablet,
  Trash2
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_SETTINGS, type PreviewInfo, type Settings } from '@shared/types'
import { errorText, invoke, listen } from '../../lib/api'
import { buildPreviewSnapName, formatPickedElementContext, parsePickedPreviewElement } from '../../lib/preview-picker'
import { normalizePreviewTarget, previewTabLabel } from '../../store/pane-tabs'
import { Button, IconButton, Spinner } from '../../ui/Button'
import './panes.css'

type ViewportPreset = 'desktop' | 'tablet' | 'mobile'

interface PreviewConsoleEntry {
  id: number
  level: 'error' | 'warn'
  message: string
  source?: string
  line?: number
  ts: number
}

const MAX_CONSOLE_ENTRIES = 50
let popoutConsoleSeq = 0

function isLocalhostHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    )
  } catch {
    return false
  }
}

export function PopoutPreviewApp({ sessionId, initialTarget }: { sessionId: string; initialTarget: string }) {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS)
  const [info, setInfo] = useState<PreviewInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [target, setTarget] = useState(initialTarget)
  const [addressDraft, setAddressDraft] = useState(initialTarget)
  const [viewport, setViewport] = useState<ViewportPreset>('desktop')
  const [reloadTick, setReloadTick] = useState(0)
  const [alwaysOnTop, setAlwaysOnTop] = useState(false)
  const [inspecting, setInspecting] = useState(false)
  const [bridgeReady, setBridgeReady] = useState(false)
  const [snapping, setSnapping] = useState(false)
  const [consoleOpen, setConsoleOpen] = useState(false)
  const [consoleEntries, setConsoleEntries] = useState<PreviewConsoleEntry[]>([])
  const [notice, setNotice] = useState<string | null>(null)

  const iframeRef = useRef<HTMLIFrameElement>(null)
  const targetRef = useRef(target)
  targetRef.current = target
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showNotice = useCallback((msg: string) => {
    setNotice(msg)
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setNotice(null), 3500)
  }, [])

  useEffect(() => {
    void invoke('settings.get').then(setSettings).catch(() => {})
    const offSettings = listen('settings.changed', setSettings)
    return () => {
      offSettings()
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current)
    }
  }, [])

  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: light)')
    const apply = (): void => {
      const resolved = settings.theme === 'system' ? (media.matches ? 'light' : 'dark') : settings.theme
      const root = document.documentElement
      root.dataset.theme = resolved
      root.dataset.accent = settings.accent
      root.dataset.font = settings.fontSize
      void invoke('app.setTitleBarTheme', resolved).catch(() => {})
    }
    apply()
    media.addEventListener('change', apply)
    return () => media.removeEventListener('change', apply)
  }, [settings.theme, settings.accent, settings.fontSize])

  const refreshInfo = useCallback(async () => {
    if (!sessionId) {
      setError('Missing session id for pop-out preview.')
      setLoading(false)
      return
    }
    try {
      const next = await invoke('preview.info', sessionId)
      setInfo(next)
      setError(null)
      if (!targetRef.current && next.htmlFiles.length > 0) {
        setTarget(next.htmlFiles[0])
        setAddressDraft(next.htmlFiles[0])
      }
    } catch (err) {
      setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }, [sessionId])

  useEffect(() => {
    setLoading(true)
    void refreshInfo()
  }, [refreshInfo])

  // Auto-reload when the session writes files or finishes a turn.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const off = listen('session.event', (event) => {
      const sid = 'sessionId' in event ? event.sessionId : event.session.id
      if (sid !== sessionId) return
      if (event.type === 'log' || event.type === 'reset' || event.type === 'meta') {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          void refreshInfo()
          setReloadTick((v) => v + 1)
        }, 350)
      }
    })
    return () => {
      off()
      if (timer) clearTimeout(timer)
    }
  }, [sessionId, refreshInfo])

  // Listen to bridge messages from the iframe (console + Click-to-Edit).
  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      if (
        !event.origin ||
        (!event.origin.startsWith('http://127.0.0.1:') && !event.origin.startsWith('http://localhost:'))
      ) {
        return
      }
      const data = event.data as Record<string, unknown> | null
      if (!data) return
      if (data.type === 'dre-preview-bridge-ready') {
        setBridgeReady(true)
        return
      }
      if (data.type === 'dre-preview-inspect-state') {
        setInspecting(Boolean(data.enabled))
        return
      }
      if (data.type === 'dre-preview-element-picked') {
        setInspecting(false)
        const parsed = parsePickedPreviewElement(data.element)
        if (!parsed) return
        const contextFile = formatPickedElementContext(parsed, targetRef.current || 'Live Preview')
        void invoke('preview.relayAction', {
          kind: 'picked_element',
          sessionId,
          selector: parsed.selector,
          contextFile
        })
          .then(() => showNotice(`Sent ${parsed.selector} to main window composer.`))
          .catch((err) => showNotice(errorText(err)))
        return
      }
      if (data.type !== 'dre-preview-console') return
      const level = data.level === 'warn' ? 'warn' : 'error'
      const message = typeof data.message === 'string' ? data.message.trim() : ''
      if (!message) return
      setConsoleEntries((prev) => [
        ...prev.slice(-(MAX_CONSOLE_ENTRIES - 1)),
        {
          id: ++popoutConsoleSeq,
          level,
          message: message.slice(0, 1200),
          source: typeof data.source === 'string' ? data.source : undefined,
          line: typeof data.line === 'number' ? data.line : undefined,
          ts: typeof data.ts === 'number' ? data.ts : Date.now()
        }
      ])
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [sessionId, showNotice])

  const resolvedUrl = useMemo(() => {
    if (!target) return null
    const normalized = normalizePreviewTarget(target)
    if (/^https?:\/\//i.test(normalized)) {
      if (!isLocalhostHttpUrl(normalized)) return null
      const sep = normalized.includes('?') ? '&' : '?'
      return `${normalized}${sep}_dre=${reloadTick}`
    }
    if (!info) return null
    const cleanRel = normalized.replace(/^\/+/, '')
    const encodedPath = cleanRel
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/')
    return `${info.baseUrl}${encodedPath}?_dre=${reloadTick}`
  }, [target, info, reloadTick])

  useEffect(() => {
    setInspecting(false)
    setBridgeReady(false)
  }, [resolvedUrl])

  useEffect(() => {
    if (!resolvedUrl) return
    try {
      iframeRef.current?.contentWindow?.postMessage({ type: 'dre-preview-inspect', enabled: inspecting }, '*')
    } catch {
      // ignore
    }
  }, [inspecting, resolvedUrl])

  const errorCount = consoleEntries.filter((e) => e.level === 'error').length
  const warnCount = consoleEntries.filter((e) => e.level === 'warn').length

  const commitAddress = (value: string): void => {
    const norm = normalizePreviewTarget(value)
    if (!norm) return
    setConsoleEntries([])
    setTarget(norm)
    setReloadTick((v) => v + 1)
  }

  const manualReload = (): void => {
    setConsoleEntries([])
    void refreshInfo()
    setReloadTick((v) => v + 1)
  }

  const toggleAlwaysOnTop = async (): Promise<void> => {
    try {
      const next = await invoke('preview.setAlwaysOnTop', !alwaysOnTop)
      setAlwaysOnTop(next)
      showNotice(next ? 'Window pinned Always on Top.' : 'Always on Top disabled.')
    } catch (err) {
      showNotice(errorText(err))
    }
  }

  const toggleInspect = (): void => {
    const next = !inspecting
    if (next && !bridgeReady && /^https?:\/\//i.test(normalizePreviewTarget(target))) {
      showNotice('Click-to-Edit works on workspace HTML previews. Use Snap Preview for dev servers.')
      return
    }
    setInspecting(next)
  }

  const snapPreview = async (): Promise<void> => {
    const frame = iframeRef.current
    if (!frame || snapping) return
    setSnapping(true)
    try {
      if (inspecting) {
        setInspecting(false)
        await new Promise((r) => setTimeout(r, 80))
      }
      const rect = frame.getBoundingClientRect()
      if (rect.width < 10 || rect.height < 10) {
        showNotice('Preview area is too small to capture.')
        return
      }
      const shot = await invoke('preview.capture', {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      })
      await invoke('preview.relayAction', {
        kind: 'snap_image',
        sessionId,
        image: {
          name: buildPreviewSnapName(target, viewport),
          mediaType: shot.mediaType,
          dataBase64: shot.dataBase64
        },
        width: shot.width,
        height: shot.height
      })
      showNotice(`Snapped ${shot.width}×${shot.height} — attached to main composer.`)
    } catch (err) {
      showNotice(errorText(err))
    } finally {
      setSnapping(false)
    }
  }

  const sendErrorsToAgent = async (): Promise<void> => {
    const errors = consoleEntries.filter((e) => e.level === 'error')
    if (errors.length === 0) return
    const lines = errors.slice(-10).map((e, i) => {
      const loc = e.source ? ` (${e.source}${e.line ? `:${e.line}` : ''})` : ''
      return `${i + 1}. ${e.message}${loc}`
    })
    const prompt = `Fix these runtime errors captured in Live Preview (${target || 'pop-out'}):\n\n${lines.join('\n')}`
    try {
      await invoke('preview.relayAction', { kind: 'send_errors', sessionId, prompt })
      showNotice('Sent preview errors to main window agent.')
    } catch (err) {
      showNotice(errorText(err))
    }
  }

  const dockBack = (): void => {
    void invoke('preview.relayAction', {
      kind: 'dock_back',
      sessionId,
      target: target || initialTarget
    }).catch(() => {})
  }

  return (
    <div className="popout" data-testid="popout-preview-window">
      <header className="popout__titlebar">
        <div className="popout__brand">
          <span className="popout__dot" aria-hidden="true" />
          <strong>Live Preview</strong>
          <span className="popout__target truncate mono" title={target}>
            {previewTabLabel(target)}
          </span>
        </div>
        <div className="popout__actions">
          <IconButton
            label={alwaysOnTop ? 'Unpin Always on Top' : 'Pin Always on Top'}
            title={alwaysOnTop ? 'Unpin window from top' : 'Keep this preview window Always on Top'}
            size="sm"
            active={alwaysOnTop}
            data-testid="popout-pin"
            onClick={() => void toggleAlwaysOnTop()}
          >
            {alwaysOnTop ? <PinOff size={13} /> : <Pin size={13} />}
          </IconButton>
          <Button
            size="sm"
            variant="ghost"
            data-testid="popout-dock"
            title="Dock preview back into the main DRE Code window"
            onClick={dockBack}
          >
            <PanelRight size={13} />
            Dock back
          </Button>
        </div>
      </header>

      <div className="pane-toolbar preview__bar">
        <input
          className="input mono preview__addr"
          aria-label="Preview file or localhost URL"
          placeholder="index.html or http://localhost:5173"
          spellCheck={false}
          value={addressDraft}
          onChange={(e) => setAddressDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              commitAddress(addressDraft)
            }
          }}
        />
        <div className="preview__viewports" role="group" aria-label="Viewport size">
          <IconButton
            label="Desktop viewport"
            size="sm"
            className={viewport === 'desktop' ? 'is-active' : undefined}
            onClick={() => setViewport('desktop')}
          >
            <Monitor size={13} />
          </IconButton>
          <IconButton
            label="Tablet viewport (768px)"
            size="sm"
            className={viewport === 'tablet' ? 'is-active' : undefined}
            onClick={() => setViewport('tablet')}
          >
            <Tablet size={13} />
          </IconButton>
          <IconButton
            label="Mobile viewport (390px)"
            size="sm"
            className={viewport === 'mobile' ? 'is-active' : undefined}
            onClick={() => setViewport('mobile')}
          >
            <Smartphone size={13} />
          </IconButton>
        </div>
        <IconButton label="Reload preview" size="sm" onClick={manualReload}>
          <RefreshCw size={13} />
        </IconButton>
        {resolvedUrl ? (
          <>
            <IconButton
              label={inspecting ? 'Cancel element picker' : 'Click-to-Edit element picker'}
              size="sm"
              active={inspecting}
              data-testid="preview-pick-element"
              onClick={toggleInspect}
            >
              <Crosshair size={13} />
            </IconButton>
            <IconButton
              label="Snap Preview screenshot to main composer"
              size="sm"
              disabled={snapping}
              data-testid="preview-snap"
              onClick={() => void snapPreview()}
            >
              <Camera size={13} />
            </IconButton>
            <IconButton
              label="Open in system browser"
              size="sm"
              onClick={() => void invoke('app.openExternal', resolvedUrl).catch(() => {})}
            >
              <ExternalLink size={13} />
            </IconButton>
          </>
        ) : null}
      </div>

      {inspecting ? (
        <div className="preview__inspect-bar" data-testid="preview-inspect-banner">
          <Crosshair size={12} />
          <span>Click any element to attach it to the main composer · Esc to cancel</span>
          <button type="button" className="preview__inspect-cancel" onClick={() => setInspecting(false)}>
            Cancel
          </button>
        </div>
      ) : null}

      <div className="preview__stage">
        {loading && !info ? (
          <div className="pane-note">
            <Spinner />
          </div>
        ) : error ? (
          <p className="pane-note pane-note--error">{error}</p>
        ) : resolvedUrl ? (
          <div className={`preview__frame preview__frame--${viewport}${inspecting ? ' is-inspecting' : ''}`}>
            <iframe
              ref={iframeRef}
              key={resolvedUrl}
              title="Pop-Out Live Preview"
              src={resolvedUrl}
              className="preview__iframe"
              sandbox="allow-scripts allow-forms allow-same-origin allow-modals allow-popups allow-downloads"
            />
          </div>
        ) : (
          <div className="preview__empty">
            <Globe size={28} />
            <strong>No preview target selected</strong>
            <p>Enter a workspace HTML file or localhost URL in the bar above.</p>
          </div>
        )}
      </div>

      <div className="preview__console">
        <div className="preview__console-bar">
          <button type="button" className="preview__console-toggle" onClick={() => setConsoleOpen((v) => !v)}>
            {consoleOpen ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            <span>Console</span>
            {errorCount > 0 ? (
              <span className="preview__count preview__count--err">
                <AlertTriangle size={11} />
                {errorCount} {errorCount === 1 ? 'error' : 'errors'}
              </span>
            ) : (
              <span className="preview__count">0 errors</span>
            )}
            {warnCount > 0 ? <span className="preview__count preview__count--warn">{warnCount} warn</span> : null}
          </button>
          <span className="grow" />
          {consoleEntries.length > 0 ? (
            <IconButton label="Clear console" size="sm" onClick={() => setConsoleEntries([])}>
              <Trash2 size={12} />
            </IconButton>
          ) : null}
          <Button
            size="sm"
            variant={errorCount > 0 ? 'primary' : 'ghost'}
            disabled={errorCount === 0}
            onClick={() => void sendErrorsToAgent()}
          >
            <Send size={12} />
            Send errors to agent
          </Button>
        </div>

        {consoleOpen ? (
          <div className="preview__console-list selectable">
            {consoleEntries.length === 0 ? (
              <p className="pane-note">No runtime errors or warnings captured yet.</p>
            ) : (
              consoleEntries.map((entry) => (
                <div key={entry.id} className={`preview__log preview__log--${entry.level} mono`}>
                  <span className="preview__log-lvl">{entry.level.toUpperCase()}</span>
                  <span className="preview__log-msg">{entry.message}</span>
                  {entry.source ? (
                    <span className="preview__log-loc">
                      {entry.source}
                      {entry.line ? `:${entry.line}` : ''}
                    </span>
                  ) : null}
                </div>
              ))
            )}
          </div>
        ) : null}
      </div>

      {notice ? (
        <div className="popout__toast" role="status">
          {notice}
        </div>
      ) : null}
    </div>
  )
}
