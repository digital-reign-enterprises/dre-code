// Data shapes shared by the main process, the preload bridge and the renderer.
// Pure types only: nothing in here may touch Node or DOM APIs, or any vendor SDK.

// ---------------------------------------------------------------- core enums & modes

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type VoiceId =
  | 'af_heart'
  | 'af_bella'
  | 'af_nova'
  | 'af_sky'
  | 'am_michael'
  | 'am_fenrir'
  | 'am_adam'
  | 'bf_emma'
  | 'bm_george'

export const VOICE_PRESETS: readonly { id: VoiceId; label: string; hint: string }[] = [
  { id: 'af_heart', label: 'Heart', hint: 'Warm, natural US female (Default)' },
  { id: 'af_bella', label: 'Bella', hint: 'Expressive US female' },
  { id: 'af_nova', label: 'Nova', hint: 'Crisp, clear US female' },
  { id: 'af_sky', label: 'Sky', hint: 'Calm, smooth US female' },
  { id: 'am_michael', label: 'Michael', hint: 'Natural US male' },
  { id: 'am_fenrir', label: 'Fenrir', hint: 'Deep, confident US male' },
  { id: 'am_adam', label: 'Adam', hint: 'Warm US male' },
  { id: 'bf_emma', label: 'Emma', hint: 'Natural British female' },
  { id: 'bm_george', label: 'George', hint: 'Distinguished British male' }
]

export type PermissionMode =
  | 'default'
  | 'acceptEdits'
  | 'bypassPermissions'
  | 'plan'
  | 'dontAsk'
  | 'auto'

export type PermissionScope = 'once' | 'session' | 'project' | 'always'

export type ProviderKind =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'openrouter'
  | 'ollama'
  | 'lmstudio'
  | 'openai-compatible'

export interface ProviderProfile {
  id: string
  name: string
  kind: ProviderKind
  enabled: boolean
  /** Custom API base URL; null uses the provider's official default endpoint. */
  baseUrl: string | null
  /** Built-in presets cannot be deleted, only configured or toggled. */
  builtIn: boolean
  /** Additional model IDs configured manually by the user. */
  customModels: string[]
}

export interface ModelInfo {
  /** Composite identifier `${providerId}:${modelId}` (or bare `modelId` in demo mode). */
  value: string
  providerId: string
  providerName: string
  modelId: string
  displayName: string
  description?: string
  contextWindow: number
  supportsImages: boolean
  supportsReasoning: boolean
}

export interface SlashCommand {
  name: string
  description: string
  argumentHint?: string
}

// ---------------------------------------------------------------- permission rules

export interface PermissionRule {
  id: string
  scope: 'session' | 'project'
  /** Session ID for session rules, or normalized project root folder for project rules. */
  target: string
  toolName: string
  /** Command prefix (for Shell/Bash/PowerShell) or relative path prefix; null matches all uses of `toolName`. */
  pattern: string | null
  label: string
  createdAt: number
}

export interface PermissionSuggestion {
  scope: 'session' | 'project'
  toolName: string
  pattern: string | null
  label: string
}

// ---------------------------------------------------------------- MCP hub & clients

export type McpTransportKind = 'stdio' | 'http'

export interface McpClientServerConfig {
  id: string
  name: string
  enabled: boolean
  transport: McpTransportKind
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

export interface McpClientStatus {
  id: string
  name: string
  status: 'connected' | 'connecting' | 'error' | 'disabled'
  toolCount: number
  error?: string
}

export interface McpWorkspaceServerStatus {
  enabled: boolean
  running: boolean
  port: number | null
  url: string | null
  bridgeScriptPath: string
  activeConnections: number
  error: string | null
}

export interface McpHubState {
  workspaceServer: McpWorkspaceServerStatus
  clientServers: McpClientStatus[]
}

export interface McpConfigSnippet {
  targetLabel: string
  httpUrl: string | null
  /** Ready-to-paste JSON for Claude Desktop / Cursor / Windsurf (`mcpServers` block). */
  stdioConfigJson: string
  /** Ready-to-paste JSON for Streamable HTTP MCP clients. */
  httpConfigJson: string
}

// ---------------------------------------------------------------- vendor-neutral agent messages

export type AgentContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | {
      type: 'tool_use' | 'mcp_tool_use' | 'server_tool_use'
      id: string
      name: string
      input: Record<string, unknown>
      actor?: string
    }
  | {
      type: 'tool_result'
      tool_use_id: string
      content: unknown
      is_error?: boolean
    }
  | {
      type: 'image'
      source: { type: 'base64'; media_type: ImageMediaType; data: string }
    }
  | Record<string, unknown>

export interface AgentUsageSummary {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

export interface AgentModelUsageEntry {
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  contextWindow?: number
}

export type AgentAssistantErrorCode =
  | 'authentication_failed'
  | 'billing_error'
  | 'rate_limit'
  | 'overloaded'
  | 'invalid_request'
  | 'model_not_found'
  | 'server_error'
  | 'max_output_tokens'
  | 'cloud_credential_error'
  | 'unknown'
  | (string & {})

export type AgentSystemMessage =
  | {
      type: 'system'
      subtype: 'init'
      uuid?: string
      session_id?: string
      model: string
      cwd: string
      permissionMode: PermissionMode
      tools?: string[]
      slash_commands?: string[]
      skills?: string[]
      mcp_servers?: { name: string; status: string }[]
      engine_version?: string
      apiKeySource?: string
    }
  | {
      type: 'system'
      subtype: 'status'
      uuid?: string
      status: 'compacting' | 'requesting' | 'idle' | (string & {})
      permissionMode?: PermissionMode
    }
  | {
      type: 'system'
      subtype: 'session_state_changed'
      uuid?: string
      state: 'idle' | 'running' | 'requires_action'
    }
  | {
      type: 'system'
      subtype: 'compact_boundary'
      uuid: string
      compact_metadata: { trigger: 'manual' | 'auto'; pre_tokens: number; summary?: string }
    }
  | {
      type: 'system'
      subtype: 'api_retry'
      uuid?: string
      attempt: number
      max_retries: number
      retry_delay_ms?: number
      error_status?: number
      error?: string
    }
  | {
      type: 'system'
      subtype: 'informational'
      uuid: string
      level: 'info' | 'warning'
      content: string
    }
  | {
      type: 'system'
      subtype: 'local_command_output'
      uuid: string
      content: string
    }
  | {
      type: 'system'
      subtype: 'notification'
      uuid: string
      text: string
    }
  | {
      type: 'system'
      subtype: 'permission_denied'
      uuid?: string
      tool_name: string
      tool_use_id: string
      message: string
    }
  | {
      type: 'system'
      subtype: 'task_started'
      uuid?: string
      task_id: string
      description: string
      task_type?: string
      skip_transcript?: boolean
      ambient?: boolean
    }
  | {
      type: 'system'
      subtype: 'task_progress'
      uuid?: string
      task_id: string
      description: string
      summary?: string
    }
  | {
      type: 'system'
      subtype: 'task_notification'
      uuid?: string
      task_id: string
      status: 'running' | 'completed' | 'failed' | 'stopped'
      summary: string
    }

export type AgentStreamEventPayload =
  | { type: 'message_start'; message: { id: string } }
  | {
      type: 'content_block_start'
      index: number
      content_block:
        | { type: 'text'; text?: string }
        | { type: 'thinking'; thinking?: string }
        | { type: 'tool_use' | 'mcp_tool_use' | 'server_tool_use'; id: string; name: string; input?: Record<string, unknown>; actor?: string }
    }
  | {
      type: 'content_block_delta'
      index: number
      delta:
        | { type: 'text_delta'; text: string }
        | { type: 'thinking_delta'; thinking: string }
        | { type: 'input_json_delta'; partial_json: string }
    }
  | { type: 'content_block_stop'; index: number }
  | { type: 'message_stop' }
  | Record<string, unknown>

export interface AgentPartialMessage {
  type: 'stream_event'
  uuid?: string
  session_id?: string
  parent_tool_use_id: string | null
  event: AgentStreamEventPayload
}

export interface AgentPromptMessage {
  type: 'user'
  uuid: string
  session_id?: string
  parent_tool_use_id: string | null
  isReplay?: boolean
  tool_use_result?: unknown
  origin?: { kind: 'human' | 'mcp' | 'system' }
  message: {
    role: 'user'
    content: string | AgentContentBlock[]
  }
}

export type AgentMessage =
  | {
      type: 'assistant'
      uuid: string
      session_id?: string
      parent_tool_use_id: string | null
      error?: AgentAssistantErrorCode
      message: {
        id: string
        type?: 'message'
        role?: 'assistant'
        model?: string
        content: AgentContentBlock[]
        stop_reason?: string | null
        usage?: AgentUsageSummary
      }
    }
  | AgentPromptMessage
  | {
      type: 'result'
      uuid: string
      session_id?: string
      subtype: 'success' | 'error_during_execution' | 'error_max_turns' | 'error_max_budget_usd' | (string & {})
      is_error: boolean
      duration_ms: number
      duration_api_ms?: number
      num_turns: number
      queued_turn_count?: number
      stop_reason?: string | null
      total_cost_usd: number
      result?: string
      errors?: string[]
      usage?: Record<string, unknown>
      modelUsage?: Record<string, AgentModelUsageEntry>
    }
  | AgentSystemMessage
  | AgentPartialMessage
  | {
      type: 'tool_progress'
      uuid?: string
      tool_use_id: string
      elapsed_time_seconds: number
      output_delta?: string
    }
  | {
      type: 'prompt_suggestion'
      uuid?: string
      suggestion: string
    }
  | {
      type: 'auth_status'
      uuid: string
      error?: string
    }

// ---------------------------------------------------------------- sessions

export type SessionStatus = 'idle' | 'running' | 'awaiting_input' | 'error'

export interface SessionStats {
  /** Running total reported by the engine for the current session. */
  costUsd: number
  turns: number
  durationMs: number
  inputTokens: number
  outputTokens: number
  contextTokens: number | null
  contextWindow: number | null
}

export interface SessionWorktree {
  repoRoot: string
  branch: string
}

export interface BackgroundProcessInfo {
  id: string
  sessionId: string
  command: string
  label: string
  cwd: string
  pid: number | null
  status: 'running' | 'exited' | 'stopped'
  exitCode: number | null
  startedAt: number
  endedAt: number | null
  urls: string[]
  outputTail: string
}

export interface SessionMeta {
  id: string
  title: string
  /** True once the user renamed it; auto-titling stops then. */
  titleIsCustom: boolean
  /** Primary folder the agent works in. */
  cwd: string
  /** Additional workspace folders attached to this session. */
  additionalDirs?: string[]
  /** Engine-side session id, retained for continuity across turns. */
  engineSessionId: string | null
  /** Selected model (`providerId:modelId`), or null for default. */
  model: string | null
  effort: EffortLevel | null
  permissionMode: PermissionMode
  status: SessionStatus
  lastError: string | null
  createdAt: number
  updatedAt: number
  pinned: boolean
  archived: boolean
  unread: boolean
  worktree: SessionWorktree | null
  stats: SessionStats
}

export interface CreateSessionInput {
  cwd: string
  /** Optional extra workspace folders attached to the session alongside `cwd`. */
  additionalDirs?: string[]
  title?: string
  model?: string | null
  effort?: EffortLevel | null
  permissionMode?: PermissionMode
  /** Create a git worktree for this session and run the agent inside it. */
  isolateInWorktree?: boolean
}

export interface UpdateSessionInput {
  title?: string
  pinned?: boolean
  archived?: boolean
  unread?: boolean
  /** Replace the session's list of additional attached workspace folders. */
  additionalDirs?: string[]
}

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

export interface ImageAttachment {
  name: string
  mediaType: ImageMediaType
  /** Base64 without the data: prefix. */
  dataBase64: string
}

export interface ImageAttachmentRef {
  id: string
  name: string
  mediaType: ImageMediaType
  bytes: number
}

export interface ContextFileAttachment {
  name: string
  path?: string
  content: string
}

export interface ContextBadge {
  kind: 'file' | 'url'
  label: string
}

export interface PickedContextFile {
  path: string
  name: string
  kind: 'text' | 'image' | 'binary' | 'too_large'
  size: number
  text?: string
  mediaType?: ImageMediaType
  dataBase64?: string
}

export interface UserInput {
  text: string
  images?: ImageAttachment[]
  contextFiles?: ContextFileAttachment[]
  contextUrls?: string[]
}

// ---------------------------------------------------------------- transcript log

export type LogEntry =
    | {
      seq: number
      ts: number
      kind: 'user'
      id: string
      text: string
      images: ImageAttachmentRef[]
      attachments?: ContextBadge[]
    }
  | { seq: number; ts: number; kind: 'agent' | 'sdk'; message: AgentMessage }
  | {
      seq: number
      ts: number
      kind: 'permission'
      requestId: string
      toolUseId: string
      toolName: string
      decision: 'allow' | 'allow_session' | 'allow_always' | 'deny' | 'cancelled'
      message?: string
    }
  | { seq: number; ts: number; kind: 'notice'; level: 'info' | 'warn' | 'error'; text: string }
  /** The engine stopped without finishing its turn (crash, forced stop, app quit). */
  | { seq: number; ts: number; kind: 'end'; reason: 'stopped' | 'crashed' | 'quit' }

// ---------------------------------------------------------------- permissions

export type PermissionRequestKind = 'tool' | 'question' | 'plan'

export interface PermissionRequest {
  requestId: string
  sessionId: string
  kind: PermissionRequestKind
  toolName: string
  toolUseId: string
  input: Record<string, unknown>
  /** Ready-made prompt sentence when supplied. */
  title?: string
  displayName?: string
  description?: string
  decisionReason?: string
  blockedPath?: string
  /** Optional external caller label (e.g. "MCP Client"). */
  actor?: string
  suggestions?: PermissionSuggestion[]
  /** False when a standing rule should not be offered for this call. */
  canAlwaysAllow: boolean
  /** The prompt must not be approvable by a stray keystroke. */
  defaultToNo: boolean
  agentId?: string
  createdAt: number
}

export type PermissionDecision =
  | {
      behavior: 'allow'
      /**
       * 'once' allows this single call;
       * 'session' remembers the rule for the current session;
       * 'project' / 'always' persists a standing rule for the project folder.
       */
      scope: PermissionScope
      /** Replacement tool input (used to carry question answers back). */
      updatedInput?: Record<string, unknown>
      /** Switch the session to this mode as part of the approval (plan approval). */
      setMode?: PermissionMode
    }
  | { behavior: 'deny'; message?: string; interrupt?: boolean }

// ---------------------------------------------------------------- capabilities

export interface SessionCapabilities {
  models: ModelInfo[]
  commands: SlashCommand[]
  tools: string[]
  skills: string[]
  mcpServers: { name: string; status: string }[]
  engineVersion: string | null
  /** Where the active model's credential came from. */
  apiKeySource: string | null
}

// ---------------------------------------------------------------- checkpoints & rewind

export interface CheckpointSummary {
  id: string
  userSeq: number
  createdAt: number
  promptPreview: string
  fileCount: number
  files: string[]
  hasShellActivity: boolean
}

export type RewindMode = 'both' | 'files_only' | 'chat_only'

export interface RewindResult {
  restoredFiles: number
  deletedFiles: number
  skippedFiles: number
  restoredPrompt: string | null
  session: SessionMeta
  log: LogEntry[]
  checkpoints: CheckpointSummary[]
}

// ---------------------------------------------------------------- live events

export type SessionEvent =
  | { type: 'log'; sessionId: string; entry: LogEntry }
  | { type: 'partial'; sessionId: string; message: AgentPartialMessage }
  | { type: 'meta'; session: SessionMeta }
  | { type: 'removed'; sessionId: string }
  | { type: 'permission_request'; sessionId: string; request: PermissionRequest }
  | { type: 'permission_closed'; sessionId: string; requestId: string }
  | { type: 'capabilities'; sessionId: string; capabilities: SessionCapabilities }
  | { type: 'checkpoints'; sessionId: string; checkpoints: CheckpointSummary[] }
  | { type: 'reset'; sessionId: string; session: SessionMeta; log: LogEntry[]; checkpoints: CheckpointSummary[] }

// ---------------------------------------------------------------- settings

export type ThemeSetting = 'system' | 'dark' | 'light'
export type AccentSetting = 'mint' | 'azure' | 'violet' | 'amber' | 'rose'
export type FontSizeSetting = 'sm' | 'md' | 'lg'

export const DEFAULT_PROVIDERS: ProviderProfile[] = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    kind: 'anthropic',
    enabled: true,
    baseUrl: null,
    builtIn: true,
    customModels: []
  },
  {
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai',
    enabled: true,
    baseUrl: null,
    builtIn: true,
    customModels: []
  },
  {
    id: 'google',
    name: 'Google Gemini',
    kind: 'google',
    enabled: true,
    baseUrl: null,
    builtIn: true,
    customModels: []
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    kind: 'openrouter',
    enabled: true,
    baseUrl: 'https://openrouter.ai/api/v1',
    builtIn: true,
    customModels: []
  },
  {
    id: 'ollama',
    name: 'Ollama (Local)',
    kind: 'ollama',
    enabled: true,
    baseUrl: 'http://127.0.0.1:11434/v1',
    builtIn: true,
    customModels: []
  },
  {
    id: 'lmstudio',
    name: 'LM Studio (Local)',
    kind: 'lmstudio',
    enabled: true,
    baseUrl: 'http://127.0.0.1:1234/v1',
    builtIn: true,
    customModels: []
  }
]

export interface Settings {
  theme: ThemeSetting
  accent: AccentSetting
  fontSize: FontSizeSetting
  /** null means first available configured model. */
  defaultModel: string | null
  /** Optional model automatically routed to for Plan mode, /plan, and /review. */
  planModel: string | null
  /** Optional faster model automatically routed to for compaction summaries and Voice Mode turns. */
  fastModel: string | null
  defaultEffort: EffortLevel | null
  defaultPermissionMode: PermissionMode
  showThinking: boolean
  notifications: boolean
  sendWithEnter: boolean
  /** Load AGENTS.md (and legacy compatibility files when enabled) into the agent context. */
  loadProjectSettings: boolean
  /** Also read CLAUDE.md and .cursorrules when loadProjectSettings is enabled. */
  loadLegacyProjectFiles: boolean
  appendSystemPrompt: string
  extraEnv: Record<string, string>
  /** Whether the "bypass permissions" mode may be selected at all. */
  allowBypassMode: boolean
  recentProjects: string[]
  /** Configured LLM providers. */
  providers: ProviderProfile[]
  /** Outgoing MCP tool servers consumed by DRE Code's native engine. */
  mcpServers: McpClientServerConfig[]
  /** Enable DRE Code's incoming localhost MCP Workspace Server for external AIs. */
  mcpWorkspaceServerEnabled: boolean
  /** Preferred port for the incoming MCP Workspace Server (0 = dynamic localhost port). */
  mcpWorkspaceServerPort: number
  /** Enable live WebSearch and WebFetch tools (and automatic web lookup for local models). */
  webSearchEnabled: boolean
  /** Optional self-hosted SearXNG base URL (e.g. http://127.0.0.1:8080) for private JSON search. */
  searxngUrl: string
  /** Optional manual context window budget override in tokens (null = auto-detected per model). */
  contextWindowOverride: number | null
  /** Interactive hands-free Voice Mode (speaks AI replies aloud and auto-sends voice turns). */
  voiceMode: boolean
  /** Selected realistic neural TTS voice character. */
  voiceId: VoiceId
  /** Hide to system tray when closing the window so active sessions & MCP stay running. */
  closeToTray: boolean
  /** Inject a compact, context-aware workspace symbol map into agent prompts. */
  repoMapEnabled: boolean
  /** Automatically run typecheck/tests after file edits and feed failures back to the agent. */
  autoVerifyEnabled: boolean
  /** Optional custom verify command (blank = auto-detect from .dre/verify.json or manifests). */
  autoVerifyCommand: string
  /** Persisted project-scoped permission rules. */
  permissionRules: PermissionRule[]
  /** Reusable saved prompt templates for quick launch in Prompt Library & Command Palette. */
  promptTemplates: PromptTemplate[]
  /** Enable DRE Code's localhost WebSocket bridge for the Chrome browser extension. */
  browserBridgeEnabled: boolean
  /** Preferred localhost port for the Chrome browser extension WebSocket bridge (0 = dynamic). */
  browserBridgePort: number
  /** Granular security and domain-scope policy for the Chrome browser extension. */
  browserPolicy: BrowserControlPolicy
  /** Enable DRE Code's opt-in LAN / Tailscale TLS+WSS bridge for DRE Mobile (Android & iOS). */
  mobileBridgeEnabled: boolean
  /** Preferred port for the Mobile Companion Bridge (default 47822; 0 = dynamic). */
  mobileBridgePort: number
}

export interface PromptTemplate {
  id: string
  title: string
  category: string
  prompt: string
  updatedAt: number
}

export const DEFAULT_PROMPT_TEMPLATES: readonly PromptTemplate[] = [
  {
    id: 'tpl-security-audit',
    title: 'Audit & Harden Security',
    category: 'Security',
    prompt:
      'Audit this codebase for security vulnerabilities, secret/credential leaks, unsafe input validation, XSS/injection vectors, and permission bypasses. List findings by severity and fix any high-risk issues.',
    updatedAt: 1700000000000
  },
  {
    id: 'tpl-ui-polish',
    title: 'Modernize UI & Polish',
    category: 'Design',
    prompt:
      'Review the UI components and CSS for spacing, hierarchy, contrast, keyboard accessibility, and responsive layout. Upgrade the visual polish while preserving existing features and tests.',
    updatedAt: 1700000000000
  },
  {
    id: 'tpl-unit-tests',
    title: 'Write Unit Tests',
    category: 'Testing',
    prompt:
      'Inspect the recent changes or core modules, identify untested edge cases and failure modes, write focused unit tests matching the repo conventions, and run the test suite to verify they pass.',
    updatedAt: 1700000000000
  },
  {
    id: 'tpl-explain-arch',
    title: 'Explain Codebase Architecture',
    category: 'Research',
    prompt:
      'Trace the architecture of this repository end to end: key entrypoints, data/IPC flow, state management, and external integrations. Summarize clearly with clickable file paths.',
    updatedAt: 1700000000000
  },
  {
    id: 'tpl-refactor-clean',
    title: 'Refactor & Simplify',
    category: 'Quality',
    prompt:
      'Identify duplicated logic, overly long functions, or unnecessary complexity in the current workspace. Refactor cleanly without changing external behavior and run typecheck + tests.',
    updatedAt: 1700000000000
  }
]

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  accent: 'mint',
  fontSize: 'md',
  defaultModel: null,
  planModel: null,
  fastModel: null,
  defaultEffort: null,
  defaultPermissionMode: 'default',
  showThinking: true,
  notifications: true,
  sendWithEnter: true,
  loadProjectSettings: true,
  loadLegacyProjectFiles: true,
  appendSystemPrompt: '',
  extraEnv: {},
  allowBypassMode: false,
  recentProjects: [],
  providers: DEFAULT_PROVIDERS,
  mcpServers: [],
  mcpWorkspaceServerEnabled: true,
  mcpWorkspaceServerPort: 0,
  webSearchEnabled: true,
  searxngUrl: '',
  contextWindowOverride: null,
  voiceMode: false,
  voiceId: 'af_heart',
  closeToTray: true,
  repoMapEnabled: true,
  autoVerifyEnabled: false,
  autoVerifyCommand: '',
  permissionRules: [],
  promptTemplates: [...DEFAULT_PROMPT_TEMPLATES],
  browserBridgeEnabled: true,
  browserBridgePort: 47821,
  browserPolicy: {
    pauseBlocksReads: true,
    allowRead: true,
    allowScreenshots: true,
    allowInteract: true,
    allowEvaluate: false,
    localhostOnly: false,
    allowedDomains: [],
    blockedDomains: []
  },
  mobileBridgeEnabled: false,
  mobileBridgePort: 47822
}

export type AuthSource = 'saved_key' | 'env_key' | 'local_provider' | 'none'

export interface ProviderAuthStatus {
  providerId: string
  providerName: string
  kind: ProviderKind
  source: 'saved_key' | 'env_key' | 'local_no_key' | 'none'
  detail: string
  ready: boolean
}

export interface AuthState {
  source: AuthSource
  /** Human-readable summary, never the secret itself. */
  detail: string
  /** Whether the OS keystore is available to encrypt saved keys. */
  encryptionAvailable: boolean
  providers: ProviderAuthStatus[]
}

export interface AppInfo {
  name: string
  version: string
  license: string
  platform: string
  electron: string
  chrome: string
  node: string
  engineVersion: string
  /** True when the scripted demo engine is active instead of the real one. */
  mockEngine: boolean
  homeDir: string
}

// ---------------------------------------------------------------- git / files / terminal

export type GitChangeStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'

export interface GitFileChange {
  /** Path relative to the repository root, forward slashes. */
  path: string
  oldPath?: string
  status: GitChangeStatus
  staged: boolean
  unstaged?: boolean
  additions: number | null
  deletions: number | null
}

export interface GitBranchList {
  current: string | null
  branches: string[]
}

export type GitDiffScope = 'all' | 'staged' | 'unstaged'

export interface GitCommitResult {
  hash: string
  summary: string
  status: GitStatus
}

export interface GitSyncResult {
  ok: boolean
  output: string
  status: GitStatus
}

export interface GitPrInput {
  title: string
  body?: string
  draft?: boolean
}

export interface GitPrResult {
  url: string | null
  output: string
}

export interface WorktreeCompareInfo {
  branch: string
  targetBranch: string
  commitsAhead: number
  filesChanged: number
  worktreeDirty: boolean
  mainDirty: boolean
}

export interface WorktreeMergeResult {
  merged: boolean
  branch: string
  targetBranch: string
  summary: string
}

export interface UpdateCheckResult {
  status: 'up_to_date' | 'update_available' | 'unavailable'
  currentVersion: string
  latestVersion: string | null
  downloadUrl: string | null
  releaseNotes: string | null
  checkedAt: number
  detail: string
}

export interface ProfileExportResult {
  canceled: boolean
  filePath: string | null
  templatesCount: number
  skillsCount: number
}

export interface ProfileImportResult {
  canceled: boolean
  filePath: string | null
  templatesImported: number
  skillsImported: number
}

export interface GitStatus {
  isRepo: boolean
  root: string | null
  branch: string | null
  ahead: number
  behind: number
  remoteUrl: string | null
  hasUpstream: boolean
  files: GitFileChange[]
}

export interface DiffLine {
  type: 'context' | 'add' | 'del'
  text: string
  oldNo: number | null
  newNo: number | null
}

export interface DiffHunk {
  header: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

export interface FileDiff {
  path: string
  oldPath?: string
  binary: boolean
  tooLarge: boolean
  additions: number
  deletions: number
  hunks: DiffHunk[]
}

export interface DirEntry {
  name: string
  /** Path relative to the session folder, forward slashes. */
  path: string
  type: 'file' | 'dir'
  size?: number
}

export interface FileContent {
  path: string
  kind: 'text' | 'image' | 'binary' | 'too_large' | 'missing'
  size: number
  text?: string
  dataUrl?: string
}

export interface TerminalInfo {
  terminalId: string
  sessionId: string
  shell: string
  cwd: string
}

export interface TerminalDataEvent {
  terminalId: string
  data: string
}

export interface TerminalExitEvent {
  terminalId: string
  exitCode: number | null
}

export interface PreviewInfo {
  /** Base localhost URL for the session's workspace static preview server (e.g. http://127.0.0.1:54321/s/<id>/). */
  baseUrl: string
  /** Discovered HTML entrypoints relative to the session root (or @extra:<idx>/...). */
  htmlFiles: string[]
}

export interface PreviewCaptureRect {
  x: number
  y: number
  width: number
  height: number
}

export interface PreviewCaptureResult {
  dataBase64: string
  mediaType: 'image/png'
  width: number
  height: number
}

export interface PreviewPopoutResult {
  windowId: number
  reused: boolean
}

export type PreviewPopoutAction =
  | {
      kind: 'picked_element'
      sessionId: string
      selector: string
      contextFile: ContextFileAttachment & { size: number }
    }
  | {
      kind: 'snap_image'
      sessionId: string
      image: ImageAttachment
      width: number
      height: number
    }
  | {
      kind: 'send_errors'
      sessionId: string
      prompt: string
    }
  | {
      kind: 'dock_back'
      sessionId: string
      target: string
    }

// ---------------------------------------------------------------- Chrome browser bridge

export interface BrowserTabInfo {
  id: number
  windowId: number
  active: boolean
  title: string
  url: string
  status?: string
}

export interface BrowserControlPolicy {
  /** When paused in Chrome, also block read-only inspection and screenshots. */
  pauseBlocksReads: boolean
  /** Allow reading open tabs, page DOM/text, and console/network logs. */
  allowRead: boolean
  /** Allow capturing visual screenshots of Chrome tabs. */
  allowScreenshots: boolean
  /** Allow clicking, typing, scrolling, and navigating in Chrome. */
  allowInteract: boolean
  /** Allow evaluating arbitrary JavaScript in Chrome via the Debugger API. */
  allowEvaluate: boolean
  /** Restrict agent access to localhost / 127.0.0.1 (plus any allowedDomains). */
  localhostOnly: boolean
  /** Optional allowlist of hostnames or *.domain patterns. Empty = all non-blocked sites. */
  allowedDomains: string[]
  /** Hostnames or *.domain patterns hidden from tab lists and blocked from all access. */
  blockedDomains: string[]
}

export const DEFAULT_BROWSER_POLICY: BrowserControlPolicy = {
  pauseBlocksReads: true,
  allowRead: true,
  allowScreenshots: true,
  allowInteract: true,
  allowEvaluate: false,
  localhostOnly: false,
  allowedDomains: [],
  blockedDomains: []
}

export interface BrowserBridgeStatus {
  enabled: boolean
  running: boolean
  port: number | null
  connected: boolean
  paused: boolean
  browserName: string | null
  extensionVersion: string | null
  activeTab: BrowserTabInfo | null
  tabCount: number
  policy: BrowserControlPolicy
  error: string | null
}

export interface BrowserPairingInfo {
  port: number | null
  token: string
  pairingCode: string
  extensionDir: string
}

export type BrowserExtensionAction =
  | {
      kind: 'context_file'
      sessionId: string | null
      label: string
      contextFile: ContextFileAttachment & { size: number }
    }
  | {
      kind: 'snap_image'
      sessionId: string | null
      label: string
      image: ImageAttachment
      width: number
      height: number
    }
  | {
      kind: 'send_errors'
      sessionId: string | null
      label: string
      prompt: string
    }

// ---------------------------------------------------------------- Diagnostics & logging

export type DiagnosticLogLevel = 'info' | 'warn' | 'error'

export interface RendererErrorReport {
  level?: DiagnosticLogLevel
  source: string
  message: string
  stack?: string
  componentStack?: string
}

export interface DiagnosticExportResult {
  canceled: boolean
  path?: string
  lineCount?: number
}

export interface DiagnosticsSummary {
  logDir: string
  logFile: string
  recentErrorCount: number
  reportText: string
  githubIssueUrl: string
}

// ---------------------------------------------------------------- Mobile companion bridge

export interface MobileNetworkEndpoint {
  label: string
  host: string
  kind: 'lan' | 'tailscale' | 'vpn' | 'other'
  httpUrl: string
  wsUrl: string
}

export interface MobilePairedDevice {
  id: string
  name: string
  platform: 'android' | 'ios' | 'web'
  pairedAt: string
  lastSeenAt: string
  connected: boolean
}

export interface MobilePairingPayload {
  v: 1
  service: 'dre-code'
  appVersion: string
  httpUrl: string
  wsUrl: string
  alternateUrls?: { label: string; httpUrl: string; wsUrl?: string }[]
  pairToken: string
  pairCode: string
  certSha256: string
  shortFingerprint: string
  hubName: string
  expiresAt: string
}

export interface MobileBridgeStatus {
  enabled: boolean
  running: boolean
  port: number | null
  shortFingerprint: string | null
  connectedCount: number
  endpoints: MobileNetworkEndpoint[]
  devices: MobilePairedDevice[]
  error: string | null
}

export interface MobilePairingInfo {
  running: boolean
  port: number | null
  shortFingerprint: string
  pairCode: string
  primaryHost: string
  endpoints: MobileNetworkEndpoint[]
  payload: MobilePairingPayload
  qrSvg: string
}
