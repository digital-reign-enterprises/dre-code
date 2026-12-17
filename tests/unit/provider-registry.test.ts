import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const tempDirs: string[] = []

vi.mock('electron', () => ({
  app: {
    getPath: () => {
      const dir = mkdtempSync(join(tmpdir(), 'dre-provider-test-'))
      tempDirs.push(dir)
      return dir
    }
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8')
  }
}))

import { ProviderRegistry } from '../../src/main/providers/provider-registry'
import { SettingsStore } from '../../src/main/settings'

afterEach(() => {
  delete process.env.ANTHROPIC_API_KEY
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('ProviderRegistry', () => {
  it('lists flagship Claude 5.5 / Fable 5.2, GPT-6, Gemini 4, and OpenRouter models', async () => {
    const store = new SettingsStore()
    await store.load()
    const registry = new ProviderRegistry(store)
    const models = await registry.listModels(false)
    const ids = models.map((m) => m.value)

    expect(ids).toContain('anthropic:claude-sonnet-5-5')
    expect(ids).toContain('anthropic:claude-opus-5-5')
    expect(ids).toContain('anthropic:claude-haiku-5-5')
    expect(ids).toContain('anthropic:claude-fable-5-2')
    expect(ids).toContain('openai:gpt-6.3-astra')
    expect(ids).toContain('openai:gpt-6.2-sol')
    expect(ids).toContain('google:gemini-4-carbon')
    expect(ids).toContain('google:gemini-4-neon')
    expect(ids).toContain('openrouter:anthropic/claude-sonnet-5.5')
  })

  it('resolves short aliases sonnet, opus, haiku, and fable to 5.5 / 5.2 models', async () => {
    process.env.ANTHROPIC_API_KEY = 'mock-anthropic-test-key'
    const store = new SettingsStore()
    await store.load()
    const registry = new ProviderRegistry(store)

    expect((await registry.resolveModel('sonnet', null, false)).info.modelId).toBe('claude-sonnet-5-5')
    expect((await registry.resolveModel('opus', null, false)).info.modelId).toBe('claude-opus-5-5')
    expect((await registry.resolveModel('haiku', null, false)).info.modelId).toBe('claude-haiku-5-5')
    expect((await registry.resolveModel('fable', null, false)).info.modelId).toBe('claude-fable-5-2')
  })
})
