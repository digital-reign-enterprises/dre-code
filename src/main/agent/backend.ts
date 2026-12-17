// The seam between the session manager and whatever runs the agent.
// Two implementations exist: the native multi-provider engine (`native-backend.ts`)
// and a scripted demo engine (`mock-backend.ts`) used for previews and automated tests.

import type {
  AgentMessage,
  AgentPromptMessage,
  EffortLevel,
  ModelInfo,
  PermissionMode,
  PermissionSuggestion,
  Settings,
  SlashCommand
} from '@shared/types'
import type { LogEntry } from '@shared/types'

export interface PermissionAsk {
  signal: AbortSignal
  toolUseID: string
  requestId?: string
  title?: string
  displayName?: string
  description?: string
  decisionReason?: string
  blockedPath?: string
  actor?: string
  suggestions?: PermissionSuggestion[]
  suppressAlwaysAllowRule?: boolean
  defaultToNo?: boolean
  agentID?: string
}

export type PermissionBackendResult =
  | {
      behavior: 'allow'
      scope: 'once' | 'session' | 'project' | 'always'
      updatedInput?: Record<string, unknown>
      setMode?: PermissionMode
      toolUseID?: string
    }
  | {
      behavior: 'deny'
      message: string
      interrupt?: boolean
      toolUseID?: string
    }

export interface BackendCallbacks {
  onMessage(message: AgentMessage): void
  onPermission(toolName: string, input: Record<string, unknown>, ask: PermissionAsk): Promise<PermissionBackendResult>
  /** The engine ended. `error` is null on a clean exit. */
  onClosed(error: Error | null): void
  onStderr(text: string): void
}

export interface BackendStartOptions {
  sessionId: string
  cwd: string
  projectRoot: string
  /** Live list of additional workspace folders attached to this session. */
  getAdditionalDirs?: () => string[]
  /** Live session title metadata so new projects in shared folders can infer a clean folder name. */
  getSessionTitle?: () => { title: string; isCustom: boolean }
  /** Existing session log entries, used by the native engine to reconstruct conversation context. */
  history: readonly LogEntry[]
  /** Engine session id to continue, if this session has run before. */
  resume: string | null
  model: string | null
  effort: EffortLevel | null
  permissionMode: PermissionMode
  settings: Settings
  /** Live settings accessor so toggles like Web Search take effect immediately mid-session. */
  getSettings?: () => Settings
  /** Optional checkpoint hooks called before a tool mutates workspace files or runs a shell command. */
  onBeforeFileMutate?: (absPath: string, kind: 'file' | 'dir') => Promise<void>
  onShellActivity?: () => Promise<void>
  callbacks: BackendCallbacks
}

export type EngineCredential = 'api_key' | 'provider' | 'local' | 'unknown'

export interface BackendDescription {
  models: ModelInfo[]
  commands: SlashCommand[]
  credential: EngineCredential
}

export interface AgentBackend {
  send(message: AgentPromptMessage): void
  interrupt(): Promise<void>
  setPermissionMode(mode: PermissionMode): Promise<void>
  setModel(model: string | null): Promise<void>
  /** Asks the backend about available models and slash commands without calling an LLM. */
  describe(): Promise<BackendDescription>
  close(): void
}

export type BackendFactory = (options: BackendStartOptions) => AgentBackend
