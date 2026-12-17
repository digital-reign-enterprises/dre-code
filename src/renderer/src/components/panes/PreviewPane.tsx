import {
  AlertTriangle,
  Camera,
  ChevronDown,
  ChevronUp,
  Crosshair,
  ExternalLink,
  FileCode,
  Globe,
  Monitor,
  PictureInPicture2,
  Plus,
  RefreshCw,
  Send,
  Smartphone,
  Tablet,
  Trash2,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PreviewInfo } from '@shared/types'
import { errorText, invoke } from '../../lib/api'
import { buildPreviewSnapName, formatPickedElementContext, parsePickedPreviewElement } from '../../lib/preview-picker'
import { useApp } from '../../store/app'
import { normalizePreviewTarget, previewTabLabel } from '../../store/pane-tabs'
import { Button, IconButton, Spinner } from '../../ui/Button'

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
const LOCALHOST_PRESETS = ['http://localhost:5173', 'http://localhost:3000', 'http://localhost:8080']
let consoleEntrySeq = 0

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

export function PreviewPane({ sessionId }: { sessionId: string }) {
  const status = useApp((state) => state.sessions[sessionId]?.status ?? 'idle')
  const updatedAt = useApp((state) => state.sessions[sessionId]?.updatedAt ?? 0)
  const lastSeq = useApp((state) => state.views[sessionId]?.transcript.lastSeq ?? 0)
  const sessionPreview = useApp((state) => state.previewSessions[sessionId])
  const processes = useApp((state) => state.processes)
  const openPreview = useApp((state) => state.openPreview)
  const selectPreviewTab = useApp((state) => state.selectPreviewTab)
  const closePreviewTab = useApp((state) => state.closePreviewTab)
  const updatePreviewTab = useApp((state) => state.updatePreviewTab)
  const closeAllPreviewTabs = useApp((state) => state.closeAllPreviewTabs)
  const setUi = useApp((state) => state.setUi)
  const send = useApp((state) => state.send)
  const setDraft = useApp((state) => state.setDraft)
  const queueComposerImage = useApp((state) => state.queueComposerImage)
  const queueComposerContextFile = useApp((state) => state.queueComposerContextFile)
  const toast = useApp((state) => state.toast)

  const tabs = sessionPreview?.tabs ?? []
  const activeTabId = sessionPreview?.activeTabId ?? null
  const dismissedDefaults = sessionPreview?.dismissedDefaults ?? false
  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0] ?? null,
    [tabs, activeTabId]
  )
  const activeTarget = activeTab?.target ?? ''

  const [info, setInfo] = useState<PreviewInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [addressDraft, setAddressDraft] = useState('')
  const [viewport, setViewport] = useState<ViewportPreset>('desktop')
  const [reloadTick, setReloadTick] = useState(0)
  const [showLauncher, setShowLauncher] = useState(false)
  const [consoleOpen, setConsoleOpen] = useState(false)
  const [consoleByTab, setConsoleByTab] = useState<Record<string, PreviewConsoleEntry[]>>({})
  const [inspecting, setInspecting] = useState(false)
  const [bridgeReady, setBridgeReady] = useState(false)
  const [snapping, setSnapping] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)

  const refreshInfo = useCallback(async () => {
    try {
      const next = await invoke('preview.info', sessionId)
      setInfo(next)
      setError(null)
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

  // Auto-open at most ONE default HTML file only when nothing has been opened or dismissed yet.
  useEffect(() => {
    if (tabs.length === 0 && !dismissedDefaults && info && info.htmlFiles.length > 0) {
      openPreview(info.htmlFiles[0])
    }
  }, [tabs.length, dismissedDefaults, info, openPreview])

  useEffect(() => {
    setAddressDraft(activeTarget)
  }, [activeTarget])

  // Prune console entries for closed tabs.
  useEffect(() => {
    const validIds = new Set(tabs.map((t) => t.id))
    setConsoleByTab((prev) => {
      const keys = Object.keys(prev)
      if (keys.every((k) => validIds.has(k))) return prev
      const next: Record<string, PreviewConsoleEntry[]> = {}
      for (const k of keys) {
        if (validIds.has(k)) next[k] = prev[k]
      }
      return next
    })
  }, [tabs])

  // Auto-reload when an agent turn finishes, a checkpoint restores, or files change in the session.
  const prevStatus = useRef(status)
  useEffect(() => {
    if (prevStatus.current === 'running' && status !== 'running') {
      void refreshInfo()
      setReloadTick((v) => v + 1)
    }
    prevStatus.current = status
  }, [status, refreshInfo])

  useEffect(() => {
    if (updatedAt <= 0 && lastSeq === 0) return
    const timer = setTimeout(() => {
      void refreshInfo()
      setReloadTick((v) => v + 1)
    }, 350)
    return () => clearTimeout(timer)
  }, [updatedAt, lastSeq, refreshInfo])

  // Listen for runtime console errors & warnings and element-picker messages posted from our localhost preview bridge.
  const activeTabIdRef = useRef<string | null>(activeTab?.id ?? null)
  activeTabIdRef.current = activeTab?.id ?? null
  const activeTargetRef = useRef(activeTarget)
  activeTargetRef.current = activeTarget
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
        const attachment = formatPickedElementContext(parsed, activeTargetRef.current || 'Live Preview')
        queueComposerContextFile(sessionId, attachment)
        toast(`Picked ${parsed.selector} — attached to composer.`)
        return
      }
      if (data.type !== 'dre-preview-console') return
      const tabKey = activeTabIdRef.current
      if (!tabKey) return
      const level = data.level === 'warn' ? 'warn' : 'error'
      const message = typeof data.message === 'string' ? data.message.trim() : ''
      if (!message) return
      setConsoleByTab((prev) => {
        const list = prev[tabKey] ?? []
        return {
          ...prev,
          [tabKey]: [
            ...list.slice(-(MAX_CONSOLE_ENTRIES - 1)),
            {
              id: ++consoleEntrySeq,
              level,
              message: message.slice(0, 1200),
              source: typeof data.source === 'string' ? data.source : undefined,
              line: typeof data.line === 'number' ? data.line : undefined,
              ts: typeof data.ts === 'number' ? data.ts : Date.now()
            }
          ]
        }
      })
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [queueComposerContextFile, sessionId, toast])

  const resolvedUrl = useMemo(() => {
    if (!activeTarget) return null
    const normalized = normalizePreviewTarget(activeTarget)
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
  }, [activeTarget, info, reloadTick])

  const isExternalNonLocalhost = useMemo(() => {
    if (!activeTarget) return false
    const norm = normalizePreviewTarget(activeTarget)
    return /^https?:\/\//i.test(norm) && !isLocalhostHttpUrl(norm)
  }, [activeTarget])

  // Reset inspect & bridge state when switching preview tabs or URLs.
  useEffect(() => {
    setInspecting(false)
    setBridgeReady(false)
  }, [activeTab?.id, resolvedUrl, showLauncher])

  // Sync element-picker state with the active preview iframe bridge.
  useEffect(() => {
    if (!resolvedUrl || showLauncher) return
    try {
      iframeRef.current?.contentWindow?.postMessage({ type: 'dre-preview-inspect', enabled: inspecting }, '*')
    } catch {
      // ignore cross-frame post errors
    }
  }, [inspecting, resolvedUrl, showLauncher])

  const consoleEntries = activeTab ? (consoleByTab[activeTab.id] ?? []) : []
  const errorCount = consoleEntries.filter((e) => e.level === 'error').length
  const warnCount = consoleEntries.filter((e) => e.level === 'warn').length

  const clearActiveConsole = (): void => {
    if (!activeTab) return
    setConsoleByTab((prev) => {
      if (!(activeTab.id in prev)) return prev
      const next = { ...prev }
      delete next[activeTab.id]
      return next
    })
  }

  const commitAddress = (value: string): void => {
    const norm = normalizePreviewTarget(value)
    if (!norm) return
    if (showLauncher || !activeTab) {
      openPreview(norm)
      setShowLauncher(false)
    } else {
      clearActiveConsole()
      updatePreviewTab(sessionId, activeTab.id, norm)
    }
    setReloadTick((v) => v + 1)
  }

  const openNewTarget = (target: string): void => {
    openPreview(target)
    setShowLauncher(false)
    setReloadTick((v) => v + 1)
  }

  const manualReload = (): void => {
    clearActiveConsole()
    void refreshInfo()
    setReloadTick((v) => v + 1)
  }

  const toggleInspect = (): void => {
    const next = !inspecting
    if (next && !bridgeReady && /^https?:\/\//i.test(normalizePreviewTarget(activeTarget))) {
      toast('Click-to-Edit works automatically on workspace HTML previews. Use Snap Preview for external dev servers.')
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
        toast('Live Preview is too small to capture.', 'error')
        return
      }
      const shot = await invoke('preview.capture', {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      })
      queueComposerImage(sessionId, {
        name: buildPreviewSnapName(activeTarget, viewport),
        mediaType: shot.mediaType,
        dataBase64: shot.dataBase64
      })
      toast(`Snapped Live Preview (${shot.width}×${shot.height}) — attached to composer.`)
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setSnapping(false)
    }
  }

  const popOutPreview = async (): Promise<void> => {
    const targetToOpen = activeTarget || info?.htmlFiles[0] || ''
    try {
      const res = await invoke('preview.popout', sessionId, targetToOpen)
      toast(res.reused ? 'Focused existing Pop-Out Live Preview window.' : 'Opened Pop-Out Live Preview window.')
    } catch (err) {
      toast(errorText(err), 'error')
    }
  }

  const sendErrorsToAgent = async (): Promise<void> => {
    const errors = consoleEntries.filter((e) => e.level === 'error')
    if (errors.length === 0) return
    const lines = errors.slice(-10).map((e, i) => {
      const loc = e.source ? ` (${e.source}${e.line ? `:${e.line}` : ''})` : ''
      return `${i + 1}. ${e.message}${loc}`
    })
    const targetLabel = activeTarget || 'the current preview'
    const prompt = `Fix these runtime errors captured in Live Preview (${targetLabel}):\n\n${lines.join('\n')}`
    if (status === 'running' || status === 'awaiting_input') {
      setDraft(sessionId, prompt)
      setUi({ focusComposerTick: useApp.getState().ui.focusComposerTick + 1 })
      toast('Copied preview errors into your composer draft.')
      return
    }
    const ok = await send(sessionId, { text: prompt })
    if (ok) toast('Sent preview errors to the agent.')
  }

  const runningServerUrls = useMemo(() => {
    const out: { url: string; label: string }[] = []
    const seen = new Set<string>()
    for (const proc of processes) {
      if (proc.sessionId !== sessionId || proc.status !== 'running') continue
      for (const url of proc.urls) {
        if (!seen.has(url)) {
          seen.add(url)
          out.push({ url, label: proc.label })
        }
      }
    }
    return out
  }, [processes, sessionId])

  const showingLauncher = showLauncher || !activeTab

  return (
    <div className="pane preview-pane" data-testid="preview-pane">
      <div className="preview__tabs" role="tablist" aria-label="Open previews">
        {tabs.map((tab) => {
          const isCurrent = !showLauncher && activeTab?.id === tab.id
          const label = previewTabLabel(tab.target)
          const isUrl = /^https?:\/\//i.test(tab.target)
          return (
            <div key={tab.id} className={isCurrent ? 'preview__tab is-active' : 'preview__tab'}>
              <button
                type="button"
                role="tab"
                aria-selected={isCurrent}
                className="preview__tab-btn"
                title={tab.target}
                onClick={() => {
                  setShowLauncher(false)
                  selectPreviewTab(sessionId, tab.id)
                }}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault()
                    closePreviewTab(sessionId, tab.id)
                  }
                }}
              >
                {isUrl ? <Globe size={11} /> : <FileCode size={11} />}
                <span className="truncate">{label}</span>
              </button>
              <button
                type="button"
                className="preview__tab-close"
                aria-label={`Close ${label}`}
                title={`Close ${label}`}
                data-testid="preview-tab-close"
                onClick={(event) => {
                  event.stopPropagation()
                  closePreviewTab(sessionId, tab.id)
                }}
              >
                <X size={11} />
              </button>
            </div>
          )
        })}
        <IconButton
          label="Open preview tab"
          title="Open another file or localhost URL"
          size="sm"
          active={showLauncher}
          data-testid="preview-tab-add"
          onClick={() => setShowLauncher((v) => !v)}
        >
          <Plus size={13} />
        </IconButton>
        <span className="grow" />
        {tabs.length > 1 ? (
          <button
            type="button"
            className="preview__tabs-clear"
            title="Close all preview tabs"
            onClick={() => {
              setShowLauncher(false)
              closeAllPreviewTabs(sessionId)
            }}
          >
            Close all
          </button>
        ) : null}
      </div>

      <div className="pane-toolbar preview__bar">
        <input
          className="input mono preview__addr"
          aria-label="Preview file or localhost URL"
          placeholder="index.html or http://localhost:5173"
          spellCheck={false}
          value={showLauncher ? '' : addressDraft}
          onChange={(event) => {
            if (showLauncher) setShowLauncher(false)
            setAddressDraft(event.target.value)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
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
        {resolvedUrl && !showingLauncher ? (
          <>
            <IconButton
              label={inspecting ? 'Cancel element picker' : 'Click-to-Edit element picker'}
              title={
                bridgeReady
                  ? 'Click any element in the preview to attach its selector, styles & HTML to chat'
                  : 'Click-to-Edit element picker (workspace HTML previews)'
              }
              size="sm"
              active={inspecting}
              data-testid="preview-pick-element"
              onClick={toggleInspect}
            >
              <Crosshair size={13} />
            </IconButton>
            <IconButton
              label="Snap Preview screenshot to chat"
              title="Capture a PNG screenshot of the Live Preview and attach it to your composer"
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
        <IconButton
          label="Pop out to separate window (Multi-Monitor)"
          title="Open Live Preview in a standalone window (auto-places on 2nd monitor when connected)"
          size="sm"
          data-testid="preview-popout"
          onClick={() => void popOutPreview()}
        >
          <PictureInPicture2 size={13} />
        </IconButton>
      </div>

      {inspecting && !showingLauncher ? (
        <div className="preview__inspect-bar" data-testid="preview-inspect-banner">
          <Crosshair size={12} />
          <span>Click any element in the preview to attach it to chat · Esc to cancel</span>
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
        ) : showingLauncher ? (
          <div className="preview__launcher">
            <div className="preview__launcher-head">
              <div className="preview__launcher-title">
                <Globe size={16} />
                <strong>Open a Preview</strong>
              </div>
              {tabs.length > 0 && showLauncher ? (
                <Button size="sm" variant="ghost" onClick={() => setShowLauncher(false)}>
                  Cancel
                </Button>
              ) : null}
            </div>

            {runningServerUrls.length > 0 ? (
              <div className="preview__launcher-section">
                <span className="preview__launcher-label">Running dev servers</span>
                <div className="preview__launcher-list">
                  {runningServerUrls.map((srv) => {
                    const alreadyOpen = tabs.some((t) => t.target.toLowerCase() === srv.url.toLowerCase())
                    return (
                      <button
                        key={srv.url}
                        type="button"
                        className="preview__launcher-item"
                        onClick={() => openNewTarget(srv.url)}
                      >
                        <span className="dot dot--running" aria-hidden="true" />
                        <span className="truncate mono">{srv.url}</span>
                        <span className="muted truncate" style={{ fontSize: 11 }}>{srv.label}</span>
                        {alreadyOpen ? <span className="badge">Open</span> : null}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}

            {info && info.htmlFiles.length > 0 ? (
              <div className="preview__launcher-section">
                <span className="preview__launcher-label">Workspace HTML files</span>
                <div className="preview__launcher-list">
                  {info.htmlFiles.map((file) => {
                    const alreadyOpen = tabs.some((t) => t.target === file)
                    return (
                      <button
                        key={file}
                        type="button"
                        className="preview__launcher-item"
                        onClick={() => openNewTarget(file)}
                      >
                        <FileCode size={13} />
                        <span className="truncate mono">{file}</span>
                        {alreadyOpen ? <span className="badge">Open</span> : null}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}

            <div className="preview__launcher-section">
              <span className="preview__launcher-label">Localhost dev servers</span>
              <div className="preview__presets">
                {LOCALHOST_PRESETS.map((preset) => (
                  <Button key={preset} size="sm" onClick={() => openNewTarget(preset)}>
                    {preset}
                  </Button>
                ))}
              </div>
              <p className="preview__launcher-hint">
                Or type any workspace HTML path or <code>localhost:&lt;port&gt;</code> URL in the bar above.
              </p>
            </div>
          </div>
        ) : isExternalNonLocalhost ? (
          <div className="preview__empty">
            <Globe size={28} />
            <p>For security, embedded Live Preview only loads workspace files and localhost dev servers.</p>
            <Button
              size="sm"
              variant="primary"
              onClick={() => void invoke('app.openExternal', normalizePreviewTarget(activeTarget)).catch(() => {})}
            >
              Open in System Browser
            </Button>
          </div>
        ) : resolvedUrl ? (
          <div className={`preview__frame preview__frame--${viewport}${inspecting ? ' is-inspecting' : ''}`}>
            <iframe
              ref={iframeRef}
              key={`${activeTab.id}:${resolvedUrl}`}
              title="Live Preview"
              src={resolvedUrl}
              className="preview__iframe"
              sandbox="allow-scripts allow-forms allow-same-origin allow-modals allow-popups allow-downloads"
            />
          </div>
        ) : (
          <div className="preview__empty">
            <Globe size={28} />
            <strong>Preview target unavailable</strong>
            <p>Pick a workspace file or connect to a running local dev server.</p>
          </div>
        )}
      </div>

      <div className="preview__console">
        <div className="preview__console-bar">
          <button
            type="button"
            className="preview__console-toggle"
            onClick={() => setConsoleOpen((v) => !v)}
          >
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
            <IconButton label="Clear console" size="sm" onClick={clearActiveConsole}>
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
              <p className="pane-note">No runtime errors or warnings captured from the preview yet.</p>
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
    </div>
  )
}
