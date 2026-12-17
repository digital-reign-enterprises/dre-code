import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal, type ITheme } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { RotateCcw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { errorText, invoke, listen } from '../../lib/api'
import { Button } from '../../ui/Button'

function themeFromCss(): ITheme {
  const css = getComputedStyle(document.documentElement)
  const read = (name: string, fallback: string): string => css.getPropertyValue(name).trim() || fallback
  return {
    background: read('--bg-inset', '#090b10'),
    foreground: read('--text-0', '#e8ecf3'),
    cursor: read('--accent', '#35e0a1'),
    cursorAccent: read('--bg-inset', '#090b10'),
    selectionBackground: read('--accent-soft-strong', 'rgba(53, 224, 161, 0.26)')
  }
}

export function TerminalPane({ sessionId }: { sessionId: string }) {
  const host = useRef<HTMLDivElement>(null)
  const [generation, setGeneration] = useState(0)
  const [ended, setEnded] = useState<{ code: number | null; error: string | null } | null>(null)

  useEffect(() => {
    const element = host.current
    if (!element) return
    let disposed = false
    let terminalId: string | null = null
    setEnded(null)

    const fontFamily = getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim()
    const term = new Terminal({
      fontFamily: fontFamily || 'Consolas, monospace',
      fontSize: 12.5,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000,
      theme: themeFromCss()
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new WebLinksAddon((_event, uri) => void invoke('app.openExternal', uri).catch(() => {})))
    term.open(element)

    const fitIfVisible = (): void => {
      if (element.clientWidth === 0 || element.clientHeight === 0) return
      try {
        fit.fit()
      } catch {
        // the terminal can be mid-teardown
      }
    }
    fitIfVisible()

    const stopData = listen('terminal.data', (event) => {
      if (event.terminalId === terminalId) term.write(event.data)
    })
    const stopExit = listen('terminal.exit', (event) => {
      if (event.terminalId !== terminalId) return
      terminalId = null
      term.write('\r\n\x1b[2m[process exited]\x1b[0m\r\n')
      setEnded({ code: event.exitCode, error: null })
    })
    const typed = term.onData((data) => {
      if (terminalId) void invoke('terminal.write', terminalId, data).catch(() => {})
    })
    const resized = term.onResize(({ cols, rows }) => {
      if (terminalId) void invoke('terminal.resize', terminalId, cols, rows).catch(() => {})
    })

    let frame = 0
    const sizeObserver = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(fitIfVisible)
    })
    sizeObserver.observe(element)
    const themeObserver = new MutationObserver(() => {
      term.options.theme = themeFromCss()
    })
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-accent'] })

    invoke('terminal.create', sessionId, Math.max(2, term.cols), Math.max(2, term.rows))
      .then((info) => {
        if (disposed) {
          // React may mount this twice in development; never leave a stray shell behind.
          void invoke('terminal.kill', info.terminalId).catch(() => {})
          return
        }
        terminalId = info.terminalId
        term.focus()
      })
      .catch((failure) => {
        if (!disposed) setEnded({ code: null, error: errorText(failure) })
      })

    return () => {
      disposed = true
      cancelAnimationFrame(frame)
      sizeObserver.disconnect()
      themeObserver.disconnect()
      stopData()
      stopExit()
      typed.dispose()
      resized.dispose()
      if (terminalId) void invoke('terminal.kill', terminalId).catch(() => {})
      terminalId = null
      term.dispose()
    }
  }, [sessionId, generation])

  return (
    <div className="pane term">
      <div className="term__host" data-testid="terminal-host" ref={host} />
      {ended ? (
        <div className="term__ended">
          <span>
            {ended.error
              ? `The shell could not start: ${ended.error}`
              : `The shell exited${ended.code !== null ? ` with code ${ended.code}` : ''}.`}
          </span>
          <Button size="sm" onClick={() => setGeneration((value) => value + 1)}>
            <RotateCcw size={12} />
            Restart
          </Button>
        </div>
      ) : null}
    </div>
  )
}
