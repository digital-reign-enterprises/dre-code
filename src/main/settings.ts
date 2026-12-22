// Settings, provider profiles, MCP configs, and the OS-encrypted keyring.
// Settings are plain JSON. API keys are encrypted with the OS keystore
// (Electron safeStorage) and never written or sent anywhere in the clear.

import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { safeStorage } from 'electron'
import {
  DEFAULT_BROWSER_POLICY,
  DEFAULT_PROVIDERS,
  DEFAULT_SETTINGS,
  VOICE_PRESETS,
  type AuthState,
  type BrowserControlPolicy,
  type McpClientServerConfig,
  type PermissionRule,
  type PromptTemplate,
  type ProviderAuthStatus,
  type ProviderKind,
  type ProviderProfile,
  type Settings
} from '@shared/types'
import { paths } from './paths'
import { readJson, writeJsonAtomic } from './util/json-file'

const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto']
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const PROVIDER_KINDS: readonly ProviderKind[] = [
  'anthropic',
  'openai',
  'google',
  'openrouter',
  'ollama',
  'lmstudio',
  'openai-compatible'
]

export const PROVIDER_ENV_KEYS: Record<ProviderKind, readonly string[]> = {
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
  openai: ['OPENAI_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  ollama: ['OLLAMA_API_KEY'],
  lmstudio: ['LMSTUDIO_API_KEY'],
  'openai-compatible': ['OPENAI_COMPATIBLE_API_KEY']
}

interface SecretVault {
  version: 2
  apiKeys: Record<string, string>
  mcpToken?: string
  browserToken?: string
  mobileToken?: string
}

function sanitizeProviders(raw: unknown, fallback: ProviderProfile[]): ProviderProfile[] {
  if (!Array.isArray(raw)) return fallback
  const byId = new Map<string, ProviderProfile>()
  for (const preset of DEFAULT_PROVIDERS) byId.set(preset.id, { ...preset })

  for (const item of raw.slice(0, 32)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    const id = typeof obj.id === 'string' && /^[a-z0-9_-]{1,48}$/i.test(obj.id) ? obj.id : null
    const kind = typeof obj.kind === 'string' && PROVIDER_KINDS.includes(obj.kind as ProviderKind) ? (obj.kind as ProviderKind) : null
    if (!id || !kind) continue
    const existing = byId.get(id)
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 80) : existing?.name ?? id
    const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : existing?.enabled ?? true
    const baseUrl =
      obj.baseUrl === null
        ? null
        : typeof obj.baseUrl === 'string' && obj.baseUrl.trim() && /^https?:\/\//i.test(obj.baseUrl.trim())
          ? obj.baseUrl.trim().slice(0, 512)
          : existing?.baseUrl ?? null
    const customModels = Array.isArray(obj.customModels)
      ? obj.customModels
          .filter((m): m is string => typeof m === 'string' && m.trim().length > 0 && m.length < 200)
          .map((m) => m.trim())
          .slice(0, 64)
      : existing?.customModels ?? []
    byId.set(id, {
      id,
      name,
      kind,
      enabled,
      baseUrl,
      builtIn: existing?.builtIn ?? false,
      customModels
    })
  }
  return [...byId.values()]
}

function sanitizeMcpServers(raw: unknown, fallback: McpClientServerConfig[]): McpClientServerConfig[] {
  if (!Array.isArray(raw)) return fallback
  const out: McpClientServerConfig[] = []
  for (const item of raw.slice(0, 32)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    const id = typeof obj.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(obj.id) ? obj.id : null
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim().slice(0, 64) : null
    const transport = obj.transport === 'stdio' || obj.transport === 'http' ? obj.transport : null
    if (!id || !name || !transport) continue
    const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : true
    const entry: McpClientServerConfig = { id, name, enabled, transport }
    if (transport === 'stdio') {
      if (typeof obj.command !== 'string' || !obj.command.trim()) continue
      entry.command = obj.command.trim().slice(0, 512)
      if (Array.isArray(obj.args)) {
        entry.args = obj.args.filter((a): a is string => typeof a === 'string' && a.length < 1024).slice(0, 32)
      }
      if (obj.env && typeof obj.env === 'object' && !Array.isArray(obj.env)) {
        const env: Record<string, string> = {}
        for (const [k, v] of Object.entries(obj.env).slice(0, 32)) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === 'string' && v.length < 4096) env[k] = v
        }
        entry.env = env
      }
    } else {
      if (typeof obj.url !== 'string' || !/^https?:\/\//i.test(obj.url.trim())) continue
      entry.url = obj.url.trim().slice(0, 1024)
      if (obj.headers && typeof obj.headers === 'object' && !Array.isArray(obj.headers)) {
        const headers: Record<string, string> = {}
        for (const [k, v] of Object.entries(obj.headers).slice(0, 16)) {
          if (typeof k === 'string' && k.length < 128 && typeof v === 'string' && v.length < 4096) headers[k] = v
        }
        entry.headers = headers
      }
    }
    out.push(entry)
  }
  return out
}

function sanitizePermissionRules(raw: unknown, fallback: PermissionRule[]): PermissionRule[] {
  if (!Array.isArray(raw)) return fallback
  const out: PermissionRule[] = []
  for (const item of raw.slice(0, 200)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    const id = typeof obj.id === 'string' && obj.id.length <= 64 ? obj.id : null
    const scope = obj.scope === 'project' || obj.scope === 'session' ? obj.scope : null
    const target = typeof obj.target === 'string' && obj.target.length <= 2048 ? obj.target : null
    const toolName = typeof obj.toolName === 'string' && obj.toolName.length <= 120 ? obj.toolName : null
    if (!id || !scope || !target || !toolName) continue
    const pattern = obj.pattern === null ? null : typeof obj.pattern === 'string' ? obj.pattern.slice(0, 512) : null
    const label = typeof obj.label === 'string' ? obj.label.slice(0, 200) : `${toolName}${pattern ? ` (${pattern})` : ''}`
    const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now()
    if (scope === 'project') out.push({ id, scope, target, toolName, pattern, label, createdAt })
  }
  return out
}

function sanitizePromptTemplates(raw: unknown, fallback: PromptTemplate[]): PromptTemplate[] {
  if (!Array.isArray(raw)) return fallback
  const out: PromptTemplate[] = []
  const seen = new Set<string>()
  for (const item of raw.slice(0, 100)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    const id = typeof obj.id === 'string' && obj.id.trim().length > 0 && obj.id.trim().length <= 64 ? obj.id.trim() : null
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 100) : ''
    const prompt = typeof obj.prompt === 'string' ? obj.prompt.trim().slice(0, 16_000) : ''
    if (!id || !title || !prompt || seen.has(id)) continue
    seen.add(id)
    const category =
      typeof obj.category === 'string' && obj.category.trim() ? obj.category.trim().slice(0, 40) : 'General'
    const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) ? obj.updatedAt : Date.now()
    out.push({ id, title, category, prompt, updatedAt })
  }
  return out
}

export function sanitizeDomainList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw.slice(0, 100)) {
    if (typeof item !== 'string') continue
    let clean = item.trim().toLowerCase()
    if (!clean) continue
    clean = clean.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').replace(/:\d+$/, '')
    if (!clean || clean.length > 253) continue
    if (!/^(\*\.)?[a-z0-9._-]+$/.test(clean) && clean !== '::1' && clean !== '[::1]') continue
    if (seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

export function sanitizeBrowserPolicy(raw: unknown, fallback: BrowserControlPolicy = DEFAULT_BROWSER_POLICY): BrowserControlPolicy {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...fallback }
  const obj = raw as Record<string, unknown>
  const b = (k: keyof BrowserControlPolicy, def: boolean): boolean =>
    typeof obj[k] === 'boolean' ? (obj[k] as boolean) : def
  return {
    pauseBlocksReads: b('pauseBlocksReads', fallback.pauseBlocksReads),
    allowRead: b('allowRead', fallback.allowRead),
    allowScreenshots: b('allowScreenshots', fallback.allowScreenshots),
    allowInteract: b('allowInteract', fallback.allowInteract),
    allowEvaluate: b('allowEvaluate', fallback.allowEvaluate),
    localhostOnly: b('localhostOnly', fallback.localhostOnly),
    allowedDomains: 'allowedDomains' in obj ? sanitizeDomainList(obj.allowedDomains) : [...fallback.allowedDomains],
    blockedDomains: 'blockedDomains' in obj ? sanitizeDomainList(obj.blockedDomains) : [...fallback.blockedDomains]
  }
}

/** Keeps only known keys with valid values; anything else falls back to the current value. */
export function sanitizeSettings(input: unknown, base: Settings): Settings {
  const raw = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const next: Settings = { ...base }
  const pick = <K extends keyof Settings>(key: K, valid: (value: unknown) => boolean): void => {
    if (key in raw && valid(raw[key])) next[key] = raw[key] as Settings[K]
  }
  const oneOf = (values: readonly string[]) => (value: unknown) => typeof value === 'string' && values.includes(value)
  const bool = (value: unknown): boolean => typeof value === 'boolean'
  const nullableString = (value: unknown): boolean =>
    value === null || (typeof value === 'string' && value.length > 0 && value.length < 1024)

  pick('theme', oneOf(['system', 'dark', 'light']))
  pick('accent', oneOf(['mint', 'azure', 'violet', 'amber', 'rose']))
  pick('fontSize', oneOf(['sm', 'md', 'lg']))
  pick('defaultModel', nullableString)
  pick('planModel', nullableString)
  pick('fastModel', nullableString)
  pick('defaultEffort', (value) => value === null || oneOf(EFFORTS)(value))
  pick('defaultPermissionMode', oneOf(PERMISSION_MODES))
  pick('showThinking', bool)
  pick('notifications', bool)
  pick('sendWithEnter', bool)
  pick('loadProjectSettings', bool)
  pick('loadLegacyProjectFiles', bool)
  pick('allowBypassMode', bool)
  pick('mcpWorkspaceServerEnabled', bool)
  pick('webSearchEnabled', bool)
  pick('voiceMode', bool)
  pick('closeToTray', bool)
  pick('repoMapEnabled', bool)
  pick('autoVerifyEnabled', bool)
  pick('autoVerifyCommand', (value) => typeof value === 'string' && value.length <= 512)
  pick('browserBridgeEnabled', bool)
  pick(
    'browserBridgePort',
    (value) => typeof value === 'number' && Number.isInteger(value) && (value === 0 || (value >= 1024 && value <= 65535))
  )
  pick('mobileBridgeEnabled', bool)
  pick(
    'mobileBridgePort',
    (value) => typeof value === 'number' && Number.isInteger(value) && (value === 0 || (value >= 1024 && value <= 65535))
  )
  pick('voiceId', oneOf(VOICE_PRESETS.map((v) => v.id)))
  pick(
    'contextWindowOverride',
    (value) =>
      value === null ||
      (typeof value === 'number' && Number.isInteger(value) && value >= 2048 && value <= 2_000_000)
  )
  pick(
    'searxngUrl',
    (value) => typeof value === 'string' && value.length <= 512 && (value.trim() === '' || /^https?:\/\//i.test(value.trim()))
  )
  pick(
    'mcpWorkspaceServerPort',
    (value) => typeof value === 'number' && Number.isInteger(value) && (value === 0 || (value >= 1024 && value <= 65535))
  )
  pick('appendSystemPrompt', (value) => typeof value === 'string' && value.length <= 20_000)
  pick(
    'extraEnv',
    (value) =>
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.entries(value).length <= 64 &&
      Object.entries(value).every(
        ([key, entry]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof entry === 'string' && entry.length < 8192
      )
  )
  pick(
    'recentProjects',
    (value) => Array.isArray(value) && value.length <= 30 && value.every((entry) => typeof entry === 'string')
  )
  if ('providers' in raw) next.providers = sanitizeProviders(raw.providers, base.providers)
  if ('mcpServers' in raw) next.mcpServers = sanitizeMcpServers(raw.mcpServers, base.mcpServers)
  if ('permissionRules' in raw) next.permissionRules = sanitizePermissionRules(raw.permissionRules, base.permissionRules)
  if ('promptTemplates' in raw) next.promptTemplates = sanitizePromptTemplates(raw.promptTemplates, base.promptTemplates)
  if ('browserPolicy' in raw) next.browserPolicy = sanitizeBrowserPolicy(raw.browserPolicy, base.browserPolicy)

  if (next.defaultPermissionMode === 'bypassPermissions' && !next.allowBypassMode) {
    next.defaultPermissionMode = 'default'
  }
  return next
}

export class SettingsStore extends EventEmitter<{ change: [Settings]; auth: [AuthState] }> {
  private settings: Settings = { ...DEFAULT_SETTINGS }
  private apiKeys: Record<string, string> = {}
  private mcpToken: string = randomBytes(24).toString('hex')
  private browserToken: string = randomBytes(24).toString('hex')
  private mobileToken: string = randomBytes(24).toString('hex')
  private localReachableIds = new Set<string>()

  async load(): Promise<void> {
    this.settings = sanitizeSettings(await readJson<unknown>(paths.settings(), {}), DEFAULT_SETTINGS)
    const vault = await this.readVault()
    this.apiKeys = vault.apiKeys
    let dirtyVault = false
    if (vault.mcpToken) {
      this.mcpToken = vault.mcpToken
    } else {
      dirtyVault = true
    }
    if (vault.browserToken) {
      this.browserToken = vault.browserToken
    } else {
      dirtyVault = true
    }
    if (vault.mobileToken) {
      this.mobileToken = vault.mobileToken
    } else {
      dirtyVault = true
    }
    if (dirtyVault && safeStorage.isEncryptionAvailable()) {
      await this.writeVault().catch(() => {})
    }
  }

  get(): Settings {
    return this.settings
  }

  mcpServerToken(): string {
    return this.mcpToken
  }

  browserBridgeToken(): string {
    return this.browserToken
  }

  async rotateBrowserToken(): Promise<string> {
    this.browserToken = randomBytes(24).toString('hex')
    await this.writeVault().catch(() => {})
    return this.browserToken
  }

  mobileBridgeToken(): string {
    return this.mobileToken
  }

  async rotateMobileToken(): Promise<string> {
    this.mobileToken = randomBytes(24).toString('hex')
    await this.writeVault().catch(() => {})
    return this.mobileToken
  }

  /** Called by ProviderRegistry when local Ollama / LM Studio probes succeed or fail. */
  setReachableLocalProviders(ids: Iterable<string>): void {
    const next = new Set(ids)
    const changed = next.size !== this.localReachableIds.size || [...next].some((id) => !this.localReachableIds.has(id))
    this.localReachableIds = next
    if (changed) this.emit('auth', this.authState())
  }

  async update(patch: unknown): Promise<Settings> {
    this.settings = sanitizeSettings(patch, this.settings)
    await writeJsonAtomic(paths.settings(), this.settings)
    this.emit('change', this.settings)
    this.emit('auth', this.authState())
    return this.settings
  }

  async rememberProject(dir: string): Promise<void> {
    const recentProjects = [dir, ...this.settings.recentProjects.filter((entry) => entry !== dir)].slice(0, 12)
    await this.update({ recentProjects })
  }

  /** Saved key for a specific provider (defaults to 'anthropic' if omitted). */
  savedApiKey(providerId = 'anthropic'): string | null {
    return this.apiKeys[providerId] ?? null
  }

  /** Resolves the effective API key for a provider profile (saved key first, then environment). */
  effectiveApiKey(profile: ProviderProfile): { key: string | null; source: ProviderAuthStatus['source']; envVar?: string } {
    const saved = this.apiKeys[profile.id]
    if (saved) return { key: saved, source: 'saved_key' }
    const env = { ...process.env, ...this.settings.extraEnv }
    const candidates = [
      ...(PROVIDER_ENV_KEYS[profile.kind] ?? []),
      `${profile.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`
    ]
    for (const varName of candidates) {
      if (env[varName]?.trim()) {
        return { key: env[varName]!.trim(), source: 'env_key', envVar: varName }
      }
    }
    if (profile.kind === 'ollama' || profile.kind === 'lmstudio') {
      const reachable = this.localReachableIds.has(profile.id) || profile.customModels.length > 0
      if (reachable) return { key: 'local', source: 'local_no_key' }
    }
    return { key: null, source: 'none' }
  }

  /** Fingerprint of all saved API keys for engine staleness checks. */
  keysFingerprint(): Record<string, string> {
    return { ...this.apiKeys }
  }

  authState(): AuthState {
    const encryptionAvailable = safeStorage.isEncryptionAvailable()
    const providers: ProviderAuthStatus[] = this.settings.providers.map((profile) => {
      const resolved = this.effectiveApiKey(profile)
      if (!profile.enabled) {
        return {
          providerId: profile.id,
          providerName: profile.name,
          kind: profile.kind,
          source: resolved.source,
          detail: 'Disabled in Settings.',
          ready: false
        }
      }
      if (resolved.source === 'saved_key') {
        return {
          providerId: profile.id,
          providerName: profile.name,
          kind: profile.kind,
          source: 'saved_key',
          detail: 'API key saved in OS keystore.',
          ready: true
        }
      }
      if (resolved.source === 'env_key') {
        return {
          providerId: profile.id,
          providerName: profile.name,
          kind: profile.kind,
          source: 'env_key',
          detail: `Using ${resolved.envVar} from environment.`,
          ready: true
        }
      }
      if (resolved.source === 'local_no_key') {
        return {
          providerId: profile.id,
          providerName: profile.name,
          kind: profile.kind,
          source: 'local_no_key',
          detail: `Local server ready (${profile.baseUrl ?? 'localhost'}).`,
          ready: true
        }
      }
      const isLocal = profile.kind === 'ollama' || profile.kind === 'lmstudio'
      return {
        providerId: profile.id,
        providerName: profile.name,
        kind: profile.kind,
        source: 'none',
        detail: isLocal ? 'Local server not detected.' : 'No API key configured.',
        ready: false
      }
    })

    const readyList = providers.filter((p) => p.ready)
    if (readyList.some((p) => p.source === 'saved_key')) {
      const names = readyList.map((p) => p.providerName).join(', ')
      return {
        source: 'saved_key',
        detail: `Ready: ${names} (OS keystore).`,
        encryptionAvailable,
        providers
      }
    }
    if (readyList.some((p) => p.source === 'env_key')) {
      const names = readyList.map((p) => p.providerName).join(', ')
      return {
        source: 'env_key',
        detail: `Ready: ${names} (environment).`,
        encryptionAvailable,
        providers
      }
    }
    if (readyList.some((p) => p.source === 'local_no_key')) {
      const names = readyList.map((p) => p.providerName).join(', ')
      return {
        source: 'local_provider',
        detail: `Ready: ${names}.`,
        encryptionAvailable,
        providers
      }
    }
    return {
      source: 'none',
      detail: 'No AI provider key configured (or start Ollama / LM Studio locally).',
      encryptionAvailable,
      providers
    }
  }

  /**
   * Saves an API key for `providerId` (supports legacy 1-arg `setApiKey(key)` defaulting to `'anthropic'`).
   */
  async setApiKey(providerIdOrKey: string, maybeKey?: string): Promise<AuthState> {
    const providerId = maybeKey === undefined ? 'anthropic' : providerIdOrKey.trim()
    const rawKey = maybeKey === undefined ? providerIdOrKey : maybeKey
    const trimmed = rawKey.trim()
    if (!providerId || trimmed.length < 6 || trimmed.length > 512 || /\s/.test(trimmed)) {
      throw new Error('That does not look like a valid API key.')
    }
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error(
        'The OS keystore is unavailable, so keys cannot be stored safely on disk. Set the provider API key in the environment instead.'
      )
    }
    this.apiKeys = { ...this.apiKeys, [providerId]: trimmed }
    await this.writeVault()
    const state = this.authState()
    this.emit('auth', state)
    return state
  }

  async clearApiKey(providerId?: string): Promise<AuthState> {
    if (!providerId) {
      this.apiKeys = {}
      await rm(paths.secrets(), { force: true })
    } else {
      const { [providerId]: _removed, ...rest } = this.apiKeys
      this.apiKeys = rest
      if (Object.keys(this.apiKeys).length === 0) {
        await rm(paths.secrets(), { force: true })
      } else if (safeStorage.isEncryptionAvailable()) {
        await this.writeVault()
      }
    }
    const state = this.authState()
    this.emit('auth', state)
    return state
  }

  private async writeVault(): Promise<void> {
    if (!safeStorage.isEncryptionAvailable()) return
    const payload: SecretVault = {
      version: 2,
      apiKeys: this.apiKeys,
      mcpToken: this.mcpToken,
      browserToken: this.browserToken,
      mobileToken: this.mobileToken
    }
    await writeFile(paths.secrets(), safeStorage.encryptString(JSON.stringify(payload)))
  }

  private async readVault(): Promise<SecretVault> {
    try {
      if (!safeStorage.isEncryptionAvailable()) return { version: 2, apiKeys: {} }
      const decrypted = safeStorage.decryptString(await readFile(paths.secrets()))
      if (!decrypted) return { version: 2, apiKeys: {} }
      try {
        const parsed = JSON.parse(decrypted) as Partial<SecretVault>
        if (parsed && typeof parsed === 'object' && parsed.apiKeys && typeof parsed.apiKeys === 'object') {
          const clean: Record<string, string> = {}
          for (const [k, v] of Object.entries(parsed.apiKeys)) {
            if (typeof v === 'string' && v.length > 0) clean[k] = v
          }
          return {
            version: 2,
            apiKeys: clean,
            mcpToken: typeof parsed.mcpToken === 'string' && parsed.mcpToken.length >= 16 ? parsed.mcpToken : undefined,
            browserToken: typeof parsed.browserToken === 'string' && parsed.browserToken.length >= 16 ? parsed.browserToken : undefined,
            mobileToken: typeof parsed.mobileToken === 'string' && parsed.mobileToken.length >= 16 ? parsed.mobileToken : undefined
          }
        }
      } catch {
        // Legacy v0.1.0 secrets.bin stored a bare Anthropic API key string.
        return { version: 2, apiKeys: { anthropic: decrypted.trim() } }
      }
      return { version: 2, apiKeys: {} }
    } catch {
      return { version: 2, apiKeys: {} }
    }
  }
}
