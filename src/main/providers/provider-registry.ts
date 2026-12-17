// Multi-provider model catalog, local server auto-discovery (Ollama / LM Studio),
// and Vercel AI SDK LanguageModel instantiation.

import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogle } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModel } from 'ai'
import type { EffortLevel, ModelInfo, ProviderKind, ProviderProfile } from '@shared/types'
import type { SettingsStore } from '../settings'

interface StaticModelDef {
  modelId: string
  displayName: string
  contextWindow: number
  supportsImages: boolean
  supportsReasoning: boolean
  /** Approximate USD per 1M input / output tokens for local cost telemetry. */
  inputPerMillionUsd: number
  outputPerMillionUsd: number
}

const BUILTIN_CATALOGS: Record<Exclude<ProviderKind, 'ollama' | 'lmstudio' | 'openai-compatible'>, StaticModelDef[]> = {
  anthropic: [
    {
      modelId: 'claude-sonnet-5-5',
      displayName: 'Claude Sonnet 5.5',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 2,
      outputPerMillionUsd: 10
    },
    {
      modelId: 'claude-opus-5-5',
      displayName: 'Claude Opus 5.5',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 4,
      outputPerMillionUsd: 20
    },
    {
      modelId: 'claude-haiku-5-5',
      displayName: 'Claude Haiku 5.5',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 0.1,
      outputPerMillionUsd: 0.5
    },
    {
      modelId: 'claude-fable-5-2',
      displayName: 'Claude Fable 5.2',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 8,
      outputPerMillionUsd: 40
    },
    {
      modelId: 'claude-sonnet-4-6',
      displayName: 'Claude Sonnet 4.6',
      contextWindow: 200_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 3,
      outputPerMillionUsd: 15
    },
    {
      modelId: 'claude-opus-4-6',
      displayName: 'Claude Opus 4.6',
      contextWindow: 200_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 15,
      outputPerMillionUsd: 75
    },
    {
      modelId: 'claude-haiku-4-5',
      displayName: 'Claude Haiku 4.5',
      contextWindow: 200_000,
      supportsImages: true,
      supportsReasoning: false,
      inputPerMillionUsd: 0.8,
      outputPerMillionUsd: 4
    }
  ],
  openai: [
    {
      modelId: 'gpt-6.3-astra',
      displayName: 'GPT-6.3 Astra',
      contextWindow: 1_050_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 8,
      outputPerMillionUsd: 40
    },
    {
      modelId: 'gpt-6.2-sol',
      displayName: 'GPT-6.2 Sol',
      contextWindow: 1_050_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 2,
      outputPerMillionUsd: 10
    },
    {
      modelId: 'gpt-6.1-terra',
      displayName: 'GPT-6.1 Terra',
      contextWindow: 1_050_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 1,
      outputPerMillionUsd: 5
    },
    {
      modelId: 'gpt-6-luna',
      displayName: 'GPT-6 Luna',
      contextWindow: 400_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 0.25,
      outputPerMillionUsd: 1.5
    },
    {
      modelId: 'gpt-5',
      displayName: 'GPT-5',
      contextWindow: 400_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 1.25,
      outputPerMillionUsd: 10
    },
    {
      modelId: 'gpt-5-mini',
      displayName: 'GPT-5 Mini',
      contextWindow: 400_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 0.25,
      outputPerMillionUsd: 2
    },
    {
      modelId: 'o3',
      displayName: 'OpenAI o3',
      contextWindow: 200_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 2,
      outputPerMillionUsd: 8
    },
    {
      modelId: 'gpt-4.1',
      displayName: 'GPT-4.1',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: false,
      inputPerMillionUsd: 2,
      outputPerMillionUsd: 8
    }
  ],
  google: [
    {
      modelId: 'gemini-4-carbon',
      displayName: 'Gemini 4 Carbon',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 4,
      outputPerMillionUsd: 20
    },
    {
      modelId: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 3,
      outputPerMillionUsd: 15
    },
    {
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 1.5,
      outputPerMillionUsd: 7.5
    },
    {
      modelId: 'gemini-4-argon',
      displayName: 'Gemini 4 Argon',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 4,
      outputPerMillionUsd: 20
    },
    {
      modelId: 'gemini-3.8-flash',
      displayName: 'Gemini 3.8 Flash',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 0.5,
      outputPerMillionUsd: 3
    },
    {
      modelId: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 1.25,
      outputPerMillionUsd: 10
    },
    {
      modelId: 'gemini-2.5-flash',
      displayName: 'Gemini 2.5 Flash',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 0.15,
      outputPerMillionUsd: 0.6
    }
  ],
  openrouter: [
    {
      modelId: 'anthropic/claude-sonnet-5.5',
      displayName: 'Claude Sonnet 5.5 (OpenRouter)',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 2,
      outputPerMillionUsd: 10
    },
    {
      modelId: 'anthropic/claude-opus-5.5',
      displayName: 'Claude Opus 5.5 (OpenRouter)',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 4,
      outputPerMillionUsd: 20
    },
    {
      modelId: 'anthropic/claude-haiku-5.5',
      displayName: 'Claude Haiku 5.5 (OpenRouter)',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 0.1,
      outputPerMillionUsd: 0.5
    },
    {
      modelId: 'openai/gpt-6.3-astra',
      displayName: 'GPT-6.3 Astra (OpenRouter)',
      contextWindow: 1_050_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 8,
      outputPerMillionUsd: 40
    },
    {
      modelId: 'openai/gpt-6.2-sol',
      displayName: 'GPT-6.2 Sol (OpenRouter)',
      contextWindow: 1_050_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 2,
      outputPerMillionUsd: 10
    },
    {
      modelId: 'google/gemini-4-neon',
      displayName: 'Gemini 4 Neon (OpenRouter)',
      contextWindow: 1_000_000,
      supportsImages: true,
      supportsReasoning: true,
      inputPerMillionUsd: 3,
      outputPerMillionUsd: 15
    },
    {
      modelId: 'deepseek/deepseek-r1',
      displayName: 'DeepSeek R1 (OpenRouter)',
      contextWindow: 128_000,
      supportsImages: false,
      supportsReasoning: true,
      inputPerMillionUsd: 0.55,
      outputPerMillionUsd: 2.19
    },
    {
      modelId: 'qwen/qwen3-coder',
      displayName: 'Qwen3 Coder (OpenRouter)',
      contextWindow: 128_000,
      supportsImages: false,
      supportsReasoning: true,
      inputPerMillionUsd: 0.3,
      outputPerMillionUsd: 1.2
    }
  ]
}

function normalizeAnthropicBaseUrl(url: string): string {
  const trimmed = url.replace(/\/+$/, '')
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`
}

export interface ResolvedModelTarget {
  model: LanguageModel
  info: ModelInfo
  profile: ProviderProfile
  keySource: string
  providerOptions: Record<string, Record<string, unknown>>
  estimateCostUsd(inputTokens: number, outputTokens: number): number
}

const CLOUD_DISCOVERY_TTL_MS = 5 * 60_000
const OPENAI_NON_CHAT_RE = /embed|whisper|tts|dall-e|moderation|realtime|audio|sora|transcribe|babbage|davinci|omni-moderation|image/i
const GOOGLE_NON_CHAT_RE = /embed|imagen|veo|tts|transcribe|live|image|genie|aqa|robotics/i

export class ProviderRegistry {
  private discoveredLocal = new Map<string, ModelInfo[]>()
  private discoveredCloud = new Map<string, ModelInfo[]>()
  private lastProbeAt = 0
  private lastCloudProbeAt = 0
  private probing: Promise<void> | null = null
  private cloudProbing: Promise<void> | null = null

  constructor(private readonly settings: SettingsStore) {}

  async listModels(forceRefresh = false): Promise<ModelInfo[]> {
    const now = Date.now()
    const tasks: Promise<void>[] = []
    if (forceRefresh || now - this.lastProbeAt > 15_000) {
      tasks.push(this.probeLocalServers())
    }
    if (forceRefresh || now - this.lastCloudProbeAt > CLOUD_DISCOVERY_TTL_MS) {
      tasks.push(this.probeCloudProviders())
    }
    if (tasks.length > 0) await Promise.all(tasks)
    return this.collectModels()
  }

  private collectModels(): ModelInfo[] {
    const out: ModelInfo[] = []
    for (const profile of this.settings.get().providers) {
      if (!profile.enabled) continue
      const seen = new Set<string>()
      const push = (info: ModelInfo): void => {
        if (seen.has(info.modelId)) return
        seen.add(info.modelId)
        out.push(info)
      }

      if (profile.kind === 'ollama' || profile.kind === 'lmstudio') {
        for (const found of this.discoveredLocal.get(profile.id) ?? []) push(found)
      } else if (profile.kind in BUILTIN_CATALOGS) {
        const defs = BUILTIN_CATALOGS[profile.kind as keyof typeof BUILTIN_CATALOGS]
        for (const def of defs) {
          push({
            value: `${profile.id}:${def.modelId}`,
            providerId: profile.id,
            providerName: profile.name,
            modelId: def.modelId,
            displayName: def.displayName,
            contextWindow: def.contextWindow,
            supportsImages: def.supportsImages,
            supportsReasoning: def.supportsReasoning
          })
        }
      }

      if (profile.kind !== 'ollama' && profile.kind !== 'lmstudio') {
        for (const found of this.discoveredCloud.get(profile.id) ?? []) push(found)
      }

      for (const custom of profile.customModels) {
        push({
          value: `${profile.id}:${custom}`,
          providerId: profile.id,
          providerName: profile.name,
          modelId: custom,
          displayName: `${custom} (${profile.name})`,
          contextWindow: 128_000,
          supportsImages: true,
          supportsReasoning: true
        })
      }
    }
    return out
  }

  private async probeCloudProviders(): Promise<void> {
    if (process.env.DRE_CODE_MOCK === '1' || process.env.VITEST === 'true') return
    if (this.cloudProbing) return this.cloudProbing
    this.cloudProbing = (async () => {
      this.lastCloudProbeAt = Date.now()
      const env = { ...process.env, ...this.settings.get().extraEnv }
      const profiles = this.settings
        .get()
        .providers.filter(
          (p) =>
            p.enabled &&
            (p.kind === 'anthropic' || p.kind === 'openai' || p.kind === 'google' || p.kind === 'openai-compatible')
        )

      await Promise.all(
        profiles.map(async (profile) => {
          const key = this.settings.effectiveApiKey(profile).key
          if (!key) {
            this.discoveredCloud.delete(profile.id)
            return
          }
          try {
            if (profile.kind === 'anthropic') {
              const base = normalizeAnthropicBaseUrl(profile.baseUrl ?? env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com')
              const res = await fetch(`${base}/models?limit=50`, {
                headers: {
                  'x-api-key': key,
                  'anthropic-version': '2023-06-01'
                },
                signal: AbortSignal.timeout(2_500)
              })
              if (!res.ok) return
              const json = (await res.json()) as { data?: { id?: string; display_name?: string }[] }
              const models: ModelInfo[] = (json.data ?? [])
                .filter((m): m is { id: string; display_name?: string } => typeof m.id === 'string' && m.id.trim().length > 0)
                .slice(0, 25)
                .map((m) => ({
                  value: `${profile.id}:${m.id}`,
                  providerId: profile.id,
                  providerName: profile.name,
                  modelId: m.id,
                  displayName: m.display_name?.trim() || m.id,
                  contextWindow: 200_000,
                  supportsImages: true,
                  supportsReasoning: true
                }))
              this.discoveredCloud.set(profile.id, models)
            } else if (profile.kind === 'openai' || profile.kind === 'openai-compatible') {
              const defaultBase = profile.kind === 'openai' ? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1' : 'http://127.0.0.1:8000/v1'
              const base = (profile.baseUrl ?? defaultBase).replace(/\/+$/, '')
              const res = await fetch(`${base}/models`, {
                headers: { Authorization: `Bearer ${key}` },
                signal: AbortSignal.timeout(2_500)
              })
              if (!res.ok) return
              const json = (await res.json()) as { data?: { id?: string }[] }
              const models: ModelInfo[] = (json.data ?? [])
                .map((m) => m.id?.trim())
                .filter((id): id is string => !!id && !OPENAI_NON_CHAT_RE.test(id))
                .slice(0, 25)
                .map((id) => ({
                  value: `${profile.id}:${id}`,
                  providerId: profile.id,
                  providerName: profile.name,
                  modelId: id,
                  displayName: `${id} (${profile.name})`,
                  contextWindow: 128_000,
                  supportsImages: true,
                  supportsReasoning: true
                }))
              this.discoveredCloud.set(profile.id, models)
            } else if (profile.kind === 'google') {
              const base = (profile.baseUrl ?? env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '')
              const res = await fetch(`${base}/models?pageSize=50`, {
                headers: { 'x-goog-api-key': key },
                signal: AbortSignal.timeout(2_500)
              })
              if (!res.ok) return
              const json = (await res.json()) as {
                models?: {
                  name?: string
                  displayName?: string
                  inputTokenLimit?: number
                  supportedGenerationMethods?: string[]
                }[]
              }
              const models: ModelInfo[] = (json.models ?? [])
                .filter((m) => {
                  const id = m.name?.replace(/^models\//, '') ?? ''
                  if (!id || GOOGLE_NON_CHAT_RE.test(id)) return false
                  return Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent')
                })
                .slice(0, 25)
                .map((m) => {
                  const id = m.name!.replace(/^models\//, '')
                  return {
                    value: `${profile.id}:${id}`,
                    providerId: profile.id,
                    providerName: profile.name,
                    modelId: id,
                    displayName: m.displayName?.trim() || id,
                    contextWindow: typeof m.inputTokenLimit === 'number' && m.inputTokenLimit >= 4096 ? m.inputTokenLimit : 1_000_000,
                    supportsImages: true,
                    supportsReasoning: true
                  }
                })
              this.discoveredCloud.set(profile.id, models)
            }
          } catch {
            // Keep static catalog intact when offline or unreachable.
          }
        })
      )
    })().finally(() => {
      this.cloudProbing = null
    })
    return this.cloudProbing
  }

  private async probeLocalServers(): Promise<void> {
    if (this.probing) return this.probing
    this.probing = (async () => {
      this.lastProbeAt = Date.now()
      const reachable: string[] = []
      const profiles = this.settings.get().providers.filter((p) => p.enabled && (p.kind === 'ollama' || p.kind === 'lmstudio'))

      await Promise.all(
        profiles.map(async (profile) => {
          try {
            if (profile.kind === 'ollama') {
              const base = (profile.baseUrl ?? 'http://127.0.0.1:11434/v1').replace(/\/v1\/?$/, '').replace(/\/+$/, '')
              const [tagsRes, psRes] = await Promise.all([
                fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(900) }),
                fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(900) }).catch(() => null)
              ])
              if (!tagsRes.ok) {
                this.discoveredLocal.delete(profile.id)
                return
              }
              const loadedCtx = new Map<string, number>()
              if (psRes?.ok) {
                const psJson = (await psRes.json().catch(() => ({}))) as {
                  models?: { name?: string; context_length?: number }[]
                }
                for (const m of psJson.models ?? []) {
                  if (m.name && typeof m.context_length === 'number' && m.context_length >= 1024) {
                    loadedCtx.set(m.name.trim(), m.context_length)
                  }
                }
              }
              const json = (await tagsRes.json()) as { models?: { name?: string }[] }
              const models: ModelInfo[] = (json.models ?? [])
                .map((m) => m.name?.trim())
                .filter((name): name is string => !!name)
                .map((modelId) => ({
                  value: `${profile.id}:${modelId}`,
                  providerId: profile.id,
                  providerName: profile.name,
                  modelId,
                  displayName: `${modelId} (Ollama)`,
                  // Ollama defaults to 4096-8192 unless increased; prefer live `/api/ps` context_length when loaded.
                  contextWindow: loadedCtx.get(modelId) ?? 8_192,
                  supportsImages: /vl|vision|llava|gemma-?[34]/i.test(modelId),
                  supportsReasoning: /r1|qwq|think|gemma-?4/i.test(modelId)
                }))
              this.discoveredLocal.set(profile.id, models)
              if (models.length > 0) reachable.push(profile.id)
            } else if (profile.kind === 'lmstudio') {
              const v1Base = (profile.baseUrl ?? 'http://127.0.0.1:1234/v1').replace(/\/+$/, '')
              const rootBase = v1Base.replace(/\/v1$/i, '')
              const [v1Res, v0Res] = await Promise.all([
                fetch(`${v1Base}/models`, { signal: AbortSignal.timeout(900) }),
                fetch(`${rootBase}/api/v0/models`, { signal: AbortSignal.timeout(900) }).catch(() => null)
              ])
              if (!v1Res.ok) {
                this.discoveredLocal.delete(profile.id)
                return
              }
              const lmsMeta = new Map<string, { ctx: number; vision: boolean }>()
              if (v0Res?.ok) {
                const v0Json = (await v0Res.json().catch(() => ({}))) as {
                  data?: {
                    id?: string
                    loaded_context_length?: number
                    max_context_length?: number
                    type?: string
                    capabilities?: string[]
                  }[]
                }
                for (const entry of v0Json.data ?? []) {
                  if (!entry.id) continue
                  const ctx =
                    typeof entry.loaded_context_length === 'number' && entry.loaded_context_length >= 1024
                      ? entry.loaded_context_length
                      : 8_192
                  const vision =
                    entry.type === 'vlm' ||
                    (Array.isArray(entry.capabilities) && entry.capabilities.includes('vision')) ||
                    /vl|vision|gemma-?[34]/i.test(entry.id)
                  lmsMeta.set(entry.id.trim(), { ctx, vision })
                }
              }
              const json = (await v1Res.json()) as { data?: { id?: string }[] }
              const models: ModelInfo[] = (json.data ?? [])
                .map((m) => m.id?.trim())
                .filter((id): id is string => !!id && !/embed/i.test(id))
                .map((modelId) => {
                  const meta = lmsMeta.get(modelId)
                  return {
                    value: `${profile.id}:${modelId}`,
                    providerId: profile.id,
                    providerName: profile.name,
                    modelId,
                    displayName: `${modelId} (LM Studio)`,
                    // LM Studio defaults loaded n_ctx to 4096-8192 unless raised by the user; read exact loaded_context_length!
                    contextWindow: meta?.ctx ?? 8_192,
                    supportsImages: meta?.vision ?? /vl|vision|gemma-?[34]/i.test(modelId),
                    supportsReasoning: /r1|qwq|think|gemma-?4/i.test(modelId)
                  }
                })
              this.discoveredLocal.set(profile.id, models)
              if (models.length > 0) reachable.push(profile.id)
            }
          } catch {
            this.discoveredLocal.delete(profile.id)
          }
        })
      )
      this.settings.setReachableLocalProviders(reachable)
    })().finally(() => {
      this.probing = null
    })
    return this.probing
  }

  /**
   * Resolves a user's model selection (`providerId:modelId`, bare `modelId`, or `null` for default)
   * into an instantiated Vercel AI SDK `LanguageModel` with credentials and provider options.
   */
  async resolveModel(
    requestedModel: string | null,
    effort: EffortLevel | null,
    showThinking: boolean
  ): Promise<ResolvedModelTarget> {
    const allModels = await this.listModels()
    const profiles = this.settings.get().providers.filter((p) => p.enabled)
    const env = { ...process.env, ...this.settings.get().extraEnv }

    let chosenProfile: ProviderProfile | undefined
    let chosenModelId = ''

    const effectiveRequest = requestedModel?.trim() || this.settings.get().defaultModel?.trim() || null
    if (effectiveRequest) {
      const colon = effectiveRequest.indexOf(':')
      if (colon > 0) {
        const pid = effectiveRequest.slice(0, colon)
        const mid = effectiveRequest.slice(colon + 1)
        const candidate = profiles.find((p) => p.id === pid)
        if (candidate && mid) {
          chosenProfile = candidate
          chosenModelId = mid
        }
      }
      if (!chosenProfile) {
        const match = allModels.find(
          (m) => m.value === effectiveRequest || m.modelId === effectiveRequest
        )
        if (match) {
          chosenProfile = profiles.find((p) => p.id === match.providerId)
          chosenModelId = match.modelId
        }
      }
      // Handle short aliases like "sonnet" / "opus" / "haiku" / "fable"
      if (!chosenProfile) {
        const aliasMap: Record<string, { pid: string; mid: string }> = {
          sonnet: { pid: 'anthropic', mid: 'claude-sonnet-5-5' },
          opus: { pid: 'anthropic', mid: 'claude-opus-5-5' },
          haiku: { pid: 'anthropic', mid: 'claude-haiku-5-5' },
          fable: { pid: 'anthropic', mid: 'claude-fable-5-2' }
        }
        const alias = aliasMap[effectiveRequest.toLowerCase()]
        if (alias) {
          chosenProfile = profiles.find((p) => p.id === alias.pid)
          chosenModelId = alias.mid
        }
      }
    }

    // Default to the first ready provider's primary model.
    if (!chosenProfile) {
      for (const profile of profiles) {
        const keyInfo = this.settings.effectiveApiKey(profile)
        if (!keyInfo.key) continue
        const firstModel = allModels.find((m) => m.providerId === profile.id)
        if (firstModel) {
          chosenProfile = profile
          chosenModelId = firstModel.modelId
          break
        }
      }
    }

    if (!chosenProfile || !chosenModelId) {
      throw new Error('No ready AI provider or model is configured. Add an API key in Settings > Providers (or start Ollama locally).')
    }

    const keyInfo = this.settings.effectiveApiKey(chosenProfile)
    if (!keyInfo.key) {
      throw new Error(`No API key is configured for ${chosenProfile.name}. Add one in Settings > Providers.`)
    }

    const info: ModelInfo = allModels.find((m) => m.providerId === chosenProfile!.id && m.modelId === chosenModelId) ?? {
      value: `${chosenProfile.id}:${chosenModelId}`,
      providerId: chosenProfile.id,
      providerName: chosenProfile.name,
      modelId: chosenModelId,
      displayName: chosenModelId,
      contextWindow: 128_000,
      supportsImages: true,
      supportsReasoning: true
    }

    const staticDef =
      chosenProfile.kind in BUILTIN_CATALOGS
        ? BUILTIN_CATALOGS[chosenProfile.kind as keyof typeof BUILTIN_CATALOGS].find((d) => d.modelId === chosenModelId)
        : undefined

    const model = this.instantiateSdkModel(chosenProfile, chosenModelId, keyInfo.key, env)
    const providerOptions = this.buildProviderOptions(chosenProfile, info, effort, showThinking)
    const keySource =
      keyInfo.source === 'saved_key'
        ? `${chosenProfile.name} (OS keystore)`
        : keyInfo.source === 'env_key'
          ? (keyInfo.envVar ?? 'environment')
          : 'local'

    return {
      model,
      info,
      profile: chosenProfile,
      keySource,
      providerOptions,
      estimateCostUsd: (inputTokens, outputTokens) => {
        if (!staticDef) return 0
        return (inputTokens / 1_000_000) * staticDef.inputPerMillionUsd + (outputTokens / 1_000_000) * staticDef.outputPerMillionUsd
      }
    }
  }

  private instantiateSdkModel(
    profile: ProviderProfile,
    modelId: string,
    apiKey: string,
    env: Record<string, string | undefined>
  ): LanguageModel {
    switch (profile.kind) {
      case 'anthropic': {
        const rawBase = profile.baseUrl ?? env.ANTHROPIC_BASE_URL ?? null
        const provider = createAnthropic({
          apiKey,
          ...(rawBase ? { baseURL: normalizeAnthropicBaseUrl(rawBase) } : {})
        })
        return provider(modelId)
      }
      case 'openai': {
        const rawBase = profile.baseUrl ?? env.OPENAI_BASE_URL ?? null
        const provider = createOpenAI({
          apiKey,
          ...(rawBase ? { baseURL: rawBase.replace(/\/+$/, '') } : {})
        })
        return rawBase ? provider.chat(modelId) : provider(modelId)
      }
      case 'google': {
        const rawBase = profile.baseUrl ?? env.GEMINI_BASE_URL ?? null
        const provider = createGoogle({
          apiKey,
          ...(rawBase ? { baseURL: rawBase.replace(/\/+$/, '') } : {})
        })
        return provider(modelId)
      }
      case 'openrouter': {
        const baseURL = (profile.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '')
        const compat = createOpenAICompatible({
          name: 'openrouter',
          apiKey,
          baseURL,
          includeUsage: true,
          headers: {
            'HTTP-Referer': 'https://github.com/digital-reign-enterprises/dre-code',
            'X-Title': 'DRE Code'
          }
        })
        return compat.chatModel(modelId)
      }
      case 'ollama':
      case 'lmstudio':
      case 'openai-compatible': {
        const defaultUrl =
          profile.kind === 'ollama'
            ? 'http://127.0.0.1:11434/v1'
            : profile.kind === 'lmstudio'
              ? 'http://127.0.0.1:1234/v1'
              : 'http://127.0.0.1:8000/v1'
        const compat = createOpenAICompatible({
          name: profile.id,
          apiKey,
          baseURL: (profile.baseUrl ?? defaultUrl).replace(/\/+$/, ''),
          includeUsage: true
        })
        return compat.chatModel(modelId)
      }
    }
  }

  private buildProviderOptions(
    profile: ProviderProfile,
    info: ModelInfo,
    effort: EffortLevel | null,
    showThinking: boolean
  ): Record<string, Record<string, unknown>> {
    if (profile.kind === 'ollama') {
      const ctxOverride = this.settings.get().contextWindowOverride
      if (typeof ctxOverride === 'number' && ctxOverride >= 2048) {
        return {
          [profile.id]: {
            options: { num_ctx: ctxOverride }
          }
        }
      }
    }
    if (!info.supportsReasoning || !showThinking || !effort) return {}
    const budgetByEffort: Record<EffortLevel, number> = {
      low: 2048,
      medium: 6000,
      high: 12000,
      xhigh: 20000,
      max: 32000
    }
    if (profile.kind === 'anthropic') {
      return {
        anthropic: {
          thinking: { type: 'enabled', budgetTokens: budgetByEffort[effort] }
        }
      }
    }
    if (profile.kind === 'openai') {
      const mapEffort: Record<EffortLevel, string> = {
        low: 'low',
        medium: 'medium',
        high: 'high',
        xhigh: 'high',
        max: 'high'
      }
      return {
        openai: {
          reasoningEffort: mapEffort[effort],
          reasoningSummary: 'auto'
        }
      }
    }
    if (profile.kind === 'google') {
      return {
        google: {
          thinkingConfig: {
            thinkingBudget: Math.min(24_576, budgetByEffort[effort]),
            includeThoughts: true
          }
        }
      }
    }
    return {}
  }
}
