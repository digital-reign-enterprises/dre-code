import { describe, expect, it } from 'vitest'
import {
  buildPortableProfileBundle,
  compareSemver,
  DEFAULT_UPDATE_URLS,
  mergeImportedProfile,
  parseUpdateManifest
} from '../../src/main/services/sync-updates'
import { DEFAULT_SETTINGS, type Settings } from '../../src/shared/types'

describe('sync-updates helpers', () => {
  it('compares semver strings accurately', () => {
    expect(compareSemver('0.3.0', '0.2.0')).toBe(1)
    expect(compareSemver('v1.0.1', '1.0.0')).toBe(1)
    expect(compareSemver('0.2.0', '0.2.0')).toBe(0)
    expect(compareSemver('0.2.0', '0.2.1')).toBe(-1)
  })

  it('parses both static JSON manifests and GitHub Releases payloads securely', () => {
    expect(DEFAULT_UPDATE_URLS).toEqual([
      'https://api.github.com/repos/digital-reign-enterprises/dre-code/releases/latest'
    ])

    const staticManifest = parseUpdateManifest(
      { version: '0.3.0', url: 'https://releases.example.com/dre-code/DRE-Code-Setup-0.3.0.exe', notes: 'New UI' },
      '0.2.0',
      1000
    )
    expect(staticManifest).toMatchObject({
      status: 'update_available',
      latestVersion: '0.3.0',
      downloadUrl: 'https://releases.example.com/dre-code/DRE-Code-Setup-0.3.0.exe',
      releaseNotes: 'New UI'
    })

    const ghRelease = parseUpdateManifest(
      { tag_name: 'v0.2.0', html_url: 'http://insecure.example.com/release', body: 'Same release' },
      '0.2.0',
      1000
    )
    expect(ghRelease).toMatchObject({
      status: 'up_to_date',
      latestVersion: '0.2.0',
      downloadUrl: null
    })

    const fullGhPayload = {
      url: 'https://api.github.com/repos/digital-reign-enterprises/dre-code/releases/487364752',
      html_url: 'https://github.com/digital-reign-enterprises/dre-code/releases/tag/v0.3.0',
      tag_name: 'v0.3.0',
      body: 'Release notes',
      assets: [
        { name: 'dre-code-chrome-extension.zip', browser_download_url: 'https://github.com/.../dre-code-chrome-extension.zip' },
        { name: 'DRE.Code.Setup.0.3.0.exe', browser_download_url: 'https://github.com/digital-reign-enterprises/dre-code/releases/download/v0.3.0/DRE.Code.Setup.0.3.0.exe' },
        { name: 'DRE.Code.Setup.0.3.0.exe.blockmap', browser_download_url: 'https://github.com/.../blockmap' },
        { name: 'DRE-Code-0.3.0-arm64.dmg', browser_download_url: 'https://github.com/digital-reign-enterprises/dre-code/releases/download/v0.3.0/DRE-Code-0.3.0-arm64.dmg' },
        { name: 'DRE-Code-0.3.0.AppImage', browser_download_url: 'https://github.com/digital-reign-enterprises/dre-code/releases/download/v0.3.0/DRE-Code-0.3.0.AppImage' },
        { name: 'dre-code_0.3.0_amd64.deb', browser_download_url: 'https://github.com/.../dre-code_0.3.0_amd64.deb' }
      ]
    }

    expect(parseUpdateManifest(fullGhPayload, '0.2.0', 1000, 'win32')?.downloadUrl).toBe(
      'https://github.com/digital-reign-enterprises/dre-code/releases/download/v0.3.0/DRE.Code.Setup.0.3.0.exe'
    )
    expect(parseUpdateManifest(fullGhPayload, '0.2.0', 1000, 'darwin')?.downloadUrl).toBe(
      'https://github.com/digital-reign-enterprises/dre-code/releases/download/v0.3.0/DRE-Code-0.3.0-arm64.dmg'
    )
    expect(parseUpdateManifest(fullGhPayload, '0.2.0', 1000, 'linux')?.downloadUrl).toBe(
      'https://github.com/digital-reign-enterprises/dre-code/releases/download/v0.3.0/DRE-Code-0.3.0.AppImage'
    )
    expect(
      parseUpdateManifest({ ...fullGhPayload, assets: [] }, '0.2.0', 1000, 'win32')?.downloadUrl
    ).toBe('https://github.com/digital-reign-enterprises/dre-code/releases/tag/v0.3.0')
  })

  it('strips secrets, env vars, headers, local paths, and permission rules when exporting a profile', () => {
    const customSettings: Settings = {
      ...DEFAULT_SETTINGS,
      accent: 'azure',
      extraEnv: { SUPER_SECRET_API_KEY: 'sk-live-secret' },
      recentProjects: ['C:\\secret-local-path'],
      permissionRules: [
        { id: 'r1', scope: 'project', target: 'C:\\repo', toolName: 'Shell', pattern: '*', label: 'All', createdAt: 1 }
      ],
      mcpServers: [
        {
          id: 'srv1',
          name: 'Local Server',
          enabled: true,
          transport: 'stdio',
          command: 'node',
          args: ['bridge.mjs'],
          env: { API_TOKEN: 'secret-token' }
        },
        {
          id: 'srv2',
          name: 'Remote Server',
          enabled: true,
          transport: 'http',
          url: 'https://mcp.example.com',
          headers: { Authorization: 'Bearer secret' }
        }
      ]
    }

    const bundle = buildPortableProfileBundle(customSettings, [
      { slug: 'my-skill', content: '# My Skill\nCheck tests' },
      { slug: '../escape', content: 'bad' }
    ])

    const json = JSON.stringify(bundle)
    expect(json).not.toContain('SUPER_SECRET_API_KEY')
    expect(json).not.toContain('sk-live-secret')
    expect(json).not.toContain('secret-local-path')
    expect(json).not.toContain('API_TOKEN')
    expect(json).not.toContain('Bearer secret')
    expect(bundle.settings.accent).toBe('azure')
    expect(bundle.settings.mcpServers).toHaveLength(2)
    expect(bundle.skills.map((s) => s.slug)).toEqual(['my-skill'])
  })

  it('merges imported profiles cleanly without dropping local prompt templates', () => {
    const localSettings: Settings = {
      ...DEFAULT_SETTINGS,
      promptTemplates: [
        ...DEFAULT_SETTINGS.promptTemplates,
        { id: 'local-only', title: 'Local Only', category: 'Dev', prompt: 'Keep me', updatedAt: 100 }
      ]
    }

    const incoming = buildPortableProfileBundle(
      {
        ...DEFAULT_SETTINGS,
        accent: 'rose',
        promptTemplates: [
          { id: 'remote-tpl', title: 'Remote Prompt', category: 'Ops', prompt: 'Run audit', updatedAt: 200 }
        ]
      },
      [
        { slug: 'good-skill', content: '# Good Skill' },
        { slug: '../../bad', content: 'blocked' }
      ]
    )

    const merged = mergeImportedProfile(localSettings, incoming)
    expect(merged.patch.accent).toBe('rose')
    const ids = (merged.patch.promptTemplates ?? []).map((t) => t.id)
    expect(ids).toContain('local-only')
    expect(ids).toContain('remote-tpl')
    expect(merged.skills.map((s) => s.slug)).toEqual(['good-skill'])
  })
})
