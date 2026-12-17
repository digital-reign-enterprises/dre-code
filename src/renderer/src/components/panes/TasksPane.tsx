import { Globe, Square, Terminal, X } from 'lucide-react'
import { useState } from 'react'
import { cost, duration, tokens } from '../../lib/format'
import { useApp, useSession } from '../../store/app'
import { IconButton } from '../../ui/Button'
import { TaskList } from '../tasks/TaskList'

const CREDENTIAL: Record<string, string> = {
  ANTHROPIC_API_KEY: 'API key',
  apiKeyHelper: 'API key helper',
  '/login managed key': 'Console key',
  none: 'Cloud provider or token'
}

export function TasksPane({ sessionId }: { sessionId: string }) {
  const session = useSession(sessionId)
  const transcript = useApp((state) => state.views[sessionId]?.transcript ?? null)
  const processes = useApp((state) => state.processes)
  const stopProcess = useApp((state) => state.stopProcess)
  const removeProcess = useApp((state) => state.removeProcess)
  const openPreview = useApp((state) => state.openPreview)
  const [expandedLogs, setExpandedLogs] = useState<Record<string, boolean>>({})

  if (!session) return null
  const sessionProcs = processes.filter((p) => p.sessionId === sessionId)
  const stats = session.stats
  const init = transcript?.init ?? null
  const background = transcript?.backgroundTasks ?? []
  const contextPct =
    stats.contextTokens && stats.contextWindow ? `${Math.min(100, Math.round((stats.contextTokens / stats.contextWindow) * 100))}%` : 'Unknown'

  return (
    <div className="pane tasks-pane">
      <section className="tasks-pane__section">
        <h3>Background servers</h3>
        {sessionProcs.length > 0 ? (
          <ul className="tasks-pane__procs">
            {sessionProcs.map((proc) => {
              const running = proc.status === 'running'
              const logsOpen = !!expandedLogs[proc.id]
              return (
                <li key={proc.id} className="tasks-pane__proc">
                  <div className="tasks-pane__proc-head">
                    <span className={running ? 'dot dot--running' : proc.status === 'exited' && proc.exitCode ? 'dot dot--error' : 'dot'} />
                    <span className="tasks-pane__proc-label truncate" title={proc.command}>
                      {proc.label}
                    </span>
                    {proc.pid ? <span className="tasks-pane__proc-pid mono">#{proc.pid}</span> : null}
                    <IconButton
                      label={logsOpen ? 'Hide logs' : 'Show logs'}
                      title={logsOpen ? 'Hide server logs' : 'Show server logs'}
                      size="sm"
                      active={logsOpen}
                      onClick={() => setExpandedLogs((prev) => ({ ...prev, [proc.id]: !logsOpen }))}
                    >
                      <Terminal size={12} />
                    </IconButton>
                    {running ? (
                      <IconButton
                        label="Stop server"
                        title="Stop background process"
                        size="sm"
                        onClick={() => void stopProcess(proc.id)}
                      >
                        <Square size={11} fill="currentColor" />
                      </IconButton>
                    ) : (
                      <IconButton
                        label="Dismiss"
                        title="Remove from list"
                        size="sm"
                        onClick={() => void removeProcess(proc.id)}
                      >
                        <X size={12} />
                      </IconButton>
                    )}
                  </div>
                  {proc.urls.length > 0 ? (
                    <div className="tasks-pane__proc-urls">
                      {proc.urls.map((url) => (
                        <button
                          key={url}
                          type="button"
                          className="tasks-pane__proc-url"
                          title={`Open ${url} in Live Preview`}
                          onClick={() => openPreview(url)}
                        >
                          <Globe size={11} />
                          <span>{url.replace(/^https?:\/\//i, '')}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {logsOpen ? (
                    <pre className="t-pre tasks-pane__proc-log selectable">
                      {proc.outputTail.trim() || 'Waiting for output…'}
                    </pre>
                  ) : null}
                </li>
              )
            })}
          </ul>
        ) : (
          <p className="muted">No background dev servers running. Ask the agent to start one, or run a server with background mode.</p>
        )}
      </section>

      <section className="tasks-pane__section">
        <h3>Tasks</h3>
        {transcript && transcript.tasks.length > 0 ? (
          <TaskList tasks={transcript.tasks} />
        ) : (
          <p className="muted">No tasks yet. When the agent breaks the work into steps, they show up here.</p>
        )}
      </section>

      <section className="tasks-pane__section">
        <h3>Background work</h3>
        {background.length > 0 ? (
          <ul className="tasks-pane__bg">
            {background.map((task) => (
              <li key={task.taskId}>
                <span className={`badge ${task.status === 'running' ? 'badge--accent' : task.status === 'failed' ? 'badge--danger' : ''}`}>
                  {task.status}
                </span>
                <span className="tasks-pane__bg-text">
                  <span>{task.description}</span>
                  {task.summary ? <span className="muted">{task.summary}</span> : null}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">Nothing is running in the background.</p>
        )}
      </section>

      <section className="tasks-pane__section">
        <h3>Session</h3>
        <dl className="tasks-pane__facts">
          <dt>Turns</dt>
          <dd>{stats.turns}</dd>
          <dt>Time working</dt>
          <dd>{duration(stats.durationMs)}</dd>
          <dt>Tokens in / out</dt>
          <dd>
            {tokens(stats.inputTokens)} / {tokens(stats.outputTokens)}
          </dd>
          <dt>Estimated cost</dt>
          <dd>{cost(stats.costUsd)}</dd>
          <dt>Context in use</dt>
          <dd>{contextPct}</dd>
          <dt>Model</dt>
          <dd>{init?.model ?? session.model ?? 'Engine default'}</dd>
          {init ? (
            <>
              <dt>Engine</dt>
              <dd>{init.engineVersion}</dd>
              <dt>Credential</dt>
              <dd>{CREDENTIAL[init.apiKeySource] ?? init.apiKeySource}</dd>
            </>
          ) : null}
          <dt>Folder</dt>
          <dd className="selectable">{session.cwd}</dd>
        </dl>
        {init && init.mcpServers.length > 0 ? (
          <>
            <h4>Tool servers</h4>
            <ul className="tasks-pane__servers">
              {init.mcpServers.map((server) => (
                <li key={server.name}>
                  <span className={server.status === 'connected' ? 'dot dot--running' : server.status === 'failed' ? 'dot dot--error' : 'dot'} />
                  <span className="truncate">{server.name}</span>
                  <span className="muted">{server.status}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>
    </div>
  )
}
