import { FolderOpen, FolderPlus, X } from 'lucide-react'
import { useCallback, useEffect, useState, type KeyboardEvent } from 'react'
import type { PermissionMode } from '@shared/types'
import { invoke } from '../lib/api'
import { modeOptions } from '../lib/modes'
import { folderName, useApp } from '../store/app'
import { Button, Switch } from '../ui/Button'
import { Dialog } from '../ui/Dialog'
import './NewSessionDialog.css'

export function NewSessionDialog() {
  const open = useApp((state) => state.ui.newSessionOpen)
  const settings = useApp((state) => state.settings)
  const models = useApp((state) => state.models)
  const setUi = useApp((state) => state.setUi)
  const createSession = useApp((state) => state.createSession)
  const [folder, setFolder] = useState('')
  const [extraFolders, setExtraFolders] = useState<string[]>([])
  const [name, setName] = useState('')
  const [model, setModel] = useState<string>('')
  const [mode, setMode] = useState<PermissionMode>('default')
  const [isolate, setIsolate] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!open) return
    setFolder(settings.recentProjects[0] ?? '')
    setExtraFolders([])
    setName('')
    setModel(settings.defaultModel ?? '')
    setMode(settings.defaultPermissionMode)
    setIsolate(false)
    setBusy(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const close = useCallback(() => setUi({ newSessionOpen: false }), [setUi])

  const browse = async (): Promise<void> => {
    const picked = await invoke('app.pickDirectory').catch(() => null)
    if (picked) setFolder(picked)
  }

  const addExtraFolder = async (): Promise<void> => {
    const picked = await invoke('app.pickDirectory').catch(() => null)
    if (!picked) return
    if (!folder.trim()) {
      setFolder(picked)
      return
    }
    if (picked.toLowerCase() === folder.trim().toLowerCase()) return
    setExtraFolders((prev) => (prev.some((p) => p.toLowerCase() === picked.toLowerCase()) ? prev : [...prev, picked]))
  }

  const removeExtraFolder = (target: string): void => {
    setExtraFolders((prev) => prev.filter((p) => p !== target))
  }

  const submit = async (): Promise<void> => {
    const cwd = folder.trim()
    if (!cwd || busy) return
    setBusy(true)
    const created = await createSession({
      cwd,
      ...(extraFolders.length > 0 ? { additionalDirs: extraFolders } : {}),
      ...(name.trim() ? { title: name.trim() } : {}),
      model: model.trim() ? model.trim() : null,
      permissionMode: mode,
      isolateInWorktree: isolate
    })
    if (!created) setBusy(false)
  }

  const onEnter = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submit()
    }
  }

  const options = modeOptions(settings.allowBypassMode)
  const selected = options.find((option) => option.id === mode)

  return (
    <Dialog
      open={open}
      onClose={close}
      title="New session"
      width={560}
      footer={
        <>
          <Button onClick={close}>Cancel</Button>
          <Button variant="primary" data-testid="new-session-create" disabled={!folder.trim() || busy} onClick={() => void submit()}>
            {busy ? 'Creating\u2026' : 'Create session'}
          </Button>
        </>
      }
    >
      <div className="new-session">
        <div className="field">
          <label className="field__label" htmlFor="new-session-folder">
            Workspace folders
          </label>
          <div className="new-session__folder">
            <input
              id="new-session-folder"
              className="input mono"
              data-testid="new-session-folder"
              data-autofocus=""
              placeholder={navigator.platform.startsWith('Win') ? 'C:\\path\\to\\project' : '/path/to/project'}
              spellCheck={false}
              value={folder}
              onChange={(event) => setFolder(event.target.value)}
              onKeyDown={onEnter}
            />
            <Button onClick={() => void browse()}>
              <FolderOpen size={14} />
              Browse
            </Button>
            <Button title="Attach another folder to this session" onClick={() => void addExtraFolder()}>
              <FolderPlus size={14} />
              Add folder
            </Button>
          </div>
          {extraFolders.length > 0 ? (
            <div className="new-session__extras">
              {extraFolders.map((extra) => (
                <div key={extra} className="new-session__extra-row">
                  <span className="badge">Extra</span>
                  <span className="mono truncate grow" title={extra}>
                    {extra}
                  </span>
                  <button
                    type="button"
                    className="new-session__extra-remove"
                    aria-label={`Remove ${extra}`}
                    onClick={() => removeExtraFolder(extra)}
                  >
                    <X size={13} />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
          {settings.recentProjects.length > 0 ? (
            <div className="new-session__recent">
              {settings.recentProjects.slice(0, 6).map((dir) => {
                const isPrimary = dir === folder
                const isExtra = extraFolders.includes(dir)
                return (
                  <button
                    key={dir}
                    type="button"
                    className={isPrimary || isExtra ? 'new-session__chip is-active' : 'new-session__chip'}
                    title={isPrimary ? `${dir} (Primary folder)` : `${dir} (Click to select, Shift+Click to attach as extra folder)`}
                    onClick={(event) => {
                      if (event.shiftKey && folder.trim() && dir.toLowerCase() !== folder.trim().toLowerCase()) {
                        setExtraFolders((prev) => (prev.includes(dir) ? prev.filter((p) => p !== dir) : [...prev, dir]))
                      } else {
                        setFolder(dir)
                      }
                    }}
                  >
                    {folderName(dir)}
                    {isExtra ? ' +' : ''}
                  </button>
                )
              })}
            </div>
          ) : null}
        </div>

        <div className="field">
          <label className="field__label" htmlFor="new-session-name">
            Name <span className="muted">(optional)</span>
          </label>
          <input
            id="new-session-name"
            className="input"
            placeholder="Named after your first message if left empty"
            maxLength={120}
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={onEnter}
          />
        </div>

        {models.length > 0 ? (
          <div className="field">
            <label className="field__label" htmlFor="new-session-model">
              Model
            </label>
            <select
              id="new-session-model"
              className="select"
              value={model}
              onChange={(event) => setModel(event.target.value)}
            >
              <option value="">Auto (Default ready provider)</option>
              {models.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.providerName} — {m.displayName}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <div className="field">
          <label className="field__label" htmlFor="new-session-mode">
            Approval mode
          </label>
          <select
            id="new-session-mode"
            className="select"
            value={mode}
            onChange={(event) => setMode(event.target.value as PermissionMode)}
          >
            {options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
          {selected ? <span className="field__hint">{selected.hint}</span> : null}
        </div>

        <div className="new-session__toggle">
          <div>
            <div className="field__label">Work in a separate git worktree</div>
            <div className="field__hint">
              The agent gets its own branch in a copy of the repository, so the original folder stays untouched. Needs a git
              repository with at least one commit.
            </div>
          </div>
          <Switch checked={isolate} onChange={setIsolate} label="Work in a separate git worktree" />
        </div>
      </div>
    </Dialog>
  )
}
