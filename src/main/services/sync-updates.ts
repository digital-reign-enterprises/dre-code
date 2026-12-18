import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { McpClientServerConfig, PromptTemplate, Settings, UpdateCheckResult } from '@shared/types'
import { sanitizeSettings } from '../settings'

const SAFE_SKILL_SLUG_RE = /^[A-Za-z0-9._-]{1,64}$/
const MAX_SKILL_BYTES = 64 * 1024
const MAX_SKILLS = 50

export const DEFAULT_UPDATE_URLS: readonly string[] = [
  'https://api.github.com/repos/digital-reign-enterprises/dre-code/releases/latest'
]

export interface PortableSkill {
  slug: string
  content: string
}

export interface PortableProfileBundle {
  version: 1
  app: 'dre-code'
  exportedAt: number
  settings: Partial<Settings>
  skills: PortableSkill[]
}

export function compareSemver(a: string, b: string): number {
  const parse = (raw: string): [number, number, number] => {
    const clean = raw.trim().replace(/^v/i, '').split('-')[0] ?? '0.0.0'
    const parts = clean.split('.').map((n) => Number.parseInt(n, 10))
    return [Number.isFinite(parts[0]) ? parts[0] : 0, Number.isFinite(parts[1]) ? parts[1] : 0, Number.isFinite(parts[2]) ? parts[2] : 0]
  }
  const [a0, a1, a2] = parse(a)
  const [b0, b1, b2] = parse(b)
  if (a0 !== b0) return a0 > b0 ? 1 : -1
  if (a1 !== b1) return a1 > b1 ? 1 : -1
  if (a2 !== b2) return a2 > b2 ? 1 : -1
  return 0
}

function safeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
}

export function pickAssetDownloadUrl(
  rawAssets: unknown,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (!Array.isArray(rawAssets)) return null
  const assets = rawAssets
    .filter((a): a is { name?: unknown; browser_download_url?: unknown } => !!a && typeof a === 'object')
    .map((a) => ({
      name: typeof a.name === 'string' ? a.name.trim() : '',
      url: safeHttpsUrl(a.browser_download_url)
    }))
    .filter((a): a is { name: string; url: string } => a.name.length > 0 && a.url !== null)

  if (assets.length === 0) return null

  const findMatch = (re: RegExp, exclude?: RegExp): string | null =>
    assets.find((a) => re.test(a.name) && (!exclude || !exclude.test(a.name)))?.url ?? null

  if (platform === 'win32') {
    return findMatch(/\.exe$/i, /blockmap/i)
  }
  if (platform === 'darwin') {
    return findMatch(/\.dmg$/i) ?? findMatch(/-mac\.zip$/i) ?? findMatch(/\.zip$/i, /chrome-extension/i)
  }
  if (platform === 'linux') {
    return findMatch(/\.AppImage$/i) ?? findMatch(/\.deb$/i)
  }
  return null
}

export function parseUpdateManifest(
  raw: unknown,
  currentVersion: string,
  checkedAt = Date.now(),
  platform: NodeJS.Platform = process.platform
): UpdateCheckResult | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>

  // Supports both static JSON manifests ({ version, url, notes }) and GitHub Releases API ({ tag_name, html_url, assets, body })
  const rawVer = typeof obj.version === 'string' ? obj.version : typeof obj.tag_name === 'string' ? obj.tag_name : ''
  const latestVersion = rawVer.trim().replace(/^v/i, '')
  if (!latestVersion || !/^\d+\.\d+\.\d+/.test(latestVersion)) return null

  // Prefer the OS-matching binary asset, then human-readable html_url (never open api.github.com JSON in browser).
  const downloadUrl =
    pickAssetDownloadUrl(obj.assets, platform) ??
    safeHttpsUrl(obj.html_url) ??
    safeHttpsUrl(obj.downloadUrl) ??
    safeHttpsUrl(obj.url)
  const rawNotes = typeof obj.notes === 'string' ? obj.notes : typeof obj.body === 'string' ? obj.body : ''
  const releaseNotes = rawNotes.trim() ? rawNotes.trim().slice(0, 1200) : null

  const cmp = compareSemver(latestVersion, currentVersion)
  if (cmp > 0) {
    return {
      status: 'update_available',
      currentVersion,
      latestVersion,
      downloadUrl,
      releaseNotes,
      checkedAt,
      detail: `DRE Code v${latestVersion} is available (currently v${currentVersion}).`
    }
  }
  return {
    status: 'up_to_date',
    currentVersion,
    latestVersion,
    downloadUrl,
    releaseNotes,
    checkedAt,
    detail: `You are running the latest version (v${currentVersion}).`
  }
}

export async function checkForUpdates(
  currentVersion: string,
  urls: readonly string[] = DEFAULT_UPDATE_URLS
): Promise<UpdateCheckResult> {
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': `DRE-Code/${currentVersion}`
        },
        signal: AbortSignal.timeout(6000)
      })
      if (!res.ok) continue
      const json: unknown = await res.json()
      const parsed = parseUpdateManifest(json, currentVersion)
      if (parsed) return parsed
    } catch {
      // Try next feed URL
    }
  }
  return {
    status: 'unavailable',
    currentVersion,
    latestVersion: null,
    downloadUrl: null,
    releaseNotes: null,
    checkedAt: Date.now(),
    detail: 'No published update feed reachable yet (offline or no release published).'
  }
}

function stripMcpSecrets(servers: readonly McpClientServerConfig[]): McpClientServerConfig[] {
  return servers.map((srv) => {
    const copy: McpClientServerConfig = {
      id: srv.id,
      name: srv.name,
      enabled: srv.enabled,
      transport: srv.transport
    }
    if (srv.transport === 'stdio') {
      if (srv.command) copy.command = srv.command
      if (srv.args) copy.args = [...srv.args]
    } else if (srv.url) {
      copy.url = srv.url
    }
    return copy
  })
}

export function buildPortableProfileBundle(
  settings: Settings,
  skills: readonly PortableSkill[],
  exportedAt = Date.now()
): PortableProfileBundle {
  // Never export secrets, env vars, local machine folder history, or permission rules.
  return {
    version: 1,
    app: 'dre-code',
    exportedAt,
    settings: {
      theme: settings.theme,
      accent: settings.accent,
      fontSize: settings.fontSize,
      defaultModel: settings.defaultModel,
      planModel: settings.planModel,
      fastModel: settings.fastModel,
      defaultEffort: settings.defaultEffort,
      defaultPermissionMode: settings.defaultPermissionMode,
      showThinking: settings.showThinking,
      notifications: settings.notifications,
      sendWithEnter: settings.sendWithEnter,
      loadProjectSettings: settings.loadProjectSettings,
      loadLegacyProjectFiles: settings.loadLegacyProjectFiles,
      appendSystemPrompt: settings.appendSystemPrompt,
      providers: settings.providers,
      mcpServers: stripMcpSecrets(settings.mcpServers),
      webSearchEnabled: settings.webSearchEnabled,
      searxngUrl: settings.searxngUrl,
      contextWindowOverride: settings.contextWindowOverride,
      voiceMode: settings.voiceMode,
      voiceId: settings.voiceId,
      closeToTray: settings.closeToTray,
      repoMapEnabled: settings.repoMapEnabled,
      autoVerifyEnabled: settings.autoVerifyEnabled,
      autoVerifyCommand: settings.autoVerifyCommand,
      promptTemplates: settings.promptTemplates
    },
    skills: skills
      .filter((s) => SAFE_SKILL_SLUG_RE.test(s.slug) && s.content.length <= MAX_SKILL_BYTES)
      .slice(0, MAX_SKILLS)
  }
}

export function mergeImportedProfile(
  current: Settings,
  rawBundle: unknown
): { patch: Partial<Settings>; templatesImported: number; skills: PortableSkill[] } {
  if (!rawBundle || typeof rawBundle !== 'object' || Array.isArray(rawBundle)) {
    throw new Error('Invalid profile bundle file.')
  }
  const obj = rawBundle as Record<string, unknown>
  if (obj.app !== 'dre-code' || obj.version !== 1 || !obj.settings || typeof obj.settings !== 'object') {
    throw new Error('This file is not a valid DRE Code v1 profile bundle.')
  }

  const sanitized = sanitizeSettings(obj.settings, current)

  // Merge prompt templates by ID without discarding local-only templates.
  const incomingTemplates = sanitized.promptTemplates
  const byId = new Map<string, PromptTemplate>()
  for (const t of current.promptTemplates) byId.set(t.id, t)
  let templatesImported = 0
  for (const t of incomingTemplates) {
    byId.set(t.id, t)
    templatesImported++
  }

  const patch: Partial<Settings> = {
    theme: sanitized.theme,
    accent: sanitized.accent,
    fontSize: sanitized.fontSize,
    defaultModel: sanitized.defaultModel,
    planModel: sanitized.planModel,
    fastModel: sanitized.fastModel,
    defaultEffort: sanitized.defaultEffort,
    defaultPermissionMode: sanitized.defaultPermissionMode,
    showThinking: sanitized.showThinking,
    notifications: sanitized.notifications,
    sendWithEnter: sanitized.sendWithEnter,
    loadProjectSettings: sanitized.loadProjectSettings,
    loadLegacyProjectFiles: sanitized.loadLegacyProjectFiles,
    appendSystemPrompt: sanitized.appendSystemPrompt,
    providers: sanitized.providers,
    mcpServers: sanitized.mcpServers,
    webSearchEnabled: sanitized.webSearchEnabled,
    searxngUrl: sanitized.searxngUrl,
    contextWindowOverride: sanitized.contextWindowOverride,
    voiceMode: sanitized.voiceMode,
    voiceId: sanitized.voiceId,
    closeToTray: sanitized.closeToTray,
    repoMapEnabled: sanitized.repoMapEnabled,
    autoVerifyEnabled: sanitized.autoVerifyEnabled,
    autoVerifyCommand: sanitized.autoVerifyCommand,
    promptTemplates: [...byId.values()].slice(0, 100)
  }

  const skills: PortableSkill[] = []
  if (Array.isArray(obj.skills)) {
    const seen = new Set<string>()
    for (const entry of obj.skills.slice(0, MAX_SKILLS)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const s = entry as Record<string, unknown>
      const slug = typeof s.slug === 'string' ? s.slug.trim() : ''
      const content = typeof s.content === 'string' ? s.content : ''
      if (!SAFE_SKILL_SLUG_RE.test(slug) || slug === '.' || slug === '..' || !content.trim()) continue
      if (content.length > MAX_SKILL_BYTES || seen.has(slug)) continue
      seen.add(slug)
      skills.push({ slug, content })
    }
  }

  return { patch, templatesImported, skills }
}

export async function readGlobalSkills(skillsDir = join(homedir(), '.dre-code', 'skills')): Promise<PortableSkill[]> {
  if (!existsSync(skillsDir)) return []
  const entries = await readdir(skillsDir, { withFileTypes: true }).catch(() => [])
  const out: PortableSkill[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !SAFE_SKILL_SLUG_RE.test(entry.name)) continue
    if (out.length >= MAX_SKILLS) break
    const filePath = join(skillsDir, entry.name, 'SKILL.md')
    try {
      const content = await readFile(filePath, 'utf8')
      if (content.length <= MAX_SKILL_BYTES) {
        out.push({ slug: entry.name, content })
      }
    } catch {
      // skip missing SKILL.md
    }
  }
  return out
}

export async function writeGlobalSkills(
  skills: readonly PortableSkill[],
  skillsDir = join(homedir(), '.dre-code', 'skills')
): Promise<number> {
  if (skills.length === 0) return 0
  await mkdir(skillsDir, { recursive: true })
  let written = 0
  for (const skill of skills.slice(0, MAX_SKILLS)) {
    if (!SAFE_SKILL_SLUG_RE.test(skill.slug) || skill.slug === '.' || skill.slug === '..') continue
    const dir = join(skillsDir, skill.slug)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), skill.content, 'utf8')
    written++
  }
  return written
}
