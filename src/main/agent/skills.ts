// Discovers `.dre/skills/` and `~/.dre-code/skills/` markdown skills, expands
// built-in workflow slash commands (/review, /test, /fix, /commit, /skills),
// and routes turns to specialized models (skill -> compaction -> plan/review -> voice).

import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { PermissionMode, SlashCommand } from '@shared/types'

const MAX_SKILL_FILE_BYTES = 32 * 1024
const MAX_SKILLS = 40
const VALID_MODES = new Set<PermissionMode>(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'])

export interface LoadedSkill {
  name: string
  description: string
  body: string
  source: 'project' | 'global'
  filePath: string
  model?: string
  mode?: PermissionMode
  argumentHint?: string
}

export interface SlashResolution {
  command: string
  kind: 'local_skills' | 'workflow' | 'skill'
  prompt: string
  preferredMode?: PermissionMode
  preferredModel?: string
  isReviewOrPlan?: boolean
  skillName?: string
}

export const WORKFLOW_COMMANDS: SlashCommand[] = [
  {
    name: 'review',
    description: 'Review uncommitted git changes or specified files for bugs, edge cases, and security issues',
    argumentHint: '[file or focus]'
  },
  {
    name: 'test',
    description: 'Run the project test suite, diagnose failures, and report results',
    argumentHint: '[test file or filter]'
  },
  {
    name: 'fix',
    description: 'Diagnose and fix an error, failing test, or build issue and verify the fix',
    argumentHint: '[error or file]'
  },
  {
    name: 'commit',
    description: 'Inspect git changes, audit for secrets, draft a commit message, and commit',
    argumentHint: '[hint]'
  },
  {
    name: 'skills',
    description: 'List discovered project (.dre/skills/) and global skills plus slash commands'
  }
]

function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function parseSkillMarkdown(
  raw: string,
  fallbackSlug: string,
  source: 'project' | 'global',
  filePath: string
): LoadedSkill {
  let frontmatter: Record<string, string> = {}
  let body = raw.trim()

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(body)
  if (fmMatch) {
    for (const line of fmMatch[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.+)$/.exec(line.trim())
      if (!kv) continue
      frontmatter[kv[1].toLowerCase()] = unquoteYaml(kv[2])
    }
    body = fmMatch[2].trim()
  }

  const name = normalizeSlug(frontmatter.name || fallbackSlug) || 'skill'
  let description = frontmatter.description?.trim() ?? ''
  if (!description) {
    const firstLine =
      body
        .split(/\r?\n/)
        .map((line) => line.replace(/^#+\s*/, '').trim())
        .find((line) => line.length > 0) ?? 'Custom workspace skill'
    description = firstLine.slice(0, 140)
  }

  const model = frontmatter.model?.trim() || undefined
  const rawMode = frontmatter.mode?.trim() as PermissionMode | undefined
  const mode = rawMode && VALID_MODES.has(rawMode) ? rawMode : undefined
  const argumentHint = frontmatter.argumenthint?.trim() || frontmatter['argument-hint']?.trim() || undefined

  return {
    name,
    description,
    body,
    source,
    filePath,
    ...(model ? { model } : {}),
    ...(mode ? { mode } : {}),
    ...(argumentHint ? { argumentHint } : {})
  }
}

async function scanSkillsDir(
  dir: string,
  source: 'project' | 'global',
  target: Map<string, LoadedSkill>
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (target.size >= MAX_SKILLS) break
    if (entry.name.startsWith('.')) continue

    if (entry.isDirectory()) {
      const skillFile = join(dir, entry.name, 'SKILL.md')
      const info = await stat(skillFile).catch(() => null)
      if (!info || !info.isFile() || info.size === 0 || info.size > MAX_SKILL_FILE_BYTES) continue
      const content = await readFile(skillFile, 'utf8').catch(() => '')
      if (!content.trim()) continue
      const skill = parseSkillMarkdown(content, entry.name, source, skillFile)
      target.set(skill.name, skill)
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      const skillFile = join(dir, entry.name)
      const info = await stat(skillFile).catch(() => null)
      if (!info || !info.isFile() || info.size === 0 || info.size > MAX_SKILL_FILE_BYTES) continue
      const content = await readFile(skillFile, 'utf8').catch(() => '')
      if (!content.trim()) continue
      const slug = basename(entry.name, '.md')
      const skill = parseSkillMarkdown(content, slug, source, skillFile)
      target.set(skill.name, skill)
    }
  }
}

export async function discoverSkills(opts: {
  cwd: string
  repoRoot?: string | null
  additionalDirs?: readonly string[]
  globalSkillsDir?: string
}): Promise<LoadedSkill[]> {
  const byName = new Map<string, LoadedSkill>()
  const globalDir = opts.globalSkillsDir ?? join(homedir(), '.dre-code', 'skills')
  await scanSkillsDir(globalDir, 'global', byName)

  const roots = new Set<string>()
  if (opts.repoRoot) roots.add(resolve(opts.repoRoot))
  roots.add(resolve(opts.cwd))
  for (const extra of opts.additionalDirs ?? []) roots.add(resolve(extra))

  for (const root of roots) {
    await scanSkillsDir(join(root, '.dre', 'skills'), 'project', byName)
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export function buildSkillsPromptSection(skills: readonly LoadedSkill[], maxChars = 1800): string {
  if (skills.length === 0) return ''
  const lines = [
    '## Available Workspace Skills',
    'The user can invoke these with `/<skill-name>`, or you can follow their conventions when relevant:'
  ]
  let used = lines.join('\n').length
  for (const skill of skills) {
    const line = `- \`/${skill.name}\` (${skill.source}): ${skill.description}`
    if (used + line.length + 1 > maxChars) break
    lines.push(line)
    used += line.length + 1
  }
  return lines.join('\n')
}

export function formatSkillsListMarkdown(
  skills: readonly LoadedSkill[],
  builtinCommands: readonly SlashCommand[]
): string {
  const lines: string[] = ['## Slash Commands & Skills', '']
  const projectSkills = skills.filter((s) => s.source === 'project')
  const globalSkills = skills.filter((s) => s.source === 'global')

  if (projectSkills.length > 0) {
    lines.push('### Project Skills (`.dre/skills/`)')
    for (const s of projectSkills) {
      const meta = [s.model ? `model: \`${s.model}\`` : '', s.mode ? `mode: \`${s.mode}\`` : '']
        .filter(Boolean)
        .join(', ')
      lines.push(`- \`/${s.name}\` — ${s.description}${meta ? ` _(${meta})_` : ''}`)
    }
    lines.push('')
  }

  if (globalSkills.length > 0) {
    lines.push('### Global Skills (`~/.dre-code/skills/`)')
    for (const s of globalSkills) {
      lines.push(`- \`/${s.name}\` — ${s.description}`)
    }
    lines.push('')
  }

  if (skills.length === 0) {
    lines.push('No custom `.dre/skills/` or global skills found yet.', '')
  }

  lines.push('### Built-in Commands')
  for (const cmd of builtinCommands) {
    lines.push(`- \`/${cmd.name}\`${cmd.argumentHint ? ` \`${cmd.argumentHint}\`` : ''} — ${cmd.description}`)
  }
  lines.push(
    '',
    '> **Tip:** Add a custom skill at `.dre/skills/<name>/SKILL.md` (with optional `---` frontmatter: `name`, `description`, `model`, `mode`).'
  )
  return lines.join('\n')
}

export function resolveSlashInvocation(
  rawPrompt: string,
  skills: readonly LoadedSkill[],
  gitSummary?: string
): SlashResolution | null {
  const trimmed = rawPrompt.trim()
  const match = /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!match) return null

  const cmd = match[1].toLowerCase()
  const args = (match[2] ?? '').trim()

  if (cmd === 'skills') {
    return {
      command: 'skills',
      kind: 'local_skills',
      prompt: ''
    }
  }

  if (cmd === 'review') {
    const scope = args ? `Focus: ${args}` : 'Review all uncommitted changes (`git status` / `git diff`) and recently modified files.'
    const gitHint = gitSummary ? `\n\nWorkspace git snapshot:\n${gitSummary}` : ''
    return {
      command: 'review',
      kind: 'workflow',
      isReviewOrPlan: true,
      prompt: [
        'Perform a thorough, pragmatic code review of this workspace.',
        scope,
        gitHint,
        '',
        'Instructions:',
        '1. Inspect the changed or target files with `Read` / `Shell` (`git diff`, `git status`).',
        '2. Report concrete bugs, edge cases, regressions, security issues, and missing tests — ordered by severity with file paths and line references.',
        '3. Do not modify files unless asked; keep findings concise and actionable.'
      ]
        .filter(Boolean)
        .join('\n')
    }
  }

  if (cmd === 'test') {
    const focus = args ? `Focus / filter: ${args}` : 'Run the main project test suite.'
    return {
      command: 'test',
      kind: 'workflow',
      prompt: [
        'Run and verify the project test suite.',
        focus,
        '',
        'Instructions:',
        '1. Check project manifests (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, etc.) to pick the right test command.',
        '2. Execute the tests using `Shell`.',
        '3. Summarize exact pass/fail counts, and if anything fails, diagnose the root cause with file/line details.'
      ].join('\n')
    }
  }

  if (cmd === 'fix') {
    const target = args ? `Issue to fix: ${args}` : 'Run typecheck/tests or inspect recent errors in the workspace to find what is broken.'
    return {
      command: 'fix',
      kind: 'workflow',
      prompt: [
        'Diagnose and fix the issue, then verify the fix.',
        target,
        '',
        'Instructions:',
        '1. Reproduce or inspect the failing code/check using `Read` / `Grep` / `Shell`.',
        '2. Apply a clean, minimal fix with `Edit` or `Write`.',
        '3. Re-run the relevant check/tests to confirm everything passes.'
      ].join('\n')
    }
  }

  if (cmd === 'commit') {
    const hint = args ? `Commit guidance: ${args}` : ''
    return {
      command: 'commit',
      kind: 'workflow',
      prompt: [
        'Prepare and create a clean git commit for the current changes.',
        hint,
        '',
        'Instructions:',
        '1. Run `git status` and `git diff` via `Shell` to review all modified and untracked files.',
        '2. Audit for secrets, API keys, `.env` files, or build artifacts that should not be committed.',
        '3. Stage the appropriate files and commit with a clear, concise Conventional Commit message.'
      ]
        .filter(Boolean)
        .join('\n')
    }
  }

  const skill = skills.find((s) => s.name === cmd)
  if (!skill) return null

  const expandedBody = skill.body.includes('{{args}}')
    ? skill.body.replace(/\{\{args\}\}/g, args)
    : args
      ? `${skill.body}\n\nUser request: ${args}`
      : skill.body

  return {
    command: skill.name,
    kind: 'skill',
    skillName: skill.name,
    prompt: expandedBody,
    preferredModel: skill.model,
    preferredMode: skill.mode,
    isReviewOrPlan: skill.mode === 'plan'
  }
}

export function chooseRoutedModel(opts: {
  selectedModel: string | null
  isPlanOrReview: boolean
  isCompaction: boolean
  isVoiceMode: boolean
  skillModel?: string | null
  planModel: string | null
  fastModel: string | null
}): { model: string | null; reason: string | null } {
  if (opts.skillModel && opts.skillModel.trim()) {
    return { model: opts.skillModel.trim(), reason: 'skill' }
  }
  if (opts.isCompaction && opts.fastModel && opts.fastModel.trim()) {
    return { model: opts.fastModel.trim(), reason: 'fast-compaction' }
  }
  if (opts.isPlanOrReview && opts.planModel && opts.planModel.trim()) {
    return { model: opts.planModel.trim(), reason: 'plan-model' }
  }
  if (opts.isVoiceMode && opts.fastModel && opts.fastModel.trim()) {
    return { model: opts.fastModel.trim(), reason: 'fast-voice' }
  }
  return { model: opts.selectedModel, reason: null }
}
