import { AlertTriangle, Bug, Copy, FolderOpen, RotateCw } from 'lucide-react'
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { invoke } from '../lib/api'
import { Button } from '../ui/Button'
import './ErrorBoundary.css'

interface Props {
  children: ReactNode
}

interface State {
  error: Error | null
  componentStack: string
  copied: boolean
}

const FALLBACK_GITHUB_ISSUE_URL =
  'https://github.com/digital-reign-enterprises/dre-code/issues/new?template=bug_report.md'

export class ErrorBoundary extends Component<Props, State> {
  state: State = {
    error: null,
    componentStack: '',
    copied: false
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    const componentStack = info.componentStack ?? ''
    this.setState({ componentStack })
    void invoke('diagnostics.logRendererError', {
      level: 'error',
      source: 'ErrorBoundary',
      message: error.message || String(error),
      stack: error.stack,
      componentStack
    }).catch(() => {})
  }

  private handleReload = (): void => {
    window.location.reload()
  }

  private handleCopy = async (): Promise<void> => {
    const { error, componentStack } = this.state
    let text = [
      `Error: ${error?.message ?? 'Unknown error'}`,
      error?.stack ?? '',
      componentStack ? `Component stack:\n${componentStack}` : ''
    ]
      .filter(Boolean)
      .join('\n\n')

    try {
      const summary = await invoke('diagnostics.summary')
      text = summary.reportText
    } catch {
      // Fall back to local error text
    }

    try {
      await navigator.clipboard.writeText(text)
      this.setState({ copied: true })
      setTimeout(() => this.setState({ copied: false }), 2000)
    } catch {
      // Ignore clipboard failure
    }
  }

  private handleOpenLogs = (): void => {
    void invoke('diagnostics.openLogsFolder').catch(() => {})
  }

  private handleReportBug = async (): Promise<void> => {
    let url = FALLBACK_GITHUB_ISSUE_URL
    try {
      const summary = await invoke('diagnostics.summary')
      url = summary.githubIssueUrl
    } catch {
      // Use fallback URL
    }
    void invoke('app.openExternal', url).catch(() => {})
  }

  render(): ReactNode {
    if (!this.state.error) return this.props.children

    const { error, componentStack, copied } = this.state
    const trace = [error.stack || error.message, componentStack].filter(Boolean).join('\n\n')

    return (
      <div className="crash-screen" role="alert">
        <div className="crash-screen__card">
          <div className="crash-screen__head">
            <div className="crash-screen__icon">
              <AlertTriangle size={18} />
            </div>
            <div>
              <h2 className="crash-screen__title">Something went wrong in DRE Code</h2>
              <p className="crash-screen__sub">
                The error was saved locally to your redacted diagnostics log. Your sessions and files on disk are safe.
              </p>
            </div>
          </div>

          <div className="crash-screen__actions">
            <Button variant="primary" size="sm" onClick={this.handleReload}>
              <RotateCw size={13} />
              Reload Window
            </Button>
            <Button size="sm" onClick={() => void this.handleCopy()}>
              <Copy size={13} />
              {copied ? 'Copied!' : 'Copy Redacted Diagnostics'}
            </Button>
            <Button size="sm" onClick={this.handleOpenLogs}>
              <FolderOpen size={13} />
              Open Logs
            </Button>
            <Button size="sm" onClick={() => void this.handleReportBug()}>
              <Bug size={13} />
              Report Bug on GitHub
            </Button>
          </div>

          <details className="crash-screen__details">
            <summary>Technical details</summary>
            <pre className="crash-screen__trace selectable">{trace}</pre>
          </details>
        </div>
      </div>
    )
  }
}
