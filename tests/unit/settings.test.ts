import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ userData: '', encrypt: false }))

vi.mock('electron', () => ({
  app: { getPath: () => state.userData, getVersion: () => '0.2.0-test' },
  safeStorage: {
    isEncryptionAvailable: () => state.encrypt,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8')
  }
}))

import { sanitizeSettings, SettingsStore } from '../../src/main/settings'
import { DEFAULT_SETTINGS } from '../../src/shared/types'

describe('sanitizeSettings', () => {
  it('validates provider profiles, MCP configs, and workspace server ports', () => {
    const valid = sanitizeSettings(
      {
        mcpWorkspaceServerPort: 45123,
        providers: [
          {
            id: 'custom-vllm',
            name: 'Local vLLM',
            kind: 'openai-compatible',
            enabled: true,
            baseUrl: 'http://127.0.0.1:8000/v1',
            builtIn: false,
            customModels: ['Qwen/Qwen3-Coder']
          },
          {
            id: 'bad id with spaces',
            name: 'Invalid',
            kind: 'openai',
            enabled: true,
            baseUrl: 'javascript:alert(1)'
          }
        ],
        mcpServers: [
          { id: 'mem', name: 'memory', enabled: true, transport: 'stdio', command: 'npx', args: ['-y', '@mcp/memory'] },
          { id: 'bad-http', name: 'bad', enabled: true, transport: 'http', url: 'file:///etc/passwd' }
        ]
      },
      DEFAULT_SETTINGS
    )

    expect(valid.mcpWorkspaceServerPort).toBe(45123)
    expect(valid.providers.some((p) => p.id === 'custom-vllm' && p.customModels[0] === 'Qwen/Qwen3-Coder')).toBe(true)
    expect(valid.providers.some((p) => p.id.includes(' '))).toBe(false)
    expect(valid.mcpServers).toHaveLength(1)
    expect(valid.mcpServers[0].name).toBe('memory')

    // Reject privileged (< 1024) non-zero ports
    expect(sanitizeSettings({ mcpWorkspaceServerPort: 80 }, DEFAULT_SETTINGS).mcpWorkspaceServerPort).toBe(0)
  })

  it('never keeps "No approvals" as the default unless it is allowed', () => {
    const next = sanitizeSettings({ defaultPermissionMode: 'bypassPermissions', allowBypassMode: false }, DEFAULT_SETTINGS)
    expect(next.defaultPermissionMode).toBe('default')
    const allowed = sanitizeSettings({ defaultPermissionMode: 'bypassPermissions', allowBypassMode: true }, DEFAULT_SETTINGS)
    expect(allowed.defaultPermissionMode).toBe('bypassPermissions')
  })

  it('ignores unknown keys and invalid values', () => {
    const next = sanitizeSettings(
      { theme: 'neon', fontSize: 'lg', extraEnv: { 'BAD NAME': 'x' }, surprise: true },
      DEFAULT_SETTINGS
    )
    expect(next.theme).toBe(DEFAULT_SETTINGS.theme)
    expect(next.fontSize).toBe('lg')
    expect(next.extraEnv).toEqual({})
    expect('surprise' in next).toBe(false)
  })

  it('stores multiple provider API keys encrypted in the vault and reloads them', async () => {
    state.userData = mkdtempSync(join(tmpdir(), 'dre-settings-vault-'))
    state.encrypt = true
    try {
      const store = new SettingsStore()
      await store.load()
      await store.setApiKey('openai', 'sk-openai-test-123456')
      await store.setApiKey('google', 'AIzaSyTestKey123456')

      expect(store.savedApiKey('openai')).toBe('sk-openai-test-123456')
      expect(store.savedApiKey('google')).toBe('AIzaSyTestKey123456')
      expect(store.authState().source).toBe('saved_key')

      const reloaded = new SettingsStore()
      await reloaded.load()
      expect(reloaded.savedApiKey('openai')).toBe('sk-openai-test-123456')
      expect(reloaded.savedApiKey('google')).toBe('AIzaSyTestKey123456')

      await reloaded.clearApiKey('openai')
      expect(reloaded.savedApiKey('openai')).toBeNull()
      expect(reloaded.savedApiKey('google')).toBe('AIzaSyTestKey123456')
    } finally {
      state.encrypt = false
      rmSync(state.userData, { recursive: true, force: true })
    }
  })
})
