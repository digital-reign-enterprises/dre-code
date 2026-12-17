import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  ChevronDown,
  ExternalLink,
  GitBranch,
  GitFork,
  GitMerge,
  GitPullRequest,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  FileDiff,
  GitBranchList,
  GitChangeStatus,
  GitFileChange,
  GitStatus,
  WorktreeCompareInfo
} from '@shared/types'
import { errorText, invoke } from '../../lib/api'
import { useApp, useSession } from '../../store/app'
import { Button, IconButton, Spinner } from '../../ui/Button'
import { Menu, type MenuEntry } from '../../ui/Menu'
import { DiffView } from '../diff/DiffView'

const LETTER: Record<GitChangeStatus, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  untracked: 'U',
  conflicted: 'C'
}

const LABEL: Record<GitChangeStatus, string> = {
  modified: 'Modified',
  added: 'Added',
  deleted: 'Deleted',
  renamed: 'Renamed',
  untracked: 'New, not yet tracked',
  conflicted: 'Merge conflict'
}

function splitPath(path: string): { name: string; dir: string } {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? { name: path, dir: '' } : { name: path.slice(slash + 1), dir: path.slice(0, slash) }
}

export function ChangesPane({ sessionId }: { sessionId: string }) {
  const session = useSession(sessionId)
  const status = session?.status ?? 'idle'
  const updatedAt = session?.updatedAt ?? 0
  const hasWorktree = !!session?.worktree
  const toast = useApp((state) => state.toast)

  const [git, setGit] = useState<GitStatus | null>(null)
  const [branches, setBranches] = useState<GitBranchList>({ current: null, branches: [] })
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [busyAction, setBusyAction] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [selectedScope, setSelectedScope] = useState<'staged' | 'unstaged'>('unstaged')
  const [diff, setDiff] = useState<FileDiff | null>(null)
  const [diffError, setDiffError] = useState<string | null>(null)
  const [diffLoading, setDiffLoading] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [generation, setGeneration] = useState(0)

  const [commitMessage, setCommitMessage] = useState('')
  const [draftingMsg, setDraftingMsg] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState<string | null>(null)
  const [confirmDiscardHunk, setConfirmDiscardHunk] = useState<number | null>(null)
  const [newBranchOpen, setNewBranchOpen] = useState(false)
  const [newBranchName, setNewBranchName] = useState('')
  const [syncing, setSyncing] = useState<'push' | 'pull' | 'pr' | null>(null)
  const [prOpen, setPrOpen] = useState(false)
  const [prTitle, setPrTitle] = useState('')
  const [prBody, setPrBody] = useState('')
  const [prDraft, setPrDraft] = useState(false)
  const [lastPrUrl, setLastPrUrl] = useState<string | null>(null)
  const [wtInfo, setWtInfo] = useState<WorktreeCompareInfo | null>(null)
  const [confirmMergeWt, setConfirmMergeWt] = useState(false)
  const [mergingWt, setMergingWt] = useState(false)

  const statusRequest = useRef(0)
  const diffRequest = useRef(0)

  const applyGitStatus = useCallback((next: GitStatus): void => {
    setGit(next)
    setError(null)
    setGeneration((value) => value + 1)
  }, [])

  const refreshBranches = useCallback(async () => {
    try {
      const list = await invoke('git.branches', sessionId)
      setBranches(list)
    } catch {
      // non-repo or transient error
    }
  }, [sessionId])

  const refreshWorktreeInfo = useCallback(async () => {
    if (!hasWorktree) {
      setWtInfo(null)
      return
    }
    try {
      const next = await invoke('git.compareWorktree', sessionId)
      setWtInfo(next)
    } catch {
      setWtInfo(null)
    }
  }, [hasWorktree, sessionId])

  const refresh = useCallback(async () => {
    const id = ++statusRequest.current
    setLoading(true)
    try {
      const result = await invoke('git.status', sessionId)
      if (id !== statusRequest.current) return
      applyGitStatus(result)
      if (result.isRepo) void refreshBranches()
      if (hasWorktree) void refreshWorktreeInfo()
    } catch (failure) {
      if (id === statusRequest.current) setError(errorText(failure))
    } finally {
      if (id === statusRequest.current) setLoading(false)
    }
  }, [sessionId, applyGitStatus, refreshBranches, hasWorktree, refreshWorktreeInfo])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // Refresh when a turn ends, when session metadata updates while idle (e.g. checkpoint restore), and while running.
  const previous = useRef(status)
  useEffect(() => {
    if (previous.current === 'running' && status !== 'running') void refresh()
    previous.current = status
  }, [status, refresh])
  useEffect(() => {
    if (status === 'idle' && updatedAt > 0) void refresh()
  }, [updatedAt, status, refresh])
  useEffect(() => {
    if (status !== 'running') return
    const timer = setInterval(() => void refresh(), 5000)
    return () => clearInterval(timer)
  }, [status, refresh])

  // Keep the selection on a file that still has changes; start with the first one.
  useEffect(() => {
    if (!git) return
    const nextPath =
      selected && git.files.some((file) => file.path === selected) ? selected : (git.files[0]?.path ?? null)
    if (nextPath !== selected) setSelected(nextPath)
    if (nextPath) {
      const match = git.files.find((f) => f.path === nextPath)
      if (match) {
        const hasUnstaged = match.unstaged ?? !match.staged
        if (selectedScope === 'staged' && !match.staged && hasUnstaged) setSelectedScope('unstaged')
        else if (selectedScope === 'unstaged' && !hasUnstaged && match.staged) setSelectedScope('staged')
      }
    }
    setConfirmDiscard((current) =>
      current && git.files.some((file) => file.path === current) ? current : null
    )
    setConfirmDiscardHunk(null)
  }, [git, selected, selectedScope])

  useEffect(() => {
    if (!selected) {
      setDiff(null)
      setDiffError(null)
      return
    }
    const id = ++diffRequest.current
    setDiffLoading(true)
    invoke('git.fileDiff', sessionId, selected, selectedScope)
      .then((result) => {
        if (id !== diffRequest.current) return
        setDiff(result)
        setDiffError(null)
      })
      .catch((failure) => {
        if (id !== diffRequest.current) return
        setDiff(null)
        setDiffError(errorText(failure))
      })
      .finally(() => {
        if (id === diffRequest.current) setDiffLoading(false)
      })
  }, [selected, selectedScope, generation, sessionId])

  const files = git?.files ?? []
  const stagedFiles = useMemo(() => files.filter((f) => f.staged), [files])
  const unstagedFiles = useMemo(() => files.filter((f) => f.unstaged ?? !f.staged), [files])

  const runGitAction = async (fn: () => Promise<GitStatus>, successToast?: string): Promise<void> => {
    if (busyAction) return
    setBusyAction(true)
    try {
      const next = await fn()
      applyGitStatus(next)
      if (next.isRepo) void refreshBranches()
      if (successToast) toast(successToast)
    } catch (failure) {
      toast(errorText(failure), 'error')
    } finally {
      setBusyAction(false)
    }
  }

  const handleSuggestCommit = async (): Promise<void> => {
    if (draftingMsg) return
    setDraftingMsg(true)
    try {
      const draft = await invoke('git.suggestCommitMessage', sessionId)
      if (draft) setCommitMessage(draft)
    } catch (failure) {
      toast(errorText(failure), 'error')
    } finally {
      setDraftingMsg(false)
    }
  }

  const handleCommit = async (): Promise<void> => {
    const msg = commitMessage.trim()
    if (!msg || busyAction) return
    setBusyAction(true)
    try {
      if (stagedFiles.length === 0) {
        const stagedStatus = await invoke('git.stage', sessionId)
        applyGitStatus(stagedStatus)
      }
      const res = await invoke('git.commit', sessionId, msg)
      setCommitMessage('')
      applyGitStatus(res.status)
      void refreshBranches()
      toast(`Committed ${res.hash}: ${res.summary}`)
    } catch (failure) {
      toast(errorText(failure), 'error')
    } finally {
      setBusyAction(false)
    }
  }

  const handleCreateBranch = async (): Promise<void> => {
    const clean = newBranchName.trim()
    if (!clean) return
    await runGitAction(() => invoke('git.switchBranch', sessionId, clean, true), `Switched to new branch ${clean}`)
    setNewBranchName('')
    setNewBranchOpen(false)
  }

  const handlePush = async (): Promise<void> => {
    if (syncing || busyAction) return
    setSyncing('push')
    try {
      const res = await invoke('git.push', sessionId)
      applyGitStatus(res.status)
      void refreshBranches()
      toast(res.status.branch ? `Pushed ${res.status.branch} to origin` : 'Pushed to origin')
    } catch (failure) {
      toast(errorText(failure), 'error')
    } finally {
      setSyncing(null)
    }
  }

  const handlePull = async (): Promise<void> => {
    if (syncing || busyAction) return
    setSyncing('pull')
    try {
      const res = await invoke('git.pull', sessionId)
      applyGitStatus(res.status)
      void refreshBranches()
      toast(res.output || 'Pulled latest changes')
    } catch (failure) {
      toast(errorText(failure), 'error')
    } finally {
      setSyncing(null)
    }
  }

  const togglePrDrawer = (): void => {
    setPrOpen((prev) => {
      const next = !prev
      if (next && !prTitle.trim()) {
        const branchTitle = (git?.branch ?? '').replace(/^(feat|fix|chore|dre)\//i, '').replace(/[-_]+/g, ' ').trim()
        setPrTitle(commitMessage.trim().split(/\r?\n/)[0] || branchTitle || '')
      }
      return next
    })
  }

  const handleCreatePr = async (): Promise<void> => {
    const title = prTitle.trim()
    if (!title || syncing || busyAction) return
    setSyncing('pr')
    try {
      const res = await invoke('git.createPr', sessionId, { title, body: prBody, draft: prDraft })
      setPrOpen(false)
      setPrTitle('')
      setPrBody('')
      if (res.url) {
        setLastPrUrl(res.url)
        toast('Pull request created.')
      } else {
        toast(res.output || 'Pull request created.')
      }
    } catch (failure) {
      toast(errorText(failure), 'error')
    } finally {
      setSyncing(null)
    }
  }

  const handleMergeWorktree = async (): Promise<void> => {
    if (!wtInfo || mergingWt || busyAction) return
    if (!confirmMergeWt) {
      setConfirmMergeWt(true)
      return
    }
    setConfirmMergeWt(false)
    setMergingWt(true)
    try {
      const res = await invoke('git.mergeWorktree', sessionId)
      toast(res.summary)
      await refresh()
    } catch (failure) {
      toast(errorText(failure), 'error')
    } finally {
      setMergingWt(false)
    }
  }

  const selectedFile = useMemo(
    () => files.find((f) => f.path === selected) ?? null,
    [files, selected]
  )
  const canHunkStage =
    !!selectedFile &&
    selectedFile.status !== 'untracked' &&
    selectedFile.status !== 'added' &&
    selectedFile.status !== 'deleted' &&
    !diff?.binary &&
    !diff?.tooLarge

  const branchMenuItems: MenuEntry[] = useMemo(() => {
    const items: MenuEntry[] = [{ heading: 'Switch branch' }]
    for (const branchName of branches.branches) {
      const current = branchName === (git?.branch ?? branches.current)
      items.push({
        id: `br-${branchName}`,
        label: branchName,
        checked: current,
        onSelect: () => {
          if (!current) {
            void runGitAction(
              () => invoke('git.switchBranch', sessionId, branchName, false),
              `Switched to ${branchName}`
            )
          }
        }
      })
    }
    items.push(
      { separator: true },
      {
        id: 'br-new',
        label: 'New branch…',
        icon: <Plus size={13} />,
        onSelect: () => setNewBranchOpen(true)
      }
    )
    return items
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branches, git?.branch, sessionId])

  const renderFileRow = (file: GitFileChange, section: 'staged' | 'unstaged') => {
    const { name, dir } = splitPath(file.path)
    const isConfirming = section === 'unstaged' && confirmDiscard === file.path
    const isRowSelected = selected === file.path && selectedScope === section
    return (
      <li key={`${section}:${file.path}`}>
        <div className={isRowSelected ? 'changes__row is-active' : 'changes__row'}>
          <button
            type="button"
            className="changes__file"
            data-testid="changes-file"
            aria-current={isRowSelected ? 'true' : undefined}
            title={`${LABEL[file.status]}${file.oldPath ? ` from ${file.oldPath}` : ''}: ${file.path}`}
            onClick={() => {
              setSelected(file.path)
              setSelectedScope(section)
              setConfirmDiscardHunk(null)
            }}
          >
            <span className={`changes__badge changes__badge--${file.status}`}>{LETTER[file.status]}</span>
            <span className="changes__name truncate">
              {name}
              {dir ? <span className="changes__dir"> {dir}</span> : null}
            </span>
            {file.additions !== null && file.additions > 0 ? <span className="changes__add">+{file.additions}</span> : null}
            {file.deletions !== null && file.deletions > 0 ? <span className="changes__del">-{file.deletions}</span> : null}
          </button>
          <div className="changes__row-actions">
            {section === 'staged' ? (
              <IconButton
                label={`Unstage ${file.path}`}
                title="Unstage file"
                size="sm"
                disabled={busyAction}
                onClick={() => void runGitAction(() => invoke('git.unstage', sessionId, [file.path]))}
              >
                <Minus size={12} />
              </IconButton>
            ) : (
              <>
                <IconButton
                  label={`Stage ${file.path}`}
                  title="Stage file"
                  size="sm"
                  disabled={busyAction}
                  onClick={() => void runGitAction(() => invoke('git.stage', sessionId, [file.path]))}
                >
                  <Plus size={12} />
                </IconButton>
                {isConfirming ? (
                  <button
                    type="button"
                    className="changes__discard-confirm"
                    title="Click again to permanently discard changes"
                    disabled={busyAction}
                    onClick={() => {
                      setConfirmDiscard(null)
                      void runGitAction(
                        () => invoke('git.discard', sessionId, file.path),
                        `Discarded changes in ${name}`
                      )
                    }}
                  >
                    Sure?
                  </button>
                ) : (
                  <IconButton
                    label={`Discard changes in ${file.path}`}
                    title="Discard changes"
                    size="sm"
                    disabled={busyAction}
                    onClick={() => setConfirmDiscard(file.path)}
                  >
                    <RotateCcw size={11} />
                  </IconButton>
                )}
              </>
            )}
          </div>
        </div>
      </li>
    )
  }

  return (
    <div className="pane changes">
      <div className="pane-toolbar">
        {git?.isRepo ? (
          <Menu
            align="left"
            items={branchMenuItems}
            trigger={(props) => (
              <button
                type="button"
                className="changes__branch changes__branch-btn truncate"
                title={git.root ?? undefined}
                {...props}
              >
                <GitBranch size={13} />
                <span className="truncate">{git.branch ?? 'unknown branch'}</span>
                {git.ahead > 0 ? <span className="muted">&uarr;{git.ahead}</span> : null}
                {git.behind > 0 ? <span className="muted">&darr;{git.behind}</span> : null}
                <ChevronDown size={11} />
              </button>
            )}
          />
        ) : (
          <span />
        )}
        <span className="grow" />
        {git?.isRepo ? <span className="muted pane-toolbar__count">{files.length} changed</span> : null}
        <IconButton label="Refresh" onClick={() => void refresh()}>
          {loading ? <Spinner /> : <RefreshCw size={14} />}
        </IconButton>
      </div>

      {git?.isRepo ? (
        <div className="changes__sync" data-testid="git-sync-bar">
          <Button
            size="sm"
            variant="ghost"
            data-testid="git-pull"
            disabled={!git.remoteUrl || busyAction || syncing !== null}
            title={git.remoteUrl ? 'Pull latest changes (fast-forward only)' : 'No origin remote configured'}
            onClick={() => void handlePull()}
          >
            {syncing === 'pull' ? <Spinner /> : <ArrowDownToLine size={12} />}
            <span>Pull{git.behind > 0 ? ` ↓${git.behind}` : ''}</span>
          </Button>
          <Button
            size="sm"
            variant={git.ahead > 0 ? 'primary' : 'ghost'}
            data-testid="git-push"
            disabled={!git.remoteUrl || busyAction || syncing !== null}
            title={
              !git.remoteUrl
                ? 'No origin remote configured'
                : git.hasUpstream
                  ? 'Push commits to origin'
                  : 'Publish branch to origin'
            }
            onClick={() => void handlePush()}
          >
            {syncing === 'push' ? <Spinner /> : <ArrowUpFromLine size={12} />}
            <span>{!git.hasUpstream ? 'Publish' : git.ahead > 0 ? `Push ↑${git.ahead}` : 'Push'}</span>
          </Button>
          <Button
            size="sm"
            variant={prOpen ? 'primary' : 'ghost'}
            data-testid="git-pr-toggle"
            disabled={!git.remoteUrl || busyAction || syncing !== null}
            title="Create a GitHub Pull Request via gh CLI"
            onClick={togglePrDrawer}
          >
            <GitPullRequest size={12} />
            <span>PR</span>
          </Button>
          <span className="grow" />
          {lastPrUrl ? (
            <button
              type="button"
              className="changes__pr-link"
              title={lastPrUrl}
              onClick={() => void invoke('app.openExternal', lastPrUrl).catch(() => {})}
            >
              <span>Open PR</span>
              <ExternalLink size={11} />
            </button>
          ) : !git.remoteUrl ? (
            <span className="muted" style={{ fontSize: 11 }}>
              Local only
            </span>
          ) : null}
        </div>
      ) : null}

      {hasWorktree && wtInfo ? (
        <div className="changes__worktree" data-testid="worktree-merge-bar">
          <GitFork size={12} className="changes__wt-icon" />
          <span className="changes__wt-info truncate">
            {wtInfo.commitsAhead > 0
              ? `${wtInfo.commitsAhead} commit${wtInfo.commitsAhead === 1 ? '' : 's'} ahead of ${wtInfo.targetBranch} (${wtInfo.filesChanged} ${wtInfo.filesChanged === 1 ? 'file' : 'files'})`
              : `Up to date with ${wtInfo.targetBranch}`}
          </span>
          <Button
            size="sm"
            variant={wtInfo.commitsAhead > 0 && !wtInfo.worktreeDirty && !wtInfo.mainDirty ? 'primary' : 'ghost'}
            disabled={mergingWt || busyAction || wtInfo.commitsAhead === 0 || wtInfo.worktreeDirty || wtInfo.mainDirty}
            title={
              wtInfo.worktreeDirty
                ? 'Commit or discard uncommitted changes inside this worktree first'
                : wtInfo.mainDirty
                  ? 'Your main repository has uncommitted changes; commit or stash them first'
                  : wtInfo.commitsAhead === 0
                    ? 'Make at least one commit on this worktree branch to merge'
                    : `Merge ${wtInfo.branch} into ${wtInfo.targetBranch}`
            }
            data-testid="worktree-merge-btn"
            onClick={() => void handleMergeWorktree()}
          >
            {mergingWt ? <Spinner /> : <GitMerge size={12} />}
            <span>{confirmMergeWt ? `Confirm merge into ${wtInfo.targetBranch}?` : `Merge → ${wtInfo.targetBranch}`}</span>
          </Button>
        </div>
      ) : null}

      {prOpen && git?.isRepo ? (
        <div className="changes__pr" data-testid="git-pr-form">
          <input
            className="input"
            placeholder="Pull request title"
            aria-label="Pull request title"
            value={prTitle}
            onChange={(e) => setPrTitle(e.target.value)}
          />
          <textarea
            className="textarea changes__pr-body"
            rows={2}
            placeholder="Description (optional)"
            aria-label="Pull request description"
            value={prBody}
            onChange={(e) => setPrBody(e.target.value)}
          />
          <div className="changes__pr-foot">
            <label className="changes__pr-draft">
              <input type="checkbox" checked={prDraft} onChange={(e) => setPrDraft(e.target.checked)} />
              <span>Draft PR</span>
            </label>
            <span className="grow" />
            <Button size="sm" variant="ghost" onClick={() => setPrOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!prTitle.trim() || syncing !== null}
              onClick={() => void handleCreatePr()}
            >
              {syncing === 'pr' ? <Spinner /> : <GitPullRequest size={12} />}
              Create PR
            </Button>
          </div>
        </div>
      ) : null}

      {newBranchOpen && git?.isRepo ? (
        <div className="changes__new-branch">
          <input
            className="input mono"
            placeholder="feat/new-branch"
            aria-label="New branch name"
            autoFocus
            value={newBranchName}
            onChange={(event) => setNewBranchName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void handleCreateBranch()
              } else if (event.key === 'Escape') {
                setNewBranchOpen(false)
              }
            }}
          />
          <IconButton label="Create branch" size="sm" disabled={!newBranchName.trim() || busyAction} onClick={() => void handleCreateBranch()}>
            <Check size={13} />
          </IconButton>
          <IconButton label="Cancel" size="sm" onClick={() => setNewBranchOpen(false)}>
            <X size={13} />
          </IconButton>
        </div>
      ) : null}

      {error ? (
        <p className="pane-note pane-note--error">{error}</p>
      ) : !git ? (
        <div className="pane-note">
          <Spinner />
        </div>
      ) : !git.isRepo ? (
        <div className="changes__init-empty">
          <p className="pane-note">This folder is not a git repository yet.</p>
          <Button
            size="sm"
            variant="primary"
            disabled={busyAction}
            onClick={() => void runGitAction(() => invoke('git.init', sessionId), 'Initialized git repository.')}
          >
            <GitBranch size={13} />
            Initialize Git Repository
          </Button>
        </div>
      ) : files.length === 0 ? (
        <p className="pane-note">No changes. The working tree matches the last commit.</p>
      ) : (
        <>
          <div className="changes__commit">
            <textarea
              className="textarea changes__commit-input"
              rows={2}
              placeholder="Commit message (Ctrl+Enter to commit)"
              aria-label="Commit message"
              value={commitMessage}
              onChange={(event) => setCommitMessage(event.target.value)}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                  event.preventDefault()
                  void handleCommit()
                }
              }}
            />
            <div className="changes__commit-bar">
              <Button
                size="sm"
                variant="ghost"
                title="Generate commit message from diff"
                disabled={draftingMsg || busyAction}
                onClick={() => void handleSuggestCommit()}
              >
                {draftingMsg ? <Spinner /> : <Sparkles size={12} />}
                Draft message
              </Button>
              <span className="grow" />
              <Button
                size="sm"
                variant="primary"
                disabled={!commitMessage.trim() || busyAction}
                onClick={() => void handleCommit()}
              >
                {stagedFiles.length > 0 ? `Commit (${stagedFiles.length})` : 'Stage all & Commit'}
              </Button>
            </div>
          </div>

          <div className="changes__lists">
            {stagedFiles.length > 0 ? (
              <div className="changes__group">
                <div className="changes__group-head">
                  <span>Staged ({stagedFiles.length})</span>
                  <button
                    type="button"
                    className="changes__group-btn"
                    disabled={busyAction}
                    onClick={() => void runGitAction(() => invoke('git.unstage', sessionId))}
                  >
                    Unstage all
                  </button>
                </div>
                <ul className="changes__list" aria-label="Staged files">
                  {stagedFiles.map((file) => renderFileRow(file, 'staged'))}
                </ul>
              </div>
            ) : null}

            {unstagedFiles.length > 0 ? (
              <div className="changes__group">
                <div className="changes__group-head">
                  <span>Changes ({unstagedFiles.length})</span>
                  <button
                    type="button"
                    className="changes__group-btn"
                    disabled={busyAction}
                    onClick={() => void runGitAction(() => invoke('git.stage', sessionId))}
                  >
                    Stage all
                  </button>
                </div>
                <ul className="changes__list" aria-label="Changed files">
                  {unstagedFiles.map((file) => renderFileRow(file, 'unstaged'))}
                </ul>
              </div>
            ) : null}
          </div>

          <div className="changes__diff">
            {selected ? (
              <div className="pane-toolbar pane-toolbar--sub">
                <span className="truncate selectable mono" title={selected}>
                  {diff?.oldPath ? `${diff.oldPath} → ` : ''}
                  {selected}
                  {canHunkStage ? ` (${selectedScope})` : ''}
                </span>
                <span className="grow" />
                <button
                  type="button"
                  className={wrap ? 'tab is-active' : 'tab'}
                  aria-pressed={wrap}
                  onClick={() => setWrap((value) => !value)}
                >
                  Wrap
                </button>
              </div>
            ) : null}
            {diffError ? (
              <p className="pane-note pane-note--error">{diffError}</p>
            ) : diffLoading && !diff ? (
              <div className="pane-note">
                <Spinner />
              </div>
            ) : diff ? (
              diff.binary ? (
                <p className="pane-note">Binary file; there is no text diff to show.</p>
              ) : diff.tooLarge ? (
                <p className="pane-note">This diff is too large to show here.</p>
              ) : (
                <div className="changes__diff-body">
                  <DiffView
                    hunks={diff.hunks}
                    wrap={wrap}
                    renderHunkActions={
                      canHunkStage
                        ? (_hunk, hunkIndex) =>
                            selectedScope === 'staged' ? (
                              <button
                                type="button"
                                className="changes__hunk-btn"
                                data-testid="git-unstage-hunk"
                                disabled={busyAction}
                                onClick={() =>
                                  void runGitAction(() =>
                                    invoke('git.unstageHunk', sessionId, selected!, hunkIndex)
                                  )
                                }
                              >
                                Unstage hunk
                              </button>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="changes__hunk-btn changes__hunk-btn--accent"
                                  data-testid="git-stage-hunk"
                                  disabled={busyAction}
                                  onClick={() =>
                                    void runGitAction(() =>
                                      invoke('git.stageHunk', sessionId, selected!, hunkIndex)
                                    )
                                  }
                                >
                                  Stage hunk
                                </button>
                                <button
                                  type="button"
                                  className={
                                    confirmDiscardHunk === hunkIndex
                                      ? 'changes__hunk-btn changes__hunk-btn--danger'
                                      : 'changes__hunk-btn'
                                  }
                                  data-testid="git-discard-hunk"
                                  disabled={busyAction}
                                  onClick={() => {
                                    if (confirmDiscardHunk !== hunkIndex) {
                                      setConfirmDiscardHunk(hunkIndex)
                                      return
                                    }
                                    setConfirmDiscardHunk(null)
                                    void runGitAction(
                                      () => invoke('git.discardHunk', sessionId, selected!, hunkIndex),
                                      'Reverted hunk'
                                    )
                                  }}
                                >
                                  {confirmDiscardHunk === hunkIndex ? 'Sure?' : 'Revert'}
                                </button>
                              </>
                            )
                        : undefined
                    }
                  />
                </div>
              )
            ) : null}
          </div>
        </>
      )}
    </div>
  )
}
