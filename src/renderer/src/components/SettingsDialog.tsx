import {
  Bot,
  Bug,
  Copy,
  FileText,
  FolderOpen,
  Globe,
  Info,
  KeyRound,
  Palette,
  Plug,
  Plus,
  RefreshCw,
  Smartphone,
  Trash,
  TriangleExclamationPoint
} from 'lucide-react'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import {
  VOICE_PRESETS,
  type AccentSetting,
  type AuthSource,
  type BrowserControlPolicy,
  type BrowserPairingInfo,
  type EffortLevel,
  type FontSizeSetting,
  type McpClientServerConfig,
  type McpConfigSnippet,
  type MobilePairingInfo,
  type PermissionMode,
  type PermissionRule,
  type ProviderProfile,
  type Settings,
  type ThemeSetting,
  type UpdateCheckResult,
  type VoiceId
} from '@shared/types'
import { errorText, invoke } from '../lib/api'
import { EFFORT_LABELS, modeOptions } from '../lib/modes'
import { speakTextAloud, stopSpeaking } from '../lib/voice'
import { useApp, type SettingsTab } from '../store/app'
import { Button, IconButton, Switch } from '../ui/Button'
import { Dialog } from '../ui/Dialog'
import { BrandMark } from './BrandMark'
import './SettingsDialog.css'

const TABS: { id: SettingsTab; label: string; icon: ReactNode }[] = [
  { id: 'general', label: 'General', icon: <Palette size={15} /> },
  { id: 'agent', label: 'Agent', icon: <Bot size={15} /> },
  { id: 'account', label: 'Providers', icon: <KeyRound size={15} /> },
  { id: 'mcp', label: 'MCP Hub', icon: <Plug size={15} /> },
  { id: 'browser', label: 'Browser', icon: <Globe size={15} /> },
  { id: 'mobile', label: 'Mobile', icon: <Smartphone size={15} /> },
  { id: 'about', label: 'About', icon: <Info size={15} /> }
]

const ACCENTS: { id: AccentSetting; label: string; swatch: string }[] = [
  { id: 'mint', label: 'Mint', swatch: '#35e0a1' },
  { id: 'azure', label: 'Azure', swatch: '#4da3ff' },
  { id: 'violet', label: 'Violet', swatch: '#9d8cff' },
  { id: 'amber', label: 'Amber', swatch: '#f5b94a' },
  { id: 'rose', label: 'Rose', swatch: '#ff7aa2' }
]

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

// ---------------------------------------------------------------- small building blocks

function Row({ label, hint, children, stacked = false }: { label: string; hint?: ReactNode; children: ReactNode; stacked?: boolean }) {
  return (
    <div className={stacked ? 'set-row set-row--stacked' : 'set-row'}>
      <div className="set-row__text">
        <div className="set-row__label">{label}</div>
        {hint ? <div className="set-row__hint">{hint}</div> : null}
      </div>
      <div className="set-row__control">{children}</div>
    </div>
  )
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  label
}: {
  value: T
  options: { id: T; label: string }[]
  onChange: (value: T) => void
  label: string
}) {
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          role="radio"
          aria-checked={value === option.id}
          className={value === option.id ? 'segmented__item is-active' : 'segmented__item'}
          onClick={() => onChange(option.id)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

function TextSetting({
  value,
  onCommit,
  placeholder,
  multiline = false,
  mono = false,
  label,
  validate
}: {
  value: string
  onCommit: (value: string) => void
  placeholder?: string
  multiline?: boolean
  mono?: boolean
  label: string
  validate?: (value: string) => string | null
}) {
  const [draft, setDraft] = useState(value)
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => setDraft(value), [value])
  const commit = (): void => {
    const issue = validate ? validate(draft) : null
    setProblem(issue)
    if (!issue && draft !== value) onCommit(draft)
  }
  const className = `${multiline ? 'textarea' : 'input'}${mono ? ' mono' : ''}${problem ? ' is-invalid' : ''}`
  const field = multiline ? (
    <textarea
      className={className}
      aria-label={label}
      placeholder={placeholder}
      rows={4}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
    />
  ) : (
    <input
      className={className}
      aria-label={label}
      aria-invalid={problem ? true : undefined}
      placeholder={placeholder}
      spellCheck={false}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') (event.target as HTMLInputElement).blur()
      }}
    />
  )
  return problem ? (
    <div>
      {field}
      <p className="set-error">{problem}</p>
    </div>
  ) : (
    field
  )
}

// ---------------------------------------------------------------- General Tab

function GeneralTab({ settings, update }: { settings: Settings; update: (patch: Partial<Settings>) => void }) {
  const [importing, setImporting] = useState(false)

  const handleImport = async (mode: 'legacy' | 'folder'): Promise<void> => {
    if (importing) return
    setImporting(true)
    try {
      const res =
        mode === 'legacy'
          ? await invoke('sessions.importLegacy')
          : await invoke('sessions.importFromDirectory')
      if (!res) return
      if (res.imported > 0) {
        useApp.getState().toast(`Imported ${res.imported} session${res.imported === 1 ? '' : 's'} into your sidebar!`)
      } else if (res.skipped > 0) {
        useApp.getState().toast(`All ${res.skipped} discovered sessions are already imported.`)
      } else {
        useApp.getState().toast('No additional sessions found to import.')
      }
    } catch (err) {
      useApp.getState().toast(`Import failed: ${errorText(err)}`, 'error')
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="set-section">
      <Row label="Theme">
        <Segmented<ThemeSetting>
          label="Theme"
          value={settings.theme}
          onChange={(theme) => update({ theme })}
          options={[
            { id: 'system', label: 'System' },
            { id: 'dark', label: 'Dark' },
            { id: 'light', label: 'Light' }
          ]}
        />
      </Row>
      <Row label="Accent colour">
        <div className="swatches" role="radiogroup" aria-label="Accent colour">
          {ACCENTS.map((accent) => (
            <button
              key={accent.id}
              type="button"
              role="radio"
              aria-checked={settings.accent === accent.id}
              aria-label={accent.label}
              title={accent.label}
              className={settings.accent === accent.id ? 'swatch is-active' : 'swatch'}
              style={{ background: accent.swatch }}
              onClick={() => update({ accent: accent.id })}
            />
          ))}
        </div>
      </Row>
      <Row label="Text size">
        <Segmented<FontSizeSetting>
          label="Text size"
          value={settings.fontSize}
          onChange={(fontSize) => update({ fontSize })}
          options={[
            { id: 'sm', label: 'Small' },
            { id: 'md', label: 'Medium' },
            { id: 'lg', label: 'Large' }
          ]}
        />
      </Row>
      <Row
        label="Send with Enter"
        hint={settings.sendWithEnter ? 'Shift+Enter starts a new line.' : 'Ctrl+Enter sends; Enter starts a new line.'}
      >
        <Switch label="Send with Enter" checked={settings.sendWithEnter} onChange={(sendWithEnter) => update({ sendWithEnter })} />
      </Row>
      <Row label="Desktop notifications" hint="When a session finishes or needs you while DRE Code is in the background.">
        <Switch label="Desktop notifications" checked={settings.notifications} onChange={(notifications) => update({ notifications })} />
      </Row>
      <Row
        label="Keep running in system tray"
        hint="Closing the window minimizes DRE Code to the taskbar system tray so active sessions and the MCP server keep running."
      >
        <Switch label="Keep running in system tray" checked={settings.closeToTray} onChange={(closeToTray) => update({ closeToTray })} />
      </Row>
      <Row label="Show the agent's thinking" hint="Reasoning blocks appear collapsed in the conversation.">
        <Switch label="Show the agent's thinking" checked={settings.showThinking} onChange={(showThinking) => update({ showThinking })} />
      </Row>
      <Row
        label="Import DRE Code sessions"
        hint="Import sessions from another DRE Code data folder or a backed-up DRE Code sessions directory."
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Button size="sm" variant="primary" disabled={importing} onClick={() => void handleImport('folder')}>
            {importing ? 'Importing…' : 'Import from DRE Code Folder…'}
          </Button>
          <Button size="sm" disabled={importing} onClick={() => void handleImport('legacy')}>
            Scan Local DRE Code Data
          </Button>
        </div>
      </Row>
    </div>
  )
}

// ---------------------------------------------------------------- Agent & Rules Tab

function EnvEditor({ value, onCommit }: { value: Record<string, string>; onCommit: (env: Record<string, string>) => void }) {
  const [rows, setRows] = useState(() => Object.entries(value).map(([key, entry]) => ({ key, value: entry })))

  const commit = (next: { key: string; value: string }[]): void => {
    const env: Record<string, string> = {}
    for (const row of next) if (ENV_NAME.test(row.key.trim())) env[row.key.trim()] = row.value
    const same = JSON.stringify(env) === JSON.stringify(value)
    if (!same) onCommit(env)
  }

  return (
    <div className="env">
      {rows.map((row, index) => {
        const invalid = row.key.trim() !== '' && !ENV_NAME.test(row.key.trim())
        return (
          <div key={index} className="env__row">
            <input
              className={invalid ? 'input mono env__key is-invalid' : 'input mono env__key'}
              placeholder="NAME"
              aria-label="Variable name"
              aria-invalid={invalid}
              spellCheck={false}
              value={row.key}
              onChange={(event) =>
                setRows((previous) => previous.map((entry, i) => (i === index ? { ...entry, key: event.target.value } : entry)))
              }
              onBlur={() => commit(rows)}
            />
            <input
              className="input mono"
              placeholder="value"
              aria-label="Variable value"
              spellCheck={false}
              value={row.value}
              onChange={(event) =>
                setRows((previous) => previous.map((entry, i) => (i === index ? { ...entry, value: event.target.value } : entry)))
              }
              onBlur={() => commit(rows)}
            />
            <IconButton
              label="Remove variable"
              onClick={() => {
                const next = rows.filter((_, i) => i !== index)
                setRows(next)
                commit(next)
              }}
            >
              <Trash size={14} />
            </IconButton>
          </div>
        )
      })}
      {rows.some((row) => row.key.trim() !== '' && !ENV_NAME.test(row.key.trim())) ? (
        <p className="set-error">Names may contain letters, digits and underscores, and cannot start with a digit.</p>
      ) : null}
      <Button size="sm" onClick={() => setRows((previous) => [...previous, { key: '', value: '' }])}>
        <Plus size={13} />
        Add variable
      </Button>
    </div>
  )
}

function AgentTab({ settings, update }: { settings: Settings; update: (patch: Partial<Settings>) => void }) {
  const options = modeOptions(settings.allowBypassMode)
  const models = useApp((state) => state.models)
  const [rules, setRules] = useState<PermissionRule[]>([])

  useEffect(() => {
    invoke('rules.list')
      .then(setRules)
      .catch(() => {})
  }, [settings.permissionRules])

  const removeRule = async (ruleId: string): Promise<void> => {
    const next = await invoke('rules.delete', ruleId).catch(() => null)
    if (next) setRules(next)
  }

  return (
    <div className="set-section">
      <Row label="Default model" hint="Used for new sessions when no specific model is selected.">
        <select
          className="select"
          aria-label="Default model"
          value={settings.defaultModel ?? ''}
          onChange={(event) => update({ defaultModel: event.target.value || null })}
        >
          <option value="">Auto (First ready provider)</option>
          {models.map((m) => (
            <option key={m.value} value={m.value}>
              {m.providerName} — {m.displayName}
            </option>
          ))}
        </select>
      </Row>
      <Row
        label="Planning & review model"
        hint="Optional stronger model automatically used for Plan mode, /plan, and /review."
      >
        <select
          className="select"
          aria-label="Planning and review model"
          value={settings.planModel ?? ''}
          onChange={(event) => update({ planModel: event.target.value || null })}
        >
          <option value="">Same as session model</option>
          {models.map((m) => (
            <option key={m.value} value={m.value}>
              {m.providerName} — {m.displayName}
            </option>
          ))}
        </select>
      </Row>
      <Row
        label="Fast model (compaction & voice)"
        hint="Optional faster model used for context summaries and Voice Mode turns."
      >
        <select
          className="select"
          aria-label="Fast model"
          value={settings.fastModel ?? ''}
          onChange={(event) => update({ fastModel: event.target.value || null })}
        >
          <option value="">Same as session model</option>
          {models.map((m) => (
            <option key={m.value} value={m.value}>
              {m.providerName} — {m.displayName}
            </option>
          ))}
        </select>
      </Row>
      <Row label="Default reasoning effort" hint="Reasoning budget applied when supported by the selected model.">
        <select
          className="select"
          aria-label="Default effort"
          value={settings.defaultEffort ?? ''}
          onChange={(event) => update({ defaultEffort: (event.target.value || null) as EffortLevel | null })}
        >
          <option value="">Model default</option>
          {(Object.keys(EFFORT_LABELS) as EffortLevel[]).map((level) => (
            <option key={level} value={level}>
              {EFFORT_LABELS[level]}
            </option>
          ))}
        </select>
      </Row>
      <Row
        label="Context window size"
        hint="Auto-detects loaded context length from LM Studio / Ollama, or lets you choose a fixed token ceiling."
      >
        <select
          className="select"
          aria-label="Context window size"
          value={settings.contextWindowOverride === null ? '' : String(settings.contextWindowOverride)}
          onChange={(event) =>
            update({ contextWindowOverride: event.target.value ? Number(event.target.value) : null })
          }
        >
          <option value="">Auto (Detected from provider)</option>
          <option value="8192">8K tokens (8,192)</option>
          <option value="16384">16K tokens (16,384)</option>
          <option value="32768">32K tokens (32,768)</option>
          <option value="65536">64K tokens (65,536)</option>
          <option value="131072">128K tokens (131,072)</option>
        </select>
      </Row>
      <Row label="Default approval mode" hint={options.find((option) => option.id === settings.defaultPermissionMode)?.hint}>
        <select
          className="select"
          aria-label="Default approval mode"
          value={settings.defaultPermissionMode}
          onChange={(event) => update({ defaultPermissionMode: event.target.value as PermissionMode })}
        >
          {options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
      </Row>
      <Row
        label="Realistic neural voice"
        hint="Studio-grade local Kokoro-82M neural TTS voice used when Voice Mode reads replies aloud."
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <select
            className="select"
            aria-label="Neural voice character"
            value={settings.voiceId}
            onChange={(event) => update({ voiceId: event.target.value as VoiceId })}
          >
            {VOICE_PRESETS.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label} — {v.hint}
              </option>
            ))}
          </select>
          <Button
            size="sm"
            onClick={() => {
              const chosen = VOICE_PRESETS.find((v) => v.id === settings.voiceId) ?? VOICE_PRESETS[0]
              stopSpeaking()
              useApp.getState().toast(`Synthesizing preview with ${chosen.label}…`)
              speakTextAloud(
                `Hello! I'm ${chosen.label}, your neural voice in D R E Code.`,
                {
                  onError: (msg) => useApp.getState().toast(`Voice preview failed: ${msg}`, 'error')
                },
                chosen.id
              )
            }}
          >
            Preview
          </Button>
        </div>
      </Row>
      <Row
        label="Workspace Repo Map"
        hint="Injects a compact, context-aware symbol map of your project so models locate files faster with fewer tokens."
      >
        <Switch
          label="Workspace Repo Map"
          checked={settings.repoMapEnabled}
          onChange={(repoMapEnabled) => update({ repoMapEnabled })}
        />
      </Row>
      <Row
        label="Auto-verify after edits"
        hint="Automatically run typecheck/tests after file edits and feed failures back to the agent to fix."
      >
        <Switch
          label="Auto-verify after edits"
          checked={settings.autoVerifyEnabled}
          onChange={(autoVerifyEnabled) => update({ autoVerifyEnabled })}
        />
      </Row>
      <Row
        label="Verify command"
        hint="Optional shell command to run after edits. Leave blank to auto-detect from .dre/verify.json or package.json."
        stacked
      >
        <TextSetting
          label="Verify command"
          mono
          placeholder="Auto-detect (or e.g. npm run typecheck)"
          value={settings.autoVerifyCommand}
          onCommit={(autoVerifyCommand) => update({ autoVerifyCommand: autoVerifyCommand.trim() })}
        />
      </Row>
      <Row
        label="Live web search & fetch"
        hint="Lets cloud and local models search the web and read public documentation URLs (built-in zero-key search works automatically)."
      >
        <Switch
          label="Live web search"
          checked={settings.webSearchEnabled}
          onChange={(webSearchEnabled) => update({ webSearchEnabled })}
        />
      </Row>
      {settings.webSearchEnabled ? (
        <Row
          label="SearXNG URL (optional)"
          hint="Optional self-hosted SearXNG JSON endpoint (e.g. http://127.0.0.1:8080). Leave blank to use built-in zero-key search, or set TAVILY_API_KEY / BRAVE_API_KEY in Environment."
          stacked
        >
          <TextSetting
            label="SearXNG URL"
            placeholder="http://127.0.0.1:8080 (optional)"
            value={settings.searxngUrl}
            onCommit={(searxngUrl) => update({ searxngUrl: searxngUrl.trim() })}
          />
        </Row>
      ) : null}
      <Row
        label="Load repository instructions (AGENTS.md)"
        hint="Automatically injects AGENTS.md and .dre/instructions.md from the project root."
      >
        <Switch
          label="Load repository instructions"
          checked={settings.loadProjectSettings}
          onChange={(loadProjectSettings) => update({ loadProjectSettings })}
        />
      </Row>
      {settings.loadProjectSettings ? (
        <Row
          label="Also read legacy instruction files"
          hint="Includes CLAUDE.md and .cursorrules when present in the project."
        >
          <Switch
            label="Also read legacy instruction files"
            checked={settings.loadLegacyProjectFiles}
            onChange={(loadLegacyProjectFiles) => update({ loadLegacyProjectFiles })}
          />
        </Row>
      ) : null}
      <Row
        label='Allow the "No approvals" mode'
        hint={
          <span className="set-warn">
            <TriangleExclamationPoint size={13} />
            With this mode the agent can run any command and change any file without asking. Use only inside an isolated sandbox.
          </span>
        }
      >
        <Switch
          label='Allow the "No approvals" mode'
          checked={settings.allowBypassMode}
          onChange={(allowBypassMode) => update({ allowBypassMode })}
        />
      </Row>
      <Row label="Saved permission rules" hint="Standing approvals created with Allow session or Always allow." stacked>
        {rules.length === 0 ? (
          <p className="muted" style={{ margin: 0, fontSize: 'var(--fs-sm)' }}>
            No standing permission rules saved.
          </p>
        ) : (
          <div className="rule-list">
            {rules.map((rule) => (
              <div key={rule.id} className="rule-row">
                <span className="badge">{rule.scope}</span>
                <span className="grow truncate" title={rule.target}>
                  {rule.label}
                </span>
                <IconButton label="Remove rule" size="sm" onClick={() => void removeRule(rule.id)}>
                  <Trash size={13} />
                </IconButton>
              </div>
            ))}
          </div>
        )}
      </Row>
      <Row label="Extra instructions" hint="Appended to the system prompt in every session." stacked>
        <TextSetting
          label="Extra instructions"
          multiline
          placeholder="For example: Prefer small, reviewable commits. Explain risky commands before running them."
          value={settings.appendSystemPrompt}
          onCommit={(appendSystemPrompt) => update({ appendSystemPrompt })}
        />
      </Row>
      <Row
        label="Extra environment variables"
        hint="Passed to shell tools and WebSearch (for example TAVILY_API_KEY or BRAVE_API_KEY)."
        stacked
      >
        <EnvEditor value={settings.extraEnv} onCommit={(extraEnv) => update({ extraEnv })} />
      </Row>
    </div>
  )
}

// ---------------------------------------------------------------- Providers Tab ('account')

const SOURCE_LABEL: Record<AuthSource, string> = {
  saved_key: 'API key saved in OS keystore',
  env_key: 'API key detected from environment',
  local_provider: 'Local model server active',
  none: 'No provider configured yet'
}

function ProviderCard({
  profile,
  canStore,
  onUpdateProfile,
  onRemoveProfile
}: {
  profile: ProviderProfile
  canStore: boolean
  onUpdateProfile: (next: ProviderProfile) => void
  onRemoveProfile?: () => void
}) {
  const auth = useApp((state) => state.auth)
  const toast = useApp((state) => state.toast)
  const status = auth?.providers.find((p) => p.providerId === profile.id)
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)

  const isLocal = profile.kind === 'ollama' || profile.kind === 'lmstudio'

  const saveKey = async (): Promise<void> => {
    if (!apiKey.trim() || busy) return
    setBusy(true)
    try {
      await invoke('auth.setApiKey', profile.id, apiKey.trim())
      setApiKey('')
      toast(`Saved API key for ${profile.name}.`)
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const clearKey = async (): Promise<void> => {
    setBusy(true)
    try {
      await invoke('auth.clearApiKey', profile.id)
      toast(`Removed saved key for ${profile.name}.`)
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="prov-card" data-testid={`provider-card-${profile.id}`}>
      <div className="prov-card__head">
        <span className="prov-card__title">{profile.name}</span>
        <span className={status?.ready ? 'badge badge--accent' : 'badge'}>
          {status?.ready ? 'Ready' : profile.enabled ? 'Needs setup' : 'Disabled'}
        </span>
        <span className="grow" />
        <Switch
          label={`Enable ${profile.name}`}
          checked={profile.enabled}
          onChange={(enabled) => onUpdateProfile({ ...profile, enabled })}
        />
        {!profile.builtIn && onRemoveProfile ? (
          <IconButton label={`Remove ${profile.name}`} size="sm" onClick={onRemoveProfile}>
            <Trash size={13} />
          </IconButton>
        ) : null}
      </div>
      <div className="prov-card__detail">{status?.detail}</div>

      {profile.enabled ? (
        <>
          {!isLocal && canStore ? (
            <div className="key-row">
              <input
                className="input mono"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder={status?.source === 'saved_key' ? 'Replace saved API key…' : 'Paste API key…'}
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void saveKey()
                }}
              />
              <Button variant="primary" size="sm" disabled={!apiKey.trim() || busy} onClick={() => void saveKey()}>
                Save key
              </Button>
              {status?.source === 'saved_key' ? (
                <Button variant="danger" size="sm" disabled={busy} onClick={() => void clearKey()}>
                  Clear
                </Button>
              ) : null}
            </div>
          ) : null}

          <div className="prov-card__grid">
            <TextSetting
              label={`${profile.name} base URL`}
              mono
              placeholder="Default endpoint URL"
              value={profile.baseUrl ?? ''}
              onCommit={(val) => onUpdateProfile({ ...profile, baseUrl: val.trim() || null })}
            />
            <TextSetting
              label={`${profile.name} custom models`}
              mono
              placeholder="Extra model IDs (comma-separated)"
              value={profile.customModels.join(', ')}
              onCommit={(val) =>
                onUpdateProfile({
                  ...profile,
                  customModels: val
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean)
                })
              }
            />
          </div>
        </>
      ) : null}
    </div>
  )
}

function ProvidersTab({ settings, update }: { settings: Settings; update: (patch: Partial<Settings>) => void }) {
  const auth = useApp((state) => state.auth)
  const mockEngine = useApp((state) => state.info?.mockEngine ?? false)
  const refreshModels = useApp((state) => state.refreshModels)
  const toast = useApp((state) => state.toast)
  const [customName, setCustomName] = useState('')
  const [customUrl, setCustomUrl] = useState('')
  const canStore = auth?.encryptionAvailable ?? false

  const updateProfile = (next: ProviderProfile): void => {
    update({
      providers: settings.providers.map((p) => (p.id === next.id ? next : p))
    })
  }

  const removeProfile = (id: string): void => {
    update({
      providers: settings.providers.filter((p) => p.id !== id)
    })
  }

  const addCustomProvider = (): void => {
    const name = customName.trim()
    const baseUrl = customUrl.trim()
    if (!name || !/^https?:\/\//i.test(baseUrl)) {
      toast('Enter a name and a valid http:// or https:// base URL.', 'error')
      return
    }
    const slug = `custom-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24)}-${Date.now().toString(36).slice(-4)}`
    update({
      providers: [
        ...settings.providers,
        {
          id: slug,
          name,
          kind: 'openai-compatible',
          enabled: true,
          baseUrl,
          builtIn: false,
          customModels: []
        }
      ]
    })
    setCustomName('')
    setCustomUrl('')
    toast(`Added ${name}.`)
  }

  return (
    <div className="set-section">
      <div className={auth?.source === 'none' ? 'cred cred--none' : 'cred'}>
        <KeyRound size={16} />
        <div className="grow">
          <strong>{SOURCE_LABEL[auth?.source ?? 'none']}</strong>
          <p>{auth?.detail}</p>
          {mockEngine ? <p>Demo engine mode is active (`DRE_CODE_MOCK=1`).</p> : null}
        </div>
        <Button
          size="sm"
          onClick={() => {
            void refreshModels(true).then(() => toast('Refreshed model list and probed local servers.'))
          }}
        >
          <RefreshCw size={13} />
          Refresh models
        </Button>
      </div>

      {!canStore ? (
        <p className="set-warn" style={{ marginTop: 10 }}>
          <TriangleExclamationPoint size={13} />
          OS keystore encryption is unavailable on this machine; configure `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, or
          `OPENROUTER_API_KEY` via environment variables, or use local Ollama / LM Studio.
        </p>
      ) : null}

      <div className="prov-list">
        {settings.providers.map((profile) => (
          <ProviderCard
            key={profile.id}
            profile={profile}
            canStore={canStore}
            onUpdateProfile={updateProfile}
            onRemoveProfile={profile.builtIn ? undefined : () => removeProfile(profile.id)}
          />
        ))}
      </div>

      <Row label="Add custom OpenAI-compatible endpoint" hint="Connect vLLM, Groq, DeepSeek, Together, or self-hosted gateways." stacked>
        <div className="key-row">
          <input
            className="input"
            placeholder="Provider name (e.g. vLLM Local)"
            value={customName}
            onChange={(e) => setCustomName(e.target.value)}
          />
          <input
            className="input mono"
            placeholder="https://api.example.com/v1"
            value={customUrl}
            onChange={(e) => setCustomUrl(e.target.value)}
          />
          <Button size="sm" onClick={addCustomProvider}>
            <Plus size={13} />
            Add
          </Button>
        </div>
      </Row>
    </div>
  )
}

// ---------------------------------------------------------------- MCP Hub Tab

function McpTab({ settings, update }: { settings: Settings; update: (patch: Partial<Settings>) => void }) {
  const mcp = useApp((state) => state.mcp)
  const sessions = useApp((state) => state.sessions)
  const activeId = useApp((state) => state.activeId)
  const toast = useApp((state) => state.toast)
  const [targetSession, setTargetSession] = useState<string>(activeId ?? '')
  const [snippet, setSnippet] = useState<McpConfigSnippet | null>(null)
  const [configKind, setConfigKind] = useState<'stdio' | 'http'>('stdio')

  // New outgoing MCP server form
  const [srvName, setSrvName] = useState('')
  const [srvTransport, setSrvTransport] = useState<'stdio' | 'http'>('stdio')
  const [srvTarget, setSrvTarget] = useState('')

  useEffect(() => {
    invoke('mcp.snippet', targetSession || null)
      .then(setSnippet)
      .catch(() => {})
  }, [targetSession, mcp?.workspaceServer.port, mcp?.workspaceServer.running])

  const copyConfig = async (text: string, label: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      toast(`Copied ${label} to clipboard.`)
    } catch {
      toast('Could not copy to clipboard.', 'error')
    }
  }

  const addClientServer = (): void => {
    const name = srvName.trim()
    const target = srvTarget.trim()
    if (!name || !target) return
    const id = `mcp-${Date.now().toString(36)}`
    let nextEntry: McpClientServerConfig
    if (srvTransport === 'stdio') {
      const parts = target.split(/\s+/).filter(Boolean)
      nextEntry = { id, name, enabled: true, transport: 'stdio', command: parts[0], args: parts.slice(1) }
    } else {
      if (!/^https?:\/\//i.test(target)) {
        toast('HTTP MCP server requires an http:// or https:// URL.', 'error')
        return
      }
      nextEntry = { id, name, enabled: true, transport: 'http', url: target }
    }
    update({ mcpServers: [...settings.mcpServers, nextEntry] })
    setSrvName('')
    setSrvTarget('')
  }

  const removeClientServer = (id: string): void => {
    update({ mcpServers: settings.mcpServers.filter((s) => s.id !== id) })
  }

  const ws = mcp?.workspaceServer
  const sessionList = Object.values(sessions).filter((s) => !s.archived)
  const shownSnippet = configKind === 'stdio' ? (snippet?.stdioConfigJson ?? '') : (snippet?.httpConfigJson ?? '')

  return (
    <div className="set-section">
      <Row
        label="Incoming MCP Workspace Server"
        hint={
          ws?.running
            ? `Listening on ${ws.url} (${ws.activeConnections} active connection${ws.activeConnections === 1 ? '' : 's'}). External AIs can use DRE Code's tools & approval dock.`
            : (ws?.error ?? 'Disabled. Turn on to let external AI apps (Claude Desktop, Cursor, ChatGPT, Windsurf) connect.')
        }
      >
        <Switch
          label="Enable MCP Workspace Server"
          checked={settings.mcpWorkspaceServerEnabled}
          onChange={(mcpWorkspaceServerEnabled) => update({ mcpWorkspaceServerEnabled })}
        />
      </Row>

      {settings.mcpWorkspaceServerEnabled ? (
        <Row
          label="Connect an external AI to DRE Code"
          hint="Paste this MCP config into Claude Desktop, Cursor, Windsurf, or any MCP client."
          stacked
        >
          <div className="key-row">
            <select
              className="select"
              aria-label="Target DRE Code session"
              value={targetSession}
              onChange={(e) => setTargetSession(e.target.value)}
            >
              <option value="">Follow currently active session</option>
              {sessionList.map((s) => (
                <option key={s.id} value={s.id}>
                  Pin to: {s.title}
                </option>
              ))}
            </select>
            <Segmented<'stdio' | 'http'>
              label="MCP config transport"
              value={configKind}
              onChange={setConfigKind}
              options={[
                { id: 'stdio', label: 'Stdio Bridge' },
                { id: 'http', label: 'Streamable HTTP' }
              ]}
            />
            <Button
              size="sm"
              variant="primary"
              data-testid="mcp-copy-config"
              disabled={!shownSnippet}
              onClick={() => void copyConfig(shownSnippet, `${configKind.toUpperCase()} MCP config`)}
            >
              <Copy size={13} />
              Copy JSON
            </Button>
          </div>
          {shownSnippet ? <pre className="mcp-code">{shownSnippet}</pre> : null}
        </Row>
      ) : null}

      <Row
        label="Outgoing MCP Tool Servers"
        hint="External MCP servers whose tools DRE Code's built-in AI models can discover and call."
        stacked
      >
        {settings.mcpServers.length > 0 ? (
          <div className="rule-list" style={{ marginBottom: 8 }}>
            {settings.mcpServers.map((srv) => {
              const live = mcp?.clientServers.find((c) => c.id === srv.id)
              return (
                <div key={srv.id} className="rule-row">
                  <span className={live?.status === 'connected' ? 'badge badge--accent' : 'badge'}>
                    {live?.status ?? (srv.enabled ? 'idle' : 'off')}
                  </span>
                  <strong className="truncate">{srv.name}</strong>
                  <span className="muted truncate grow">
                    {srv.transport === 'stdio' ? `${srv.command} ${(srv.args ?? []).join(' ')}` : srv.url}
                    {live?.status === 'connected' ? ` (${live.toolCount} tools)` : live?.error ? ` — ${live.error}` : ''}
                  </span>
                  <Switch
                    label={`Enable ${srv.name}`}
                    checked={srv.enabled}
                    onChange={(enabled) =>
                      update({ mcpServers: settings.mcpServers.map((s) => (s.id === srv.id ? { ...s, enabled } : s)) })
                    }
                  />
                  <IconButton label={`Remove ${srv.name}`} size="sm" onClick={() => removeClientServer(srv.id)}>
                    <Trash size={13} />
                  </IconButton>
                </div>
              )
            })}
          </div>
        ) : null}

        <div className="key-row">
          <input
            className="input"
            style={{ maxWidth: 150 }}
            placeholder="Server name"
            value={srvName}
            onChange={(e) => setSrvName(e.target.value)}
          />
          <select
            className="select"
            style={{ maxWidth: 110 }}
            value={srvTransport}
            onChange={(e) => setSrvTransport(e.target.value as 'stdio' | 'http')}
          >
            <option value="stdio">Stdio</option>
            <option value="http">HTTP</option>
          </select>
          <input
            className="input mono"
            placeholder={srvTransport === 'stdio' ? 'npx -y @modelcontextprotocol/server-memory' : 'http://127.0.0.1:8080/mcp'}
            value={srvTarget}
            onChange={(e) => setSrvTarget(e.target.value)}
          />
          <Button size="sm" onClick={addClientServer}>
            <Plus size={13} />
            Add
          </Button>
          {settings.mcpServers.length > 0 ? (
            <Button
              size="sm"
              onClick={() => {
                void invoke('mcp.reconnectClients').then((next) => {
                  useApp.setState({ mcp: next })
                  toast('Reconnected MCP servers.')
                })
              }}
            >
              <RefreshCw size={13} />
            </Button>
          ) : null}
        </div>
      </Row>
    </div>
  )
}

// ---------------------------------------------------------------- Browser Tab

function BrowserTab({ settings, update }: { settings: Settings; update: (patch: Partial<Settings>) => void }) {
  const browser = useApp((state) => state.browser)
  const toast = useApp((state) => state.toast)
  const [pairing, setPairing] = useState<BrowserPairingInfo | null>(null)
  const [revealCode, setRevealCode] = useState(false)
  const [rotating, setRotating] = useState(false)

  useEffect(() => {
    invoke('browser.pairing')
      .then(setPairing)
      .catch(() => {})
  }, [browser?.port, settings.browserBridgeEnabled, settings.browserBridgePort])

  const copyPairing = async (): Promise<void> => {
    if (!pairing?.pairingCode) return
    try {
      await navigator.clipboard.writeText(pairing.pairingCode)
      toast('Copied Chrome extension pairing code.')
    } catch {
      toast('Could not copy pairing code.', 'error')
    }
  }

  const rotateToken = async (): Promise<void> => {
    if (rotating) return
    setRotating(true)
    try {
      const next = await invoke('browser.rotateToken')
      setPairing(next)
      toast('Rotated browser pairing token. Reconnect the Chrome extension with the new pairing code.')
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setRotating(false)
    }
  }

  const statusText = !settings.browserBridgeEnabled
    ? 'Disabled. Turn on to let the DRE Code Chrome extension connect.'
    : browser?.connected
      ? `Connected to ${browser.browserName ?? 'Chrome'}${browser.extensionVersion ? ` v${browser.extensionVersion}` : ''}${browser.paused ? ' (Paused)' : ''} · ${browser.tabCount} tab${browser.tabCount === 1 ? '' : 's'}${browser.activeTab?.title ? ` · Active: ${browser.activeTab.title}` : ''}`
      : browser?.running
        ? `Listening on ws://127.0.0.1:${browser.port}/ws — waiting for the Chrome extension to connect.`
        : (browser?.error ?? 'Starting localhost WebSocket bridge…')

  return (
    <div className="set-section">
      <div className={browser?.connected ? 'cred' : 'cred cred--none'}>
        <Globe size={16} />
        <div className="grow">
          <strong>
            {browser?.connected
              ? browser.paused
                ? 'Chrome Connected (Control Paused)'
                : 'Chrome Connected & Ready'
              : settings.browserBridgeEnabled
                ? 'Waiting for Chrome Extension'
                : 'Browser Bridge Disabled'}
          </strong>
          <p>{statusText}</p>
        </div>
        {browser?.connected ? (
          <span className={browser.paused ? 'badge badge--warn' : 'badge badge--accent'}>
            {browser.paused ? 'Paused' : 'Live'}
          </span>
        ) : null}
      </div>

      <Row
        label="Enable Chrome Browser Bridge"
        hint="Runs a token-authenticated localhost WebSocket server so DRE Code agents can inspect and control Chrome."
      >
        <Switch
          label="Enable Chrome Browser Bridge"
          checked={settings.browserBridgeEnabled}
          onChange={(browserBridgeEnabled) => update({ browserBridgeEnabled })}
        />
      </Row>

      <Row
        label="Bridge port"
        hint="Localhost TCP port (default 47821). Restart or reconnect Chrome if you change this."
      >
        <TextSetting
          label="Browser bridge port"
          mono
          value={String(settings.browserBridgePort)}
          placeholder="47821"
          validate={(val) => {
            const n = Number(val.trim())
            if (!Number.isInteger(n) || (n !== 0 && (n < 1024 || n > 65535))) {
              return 'Enter 0 or a port between 1024 and 65535.'
            }
            return null
          }}
          onCommit={(val) => update({ browserBridgePort: Number(val.trim()) })}
        />
      </Row>

      {settings.browserBridgeEnabled ? (
        <>
          <Row
            label="Extension Pairing Code"
            hint="Paste this into the DRE Code Browser Bridge side panel in Chrome. Keep it private."
            stacked
          >
            <div className="key-row">
              <input
                className="input mono grow"
                readOnly
                aria-label="Chrome extension pairing code"
                type={revealCode ? 'text' : 'password'}
                value={pairing?.pairingCode ?? ''}
              />
              <Button size="sm" onClick={() => setRevealCode((v) => !v)}>
                {revealCode ? 'Hide' : 'Reveal'}
              </Button>
              <Button
                size="sm"
                variant="primary"
                data-testid="browser-copy-pairing"
                disabled={!pairing?.pairingCode}
                onClick={() => void copyPairing()}
              >
                <Copy size={13} />
                Copy Code
              </Button>
              <Button size="sm" disabled={rotating} onClick={() => void rotateToken()}>
                <RefreshCw size={13} />
                Rotate
              </Button>
            </div>
          </Row>

          <Row
            label="Pause blocks reads & screenshots"
            hint="When browser control is paused in Chrome, also block read-only page inspection and screenshots."
          >
            <Switch
              label="Pause blocks reads and screenshots"
              checked={settings.browserPolicy.pauseBlocksReads}
              onChange={(pauseBlocksReads) =>
                update({ browserPolicy: { ...settings.browserPolicy, pauseBlocksReads } })
              }
            />
          </Row>

          <Row
            label="Read pages, tabs & console logs"
            hint="Allow BrowserListTabs, BrowserReadPage, BrowserConsoleLogs, and BrowserWait."
          >
            <Switch
              label="Allow reading Chrome pages and logs"
              checked={settings.browserPolicy.allowRead}
              onChange={(allowRead) => update({ browserPolicy: { ...settings.browserPolicy, allowRead } })}
            />
          </Row>

          <Row
            label="Capture screenshots"
            hint="Allow BrowserScreenshot so vision-capable models can see the active Chrome tab."
          >
            <Switch
              label="Allow capturing Chrome screenshots"
              checked={settings.browserPolicy.allowScreenshots}
              onChange={(allowScreenshots) =>
                update({ browserPolicy: { ...settings.browserPolicy, allowScreenshots } })
              }
            />
          </Row>

          <Row
            label="Click, type & navigate"
            hint="Allow BrowserClick, BrowserType, BrowserPressKey, BrowserScroll, BrowserNavigate, and tab management (still gated by PermissionDock)."
          >
            <Switch
              label="Allow interactive Chrome control"
              checked={settings.browserPolicy.allowInteract}
              onChange={(allowInteract) =>
                update({ browserPolicy: { ...settings.browserPolicy, allowInteract } })
              }
            />
          </Row>

          <Row
            label="Allow JavaScript evaluation (BrowserEvaluate)"
            hint="Uses Chrome Debugger Runtime.evaluate inside tabs. Off by default; always prompts in PermissionDock."
          >
            <Switch
              label="Allow JavaScript evaluation"
              checked={settings.browserPolicy.allowEvaluate}
              onChange={(allowEvaluate) =>
                update({ browserPolicy: { ...settings.browserPolicy, allowEvaluate } })
              }
            />
          </Row>

          <Row
            label="Localhost-only mode"
            hint="Restrict agent access to localhost / 127.0.0.1 (plus any Allowed domains below)."
          >
            <Switch
              label="Localhost-only browser mode"
              checked={settings.browserPolicy.localhostOnly}
              onChange={(localhostOnly) =>
                update({ browserPolicy: { ...settings.browserPolicy, localhostOnly } })
              }
            />
          </Row>

          <Row
            label="Allowed domains (optional)"
            hint="Comma-separated hostnames or *.domain patterns (e.g. localhost, *.myapp.test). Leave blank to allow all non-blocked sites."
            stacked
          >
            <TextSetting
              label="Allowed browser domains"
              mono
              value={settings.browserPolicy.allowedDomains.join(', ')}
              placeholder="localhost, 127.0.0.1, *.example.com"
              onCommit={(val) => {
                const allowedDomains = val
                  .split(/[,\n]+/)
                  .map((s) => s.trim())
                  .filter(Boolean)
                update({ browserPolicy: { ...settings.browserPolicy, allowedDomains } as BrowserControlPolicy })
              }}
            />
          </Row>

          <Row
            label="Blocked domains (always private)"
            hint="Comma-separated domains hidden from BrowserListTabs and blocked from all reads, screenshots, and actions."
            stacked
          >
            <TextSetting
              label="Blocked browser domains"
              mono
              value={settings.browserPolicy.blockedDomains.join(', ')}
              placeholder="mail.google.com, *.chase.com, 1password.com"
              onCommit={(val) => {
                const blockedDomains = val
                  .split(/[,\n]+/)
                  .map((s) => s.trim())
                  .filter(Boolean)
                update({ browserPolicy: { ...settings.browserPolicy, blockedDomains } as BrowserControlPolicy })
              }}
            />
          </Row>
        </>
      ) : null}

      <Row
        label="Install Chrome Extension (Unpacked)"
        hint="Load the bundled Manifest V3 extension directly in Chrome, Edge, Brave, or Arc."
        stacked
      >
        <div className="key-row" style={{ marginBottom: 8 }}>
          <input
            className="input mono grow"
            readOnly
            aria-label="Chrome extension folder path"
            value={pairing?.extensionDir ?? ''}
          />
          <Button
            size="sm"
            data-testid="browser-open-ext-folder"
            onClick={() => void invoke('browser.openExtensionFolder').catch(() => {})}
          >
            <FolderOpen size={13} />
            Open Extension Folder
          </Button>
        </div>
        <ol className="set-copy muted" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.55 }}>
          <li>
            Open <code>chrome://extensions</code> in Chrome and enable <strong>Developer mode</strong>.
          </li>
          <li>
            Click <strong>Load unpacked</strong> and select the <code>chrome-extension</code> folder opened above.
          </li>
          <li>
            Click the <strong>DRE Code</strong> toolbar icon in Chrome, paste your Pairing Code, and click <strong>Connect</strong>.
          </li>
        </ol>
      </Row>
    </div>
  )
}

// ---------------------------------------------------------------- Mobile Tab

function MobileTab({ settings, update }: { settings: Settings; update: (patch: Partial<Settings>) => void }) {
  const mobile = useApp((state) => state.mobile)
  const toast = useApp((state) => state.toast)
  const [pairing, setPairing] = useState<MobilePairingInfo | null>(null)
  const [selectedHost, setSelectedHost] = useState<string>('')
  const [rotating, setRotating] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  const refreshPairing = useCallback(async (host?: string) => {
    try {
      const info = await invoke('mobile.pairing', host || undefined)
      setPairing(info)
      setSelectedHost(info.primaryHost)
    } catch (err) {
      toast(errorText(err), 'error')
    }
  }, [toast])

  useEffect(() => {
    if (settings.mobileBridgeEnabled) {
      void refreshPairing(selectedHost)
    }
  }, [settings.mobileBridgeEnabled, mobile?.running, mobile?.port, refreshPairing, selectedHost])

  const copyPayload = async (): Promise<void> => {
    if (!pairing) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(pairing.payload, null, 2))
      toast('Copied mobile pairing payload to clipboard.')
    } catch (err) {
      toast(errorText(err), 'error')
    }
  }

  const rotateToken = async (): Promise<void> => {
    if (rotating) return
    setRotating(true)
    try {
      const next = await invoke('mobile.rotateToken')
      setPairing(next)
      setSelectedHost(next.primaryHost)
      toast('Rotated mobile pairing code.')
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setRotating(false)
    }
  }

  const revokeDevice = async (deviceId: string): Promise<void> => {
    setRevokingId(deviceId)
    try {
      await invoke('mobile.revokeDevice', deviceId)
      toast('Revoked mobile device.')
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setRevokingId(null)
    }
  }

  const qrDataUrl = pairing?.qrSvg
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(pairing.qrSvg)}`
    : ''

  return (
    <div className="set-section">
      <div className="set-heading">Mobile Companion Bridge (Android &amp; iOS)</div>
      <p className="set-copy">
        Opt-in peer-to-peer ECDSA P-256 TLS + WebSocket bridge for DRE Mobile over LAN, Tailscale, or VPN. Zero cloud relay; devices verify this machine&apos;s SHA-256 certificate fingerprint on every connection.
      </p>

      <Row
        label="Bridge status"
        hint={
          mobile?.error
            ? mobile.error
            : mobile?.running
              ? `Listening on port ${mobile.port} · TLS ${mobile.shortFingerprint ?? '—'} · ${mobile.connectedCount} connected`
              : 'Disabled (enable below to pair Android or iOS devices).'
        }
      >
        <span className={mobile?.running ? (mobile.connectedCount > 0 ? 'badge badge--accent' : 'badge') : 'badge'}>
          {mobile?.running ? (mobile.connectedCount > 0 ? `${mobile.connectedCount} Connected` : 'Listening') : 'Off'}
        </span>
      </Row>

      <Row
        label="Enable Mobile Companion Bridge"
        hint="Listens on LAN / Tailscale interfaces over HTTPS/WSS with pinned self-signed TLS and first-message authentication."
      >
        <Switch
          label="Enable Mobile Companion Bridge"
          checked={settings.mobileBridgeEnabled}
          onChange={(mobileBridgeEnabled) => update({ mobileBridgeEnabled })}
        />
      </Row>

      <Row
        label="Bridge port"
        hint="TCP port for HTTPS/WSS mobile connections (default 47822)."
      >
        <TextSetting
          label="Mobile bridge port"
          mono
          value={String(settings.mobileBridgePort)}
          placeholder="47822"
          validate={(val) => {
            const n = Number(val.trim())
            if (!Number.isInteger(n) || (n !== 0 && (n < 1024 || n > 65535))) {
              return 'Enter 0 or a port between 1024 and 65535.'
            }
            return null
          }}
          onCommit={(val) => update({ mobileBridgePort: Number(val.trim()) })}
        />
      </Row>

      {settings.mobileBridgeEnabled ? (
        <>
          {pairing && pairing.endpoints.length > 0 ? (
            <Row
              label="Preferred pairing interface"
              hint="Alternate LAN / Tailscale addresses are embedded in the QR payload and certificate SAN for automatic failover."
            >
              <select
                className="select"
                aria-label="Preferred pairing interface"
                value={selectedHost}
                onChange={(e) => {
                  setSelectedHost(e.target.value)
                  void refreshPairing(e.target.value)
                }}
              >
                {pairing.endpoints.map((ep) => (
                  <option key={ep.host} value={ep.host}>
                    {ep.label}
                  </option>
                ))}
              </select>
            </Row>
          ) : null}

          <Row
            label="Scan QR Code in DRE Mobile"
            hint="Open DRE Mobile → Hub → Pair Device and scan this code. Keep pairing payloads private."
            stacked
          >
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' }}>
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt="DRE Code mobile pairing QR code"
                  width={180}
                  height={180}
                  style={{ borderRadius: 10, background: '#fff', padding: 6 }}
                />
              ) : null}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 200 }}>
                <div className="mono" style={{ fontSize: 13 }}>
                  Pair code: <strong>{pairing?.pairCode ?? '------'}</strong>
                </div>
                <div className="mono muted" style={{ fontSize: 12 }}>
                  TLS pin: {pairing?.shortFingerprint ?? '--------'}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  <Button size="sm" variant="primary" disabled={!pairing} onClick={() => void copyPayload()}>
                    <Copy size={13} />
                    Copy Payload
                  </Button>
                  <Button size="sm" disabled={rotating} onClick={() => void rotateToken()}>
                    <RefreshCw size={13} />
                    Rotate Code
                  </Button>
                </div>
              </div>
            </div>
          </Row>

          <Row
            label="Paired mobile devices"
            hint="Revoking a device immediately disconnects it and invalidates its session token hash."
            stacked
          >
            {mobile && mobile.devices.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }}>
                {mobile.devices.map((dev) => (
                  <div
                    key={dev.id}
                    className="key-row"
                    style={{ justifyContent: 'space-between', alignItems: 'center', padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border-subtle)' }}
                  >
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 500 }}>
                        {dev.name}{' '}
                        <span className={dev.connected ? 'badge badge--accent' : 'badge'} style={{ marginLeft: 6 }}>
                          {dev.connected ? 'Connected' : dev.platform}
                        </span>
                      </div>
                      <div className="muted" style={{ fontSize: 11 }}>
                        Paired {new Date(dev.pairedAt).toLocaleString()}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      disabled={revokingId === dev.id}
                      onClick={() => void revokeDevice(dev.id)}
                    >
                      <Trash size={12} />
                      Revoke
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="muted" style={{ fontSize: 12 }}>No mobile devices paired yet.</div>
            )}
          </Row>
        </>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------- About Tab

function AboutTab() {
  const info = useApp((state) => state.info)
  const toast = useApp((state) => state.toast)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null)
  const [syncBusy, setSyncBusy] = useState(false)
  const [diagBusy, setDiagBusy] = useState(false)

  const openLogsFolder = (): void => {
    void invoke('diagnostics.openLogsFolder').catch((err) => toast(errorText(err), 'error'))
  }

  const exportDiagnostics = async (): Promise<void> => {
    if (diagBusy) return
    setDiagBusy(true)
    try {
      const res = await invoke('diagnostics.exportReport')
      if (!res.canceled) {
        toast(`Saved diagnostic report (${res.lineCount ?? 0} lines).`)
      }
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setDiagBusy(false)
    }
  }

  const copyDiagnostics = async (): Promise<void> => {
    if (diagBusy) return
    setDiagBusy(true)
    try {
      const summary = await invoke('diagnostics.summary')
      await navigator.clipboard.writeText(summary.reportText)
      toast('Copied redacted diagnostics to clipboard.')
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setDiagBusy(false)
    }
  }

  const reportBugOnGithub = async (): Promise<void> => {
    if (diagBusy) return
    setDiagBusy(true)
    try {
      const summary = await invoke('diagnostics.summary')
      await invoke('app.openExternal', summary.githubIssueUrl)
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setDiagBusy(false)
    }
  }

  const checkUpdates = async (): Promise<void> => {
    if (checkingUpdate) return
    setCheckingUpdate(true)
    try {
      const res = await invoke('app.checkForUpdates')
      setUpdateResult(res)
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setCheckingUpdate(false)
    }
  }

  const exportProfile = async (): Promise<void> => {
    if (syncBusy) return
    setSyncBusy(true)
    try {
      const res = await invoke('sync.exportProfile')
      if (!res.canceled) {
        toast(`Exported profile (${res.templatesCount} templates, ${res.skillsCount} global skills).`)
      }
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setSyncBusy(false)
    }
  }

  const importProfile = async (): Promise<void> => {
    if (syncBusy) return
    setSyncBusy(true)
    try {
      const res = await invoke('sync.importProfile')
      if (!res.canceled) {
        toast(`Imported ${res.templatesImported} templates and ${res.skillsImported} global skills.`)
      }
    } catch (err) {
      toast(errorText(err), 'error')
    } finally {
      setSyncBusy(false)
    }
  }

  return (
    <div className="set-section about">
      <div className="about__head">
        <BrandMark size={44} />
        <div>
          <div className="about__name">DRE Code</div>
          <div className="muted">
            Version {info?.version ?? ''} &middot; {info?.license ?? 'MIT'} License
          </div>
        </div>
      </div>
      <p className="set-copy">
        Open-source, provider-agnostic desktop workspace and bidirectional MCP hub for AI coding agents.
      </p>

      <Row
        label="In-app update check"
        hint={
          updateResult
            ? updateResult.detail
            : 'Checks GitHub Releases for newer builds.'
        }
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Button
            size="sm"
            data-testid="check-updates-btn"
            disabled={checkingUpdate}
            onClick={() => void checkUpdates()}
          >
            <RefreshCw size={13} />
            {checkingUpdate ? 'Checking…' : 'Check for updates'}
          </Button>
          {updateResult?.status === 'update_available' && updateResult.downloadUrl ? (
            <Button
              size="sm"
              variant="primary"
              onClick={() => void invoke('app.openExternal', updateResult.downloadUrl!).catch(() => {})}
            >
              Download v{updateResult.latestVersion}
            </Button>
          ) : null}
        </div>
      </Row>

      <Row
        label="Cross-machine profile sync"
        hint="Export or import settings, providers, MCP configs, Prompt Library templates & global skills. API keys and tokens are never exported."
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Button size="sm" data-testid="sync-export-btn" disabled={syncBusy} onClick={() => void exportProfile()}>
            Export Profile…
          </Button>
          <Button size="sm" data-testid="sync-import-btn" disabled={syncBusy} onClick={() => void importProfile()}>
            Import Profile…
          </Button>
        </div>
      </Row>

      <Row
        label="Diagnostics & bug reporting"
        hint="Local redacted logs only (zero telemetry; API keys and home paths are stripped automatically)."
        stacked
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
          <Button size="sm" data-testid="diag-open-logs-btn" onClick={openLogsFolder}>
            <FolderOpen size={13} />
            Open Logs
          </Button>
          <Button size="sm" data-testid="diag-export-btn" disabled={diagBusy} onClick={() => void exportDiagnostics()}>
            <FileText size={13} />
            Export Report…
          </Button>
          <Button size="sm" data-testid="diag-copy-btn" disabled={diagBusy} onClick={() => void copyDiagnostics()}>
            <Copy size={13} />
            Copy Diagnostics
          </Button>
          <Button size="sm" data-testid="diag-report-bug-btn" disabled={diagBusy} onClick={() => void reportBugOnGithub()}>
            <Bug size={13} />
            Report Bug
          </Button>
        </div>
      </Row>

      <dl className="about__facts">
        <dt>Agent Engine</dt>
        <dd>{info?.engineVersion}</dd>
        <dt>License</dt>
        <dd>{info?.license ?? 'MIT'}</dd>
        <dt>Electron</dt>
        <dd>{info?.electron}</dd>
        <dt>Chromium</dt>
        <dd>{info?.chrome}</dd>
        <dt>Node</dt>
        <dd>{info?.node}</dd>
        <dt>Platform</dt>
        <dd>{info?.platform}</dd>
      </dl>
      <p className="set-copy muted">
        Conversations, settings and encrypted API keys stay locally on your computer inside DRE Code's user data folder.
      </p>
    </div>
  )
}

// ---------------------------------------------------------------- Dialog

export function SettingsDialog() {
  const open = useApp((state) => state.ui.settingsOpen)
  const tab = useApp((state) => state.ui.settingsTab)
  const settings = useApp((state) => state.settings)
  const setUi = useApp((state) => state.setUi)
  const updateSettings = useApp((state) => state.updateSettings)
  const close = useCallback(() => setUi({ settingsOpen: false }), [setUi])
  const update = useCallback((patch: Partial<Settings>) => void updateSettings(patch), [updateSettings])

  return (
    <Dialog open={open} onClose={close} title="Settings" width={820}>
      <div className="settings">
        <div className="settings__nav" role="tablist" aria-orientation="vertical" aria-label="Settings sections">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={tab === entry.id}
              className={tab === entry.id ? 'settings__tab is-active' : 'settings__tab'}
              data-testid={`settings-tab-${entry.id}`}
              data-autofocus={tab === entry.id ? '' : undefined}
              onClick={() => setUi({ settingsTab: entry.id })}
            >
              {entry.icon}
              {entry.label}
            </button>
          ))}
        </div>
        <div className="settings__body" role="tabpanel">
          {tab === 'general' ? <GeneralTab settings={settings} update={update} /> : null}
          {tab === 'agent' ? <AgentTab settings={settings} update={update} /> : null}
          {tab === 'account' ? <ProvidersTab settings={settings} update={update} /> : null}
          {tab === 'mcp' ? <McpTab settings={settings} update={update} /> : null}
          {tab === 'browser' ? <BrowserTab settings={settings} update={update} /> : null}
          {tab === 'mobile' ? <MobileTab settings={settings} update={update} /> : null}
          {tab === 'about' ? <AboutTab /> : null}
        </div>
      </div>
    </Dialog>
  )
}
