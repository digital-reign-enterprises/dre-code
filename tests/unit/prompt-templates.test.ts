import { describe, expect, it } from 'vitest'
import { sanitizeSettings } from '../../src/main/settings'
import {
  filterPromptTemplates,
  mergeTemplateIntoDraft,
  promptTemplateCategories,
  upsertPromptTemplate
} from '../../src/renderer/src/lib/prompt-templates'
import { DEFAULT_PROMPT_TEMPLATES, DEFAULT_SETTINGS } from '../../src/shared/types'

describe('prompt-templates helpers', () => {
  it('lists unique sorted categories prefixed by All', () => {
    const cats = promptTemplateCategories(DEFAULT_PROMPT_TEMPLATES)
    expect(cats[0]).toBe('All')
    expect(cats).toContain('Security')
    expect(cats).toContain('Design')
    expect(cats).toContain('Testing')
  })

  it('filters by category and search query', () => {
    const securityOnly = filterPromptTemplates(DEFAULT_PROMPT_TEMPLATES, '', 'Security')
    expect(securityOnly).toHaveLength(1)
    expect(securityOnly[0].id).toBe('tpl-security-audit')

    const byWord = filterPromptTemplates(DEFAULT_PROMPT_TEMPLATES, 'vulnerabilities', 'All')
    expect(byWord.map((t) => t.id)).toEqual(['tpl-security-audit'])
  })

  it('merges templates cleanly into empty or non-empty drafts', () => {
    expect(mergeTemplateIntoDraft('', 'Run audit')).toBe('Run audit')
    expect(mergeTemplateIntoDraft('   ', 'Run audit')).toBe('Run audit')
    expect(mergeTemplateIntoDraft('Check src/main.ts', 'Run audit')).toBe('Check src/main.ts\n\nRun audit')
  })

  it('creates and updates templates cleanly', () => {
    const created = upsertPromptTemplate(
      DEFAULT_PROMPT_TEMPLATES,
      { title: 'Deploy Check', category: 'Release', prompt: 'Verify build & push' },
      12345
    )
    expect(created.templates).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length + 1)
    expect(created.saved.title).toBe('Deploy Check')

    const updated = upsertPromptTemplate(
      created.templates,
      { id: created.saved.id, title: 'Deploy Check v2', category: 'Release', prompt: 'Verify & tag' },
      12346
    )
    expect(updated.templates).toHaveLength(created.templates.length)
    expect(updated.saved.title).toBe('Deploy Check v2')
  })

  it('sanitizes promptTemplates in settings and rejects malformed entries', () => {
    const next = sanitizeSettings(
      {
        promptTemplates: [
          { id: 'custom-1', title: '  My Prompt  ', category: '', prompt: 'Do work', updatedAt: 100 },
          { id: 'custom-1', title: 'Duplicate ID', category: 'Dev', prompt: 'Ignored' },
          { id: '', title: 'Missing ID', category: 'Dev', prompt: 'Ignored' },
          { id: 'no-body', title: 'Missing Body', category: 'Dev', prompt: '   ' }
        ]
      },
      DEFAULT_SETTINGS
    )

    expect(next.promptTemplates).toEqual([
      { id: 'custom-1', title: 'My Prompt', category: 'General', prompt: 'Do work', updatedAt: 100 }
    ])
  })
})
