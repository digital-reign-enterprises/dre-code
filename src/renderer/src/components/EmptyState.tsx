import { FolderOpen, KeyRound, Plus } from 'lucide-react'
import { useState } from 'react'
import { folderName, shortenHome, useApp } from '../store/app'
import { Button } from '../ui/Button'
import { BrandMark } from './BrandMark'
import './EmptyState.css'

export function EmptyState() {
  const recent = useApp((state) => state.settings.recentProjects)
  const auth = useApp((state) => state.auth)
  const mockEngine = useApp((state) => state.info?.mockEngine ?? false)
  const homeDir = useApp((state) => state.info?.homeDir)
  const setUi = useApp((state) => state.setUi)
  const openSettings = useApp((state) => state.openSettings)
  const createSession = useApp((state) => state.createSession)
  const [starting, setStarting] = useState<string | null>(null)

  const start = async (cwd: string): Promise<void> => {
    if (starting) return
    setStarting(cwd)
    await createSession({ cwd })
    setStarting(null)
  }

  const needsKey = auth?.source === 'none' && !mockEngine

  return (
    <div className="empty">
      <div className="empty__inner">
        <BrandMark size={56} />
        <h1 className="empty__title">DRE Code</h1>
        <p className="empty__lead">
          Point an agent at a project folder, describe the work, and approve each step as it reads, edits and runs things.
        </p>

        {needsKey ? (
          <div className="empty__callout" role="note">
            <KeyRound size={16} />
            <div>
              <strong>Add an API key to start.</strong>
              <p>
                DRE Code runs sessions with an Anthropic API key, or with cloud-provider credentials set in the environment.
              </p>
            </div>
            <Button size="sm" onClick={() => openSettings('account')}>
              Open settings
            </Button>
          </div>
        ) : null}

        <Button variant="primary" size="lg" data-testid="empty-new-session" onClick={() => setUi({ newSessionOpen: true })}>
          <Plus size={16} />
          New session
        </Button>

        {recent.length > 0 ? (
          <section className="empty__recent" aria-label="Recent folders">
            <h2>Recent folders</h2>
            <ul>
              {recent.slice(0, 6).map((dir) => (
                <li key={dir}>
                  <button type="button" className="empty__folder" disabled={starting !== null} onClick={() => void start(dir)}>
                    <FolderOpen size={15} />
                    <span className="empty__folder-name">{folderName(dir)}</span>
                    <span className="empty__folder-path truncate">{shortenHome(dir, homeDir)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <p className="empty__keys">
          <span className="kbd">Ctrl</span> <span className="kbd">N</span> new session &nbsp;&middot;&nbsp;
          <span className="kbd">Ctrl</span> <span className="kbd">,</span> settings &nbsp;&middot;&nbsp;
          <span className="kbd">Ctrl</span> <span className="kbd">B</span> sidebar
        </p>
      </div>
    </div>
  )
}
