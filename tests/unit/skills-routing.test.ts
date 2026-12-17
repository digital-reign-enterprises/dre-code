import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  WORKFLOW_COMMANDS,
  chooseRoutedModel,
  discoverSkills,
  parseSkillMarkdown,
  resolveSlashInvocation
} from '../../src/main/agent/skills'

describe('parseSkillMarkdown', () => {
  it('parses YAML frontmatter including model, mode, and argumentHint', () => {
    const raw = [
      '---',
      'name: Deploy Staging',
      'description: Build and deploy to staging server',
      'model: openai:gpt-4.1',
      'mode: plan',
      'argumentHint: "[service]"',
      '---',
      '',
      'Deploy {{args}} safely.'
    ].join('\n')

    const parsed = parseSkillMarkdown(raw, 'fallback', 'project', '/tmp/SKILL.md')
    expect(parsed.name).toBe('deploy-staging')
    expect(parsed.description).toBe('Build and deploy to staging server')
    expect(parsed.model).toBe('openai:gpt-4.1')
    expect(parsed.mode).toBe('plan')
    expect(parsed.argumentHint).toBe('[service]')
    expect(parsed.body).toBe('Deploy {{args}} safely.')
  })

  it('derives name and description when frontmatter is omitted', () => {
    const parsed = parseSkillMarkdown('# Audit Security\n\nCheck auth and CSRF.', 'audit-sec', 'global', '/tmp/audit.md')
    expect(parsed.name).toBe('audit-sec')
    expect(parsed.description).toBe('Audit Security')
  })
})

describe('discoverSkills', () => {
  const temps: string[] = []

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('loads <slug>/SKILL.md and <slug>.md and lets project skills override global ones', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dre-skills-'))
    temps.push(root)
    const globalDir = join(root, 'global-skills')
    const projectDir = join(root, 'project')

    await mkdir(join(globalDir, 'deploy'), { recursive: true })
    await writeFile(join(globalDir, 'deploy', 'SKILL.md'), '---\ndescription: Global deploy\n---\nGlobal body')
    await writeFile(join(globalDir, 'lint.md'), '---\ndescription: Global lint\n---\nRun lint')

    await mkdir(join(projectDir, '.dre', 'skills', 'deploy'), { recursive: true })
    await writeFile(
      join(projectDir, '.dre', 'skills', 'deploy', 'SKILL.md'),
      '---\ndescription: Project deploy\nmodel: anthropic:claude-sonnet-4\n---\nDeploy {{args}} to project'
    )

    const found = await discoverSkills({ cwd: projectDir, globalSkillsDir: globalDir })
    expect(found.map((s) => s.name)).toEqual(['deploy', 'lint'])
    const deploy = found.find((s) => s.name === 'deploy')
    expect(deploy?.source).toBe('project')
    expect(deploy?.description).toBe('Project deploy')
    expect(deploy?.model).toBe('anthropic:claude-sonnet-4')
  })
})

describe('resolveSlashInvocation', () => {
  const skills = [
    parseSkillMarkdown('---\nname: deploy\nmodel: openai:gpt-4.1\nmode: plan\n---\nRun deploy for {{args}}.', 'deploy', 'project', 'x')
  ]

  it('handles /skills, workflow commands (/review, /test, /fix, /commit), and custom skills', () => {
    expect(resolveSlashInvocation('/skills', skills)?.kind).toBe('local_skills')

    const review = resolveSlashInvocation('/review src/main', skills, 'Branch: main; 2 changed file(s)')
    expect(review?.kind).toBe('workflow')
    expect(review?.isReviewOrPlan).toBe(true)
    expect(review?.prompt).toContain('Focus: src/main')
    expect(review?.prompt).toContain('Branch: main')

    for (const cmd of ['test', 'fix', 'commit']) {
      const res = resolveSlashInvocation(`/${cmd} auth`, skills)
      expect(res?.kind).toBe('workflow')
      expect(res?.command).toBe(cmd)
    }

    const custom = resolveSlashInvocation('/deploy api-worker', skills)
    expect(custom?.kind).toBe('skill')
    expect(custom?.prompt).toBe('Run deploy for api-worker.')
    expect(custom?.preferredModel).toBe('openai:gpt-4.1')
    expect(custom?.preferredMode).toBe('plan')
    expect(WORKFLOW_COMMANDS.map((c) => c.name)).toEqual(['review', 'test', 'fix', 'commit', 'skills'])
  })
})

describe('chooseRoutedModel', () => {
  it('routes by priority: skill > compaction > plan/review > voice > session default', () => {
    expect(
      chooseRoutedModel({
        selectedModel: 'base',
        isPlanOrReview: true,
        isCompaction: true,
        isVoiceMode: true,
        skillModel: 'skill-m',
        planModel: 'plan-m',
        fastModel: 'fast-m'
      })
    ).toEqual({ model: 'skill-m', reason: 'skill' })

    expect(
      chooseRoutedModel({
        selectedModel: 'base',
        isPlanOrReview: true,
        isCompaction: true,
        isVoiceMode: false,
        planModel: 'plan-m',
        fastModel: 'fast-m'
      })
    ).toEqual({ model: 'fast-m', reason: 'fast-compaction' })

    expect(
      chooseRoutedModel({
        selectedModel: 'base',
        isPlanOrReview: true,
        isCompaction: false,
        isVoiceMode: true,
        planModel: 'plan-m',
        fastModel: 'fast-m'
      })
    ).toEqual({ model: 'plan-m', reason: 'plan-model' })

    expect(
      chooseRoutedModel({
        selectedModel: 'base',
        isPlanOrReview: false,
        isCompaction: false,
        isVoiceMode: true,
        planModel: 'plan-m',
        fastModel: 'fast-m'
      })
    ).toEqual({ model: 'fast-m', reason: 'fast-voice' })

    expect(
      chooseRoutedModel({
        selectedModel: 'base',
        isPlanOrReview: false,
        isCompaction: false,
        isVoiceMode: false,
        planModel: 'plan-m',
        fastModel: 'fast-m'
      })
    ).toEqual({ model: 'base', reason: null })
  })
})
