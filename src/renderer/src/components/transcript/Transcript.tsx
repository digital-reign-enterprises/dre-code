import { ArrowDown } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Activity } from '@shared/transcript'
import { folderName, useApp, useSession } from '../../store/app'
import { Spinner } from '../../ui/Button'
import { ItemView, TranscriptContext } from './items'
import './Transcript.css'

const ACTIVITY_LABEL: Record<Activity, string> = {
  idle: 'Working',
  thinking: 'Thinking',
  responding: 'Writing',
  tool: 'Working',
  compacting: 'Summarising the conversation',
  retrying: 'Retrying'
}

/** How close to the bottom (px) still counts as "following along". */
const STICK_THRESHOLD = 48

export function Transcript({ sessionId }: { sessionId: string }) {
  const session = useSession(sessionId)
  const transcript = useApp((state) => state.views[sessionId]?.transcript ?? null)
  const loaded = useApp((state) => state.views[sessionId]?.loaded ?? false)
  const showThinking = useApp((state) => state.settings.showThinking)
  const scroller = useRef<HTMLDivElement>(null)
  const column = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const [following, setFollowing] = useState(true)

  const cwd = session?.cwd ?? ''
  const context = useMemo(() => ({ sessionId, cwd, showThinking }), [sessionId, cwd, showThinking])

  const toBottom = useCallback(() => {
    const el = scroller.current
    if (el) el.scrollTop = el.scrollHeight
  }, [])

  useLayoutEffect(() => {
    if (stick.current) toBottom()
  }, [transcript, session?.status, toBottom])

  // Content can grow after render (images, expanded cards); keep following if we were.
  useEffect(() => {
    const target = column.current
    if (!target) return
    const observer = new ResizeObserver(() => {
      if (stick.current) toBottom()
    })
    observer.observe(target)
    return () => observer.disconnect()
  }, [toBottom])

  const onScroll = (): void => {
    const el = scroller.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_THRESHOLD
    stick.current = atBottom
    if (atBottom !== following) setFollowing(atBottom)
  }

  const jump = (): void => {
    // An instant jump: a smooth scroll fires scroll events far from the bottom, which
    // would turn following off again while new content keeps arriving.
    stick.current = true
    setFollowing(true)
    toBottom()
  }

  if (!session) return null
  const items = transcript?.items ?? []
  const status = session.status

  return (
    <TranscriptContext.Provider value={context}>
      <div className="transcript-wrap">
        <div className="transcript" data-testid="transcript" ref={scroller} onScroll={onScroll}>
          <div className="transcript__col" ref={column}>
            {!loaded ? (
              <div className="transcript__loading">
                <Spinner />
              </div>
            ) : items.length === 0 ? (
              <div className="transcript__intro">
                <h2>What should happen in {folderName(cwd)}?</h2>
                <p>
                  Describe the change, the bug or the question. The agent works inside this folder and asks before it
                  runs commands or changes files, unless the approval mode says otherwise.
                </p>
                <ul>
                  <li>
                    Type <span className="kbd">/</span> for commands and <span className="kbd">@</span> to mention a file.
                  </li>
                  <li>Paste or drop screenshots to show what you mean.</li>
                </ul>
              </div>
            ) : (
              items.map((item) => <ItemView key={item.id} item={item} />)
            )}
            {status === 'running' ? (
              <div className="t-activity" role="status">
                <Spinner />
                {ACTIVITY_LABEL[transcript?.activity ?? 'idle']}
              </div>
            ) : status === 'awaiting_input' ? (
              <div className="t-activity t-activity--wait" role="status">
                Waiting for your decision below
              </div>
            ) : null}
          </div>
        </div>
        {!following ? (
          <button
            type="button"
            className="btn btn--sm transcript__jump"
            aria-label="Jump to latest"
            title="Jump to latest"
            onClick={jump}
          >
            <ArrowDown size={15} />
          </button>
        ) : null}
      </div>
    </TranscriptContext.Provider>
  )
}
