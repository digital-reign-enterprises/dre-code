import type { PromptTemplate } from '@shared/types'

export function promptTemplateCategories(templates: readonly PromptTemplate[]): string[] {
  const unique = new Set<string>()
  for (const tpl of templates) {
    const cat = tpl.category.trim()
    if (cat) unique.add(cat)
  }
  return ['All', ...[...unique].sort((a, b) => a.localeCompare(b))]
}

export function filterPromptTemplates(
  templates: readonly PromptTemplate[],
  query: string,
  category: string
): PromptTemplate[] {
  const q = query.trim().toLowerCase()
  const cat = category.trim()
  return templates.filter((tpl) => {
    if (cat && cat !== 'All' && tpl.category !== cat) return false
    if (!q) return true
    return (
      tpl.title.toLowerCase().includes(q) ||
      tpl.category.toLowerCase().includes(q) ||
      tpl.prompt.toLowerCase().includes(q)
    )
  })
}

export function mergeTemplateIntoDraft(currentDraft: string, templatePrompt: string): string {
  const cleanPrompt = templatePrompt.trim()
  if (!cleanPrompt) return currentDraft
  if (!currentDraft.trim()) return cleanPrompt
  return `${currentDraft.trimEnd()}\n\n${cleanPrompt}`
}

let tplCounter = 0

export function upsertPromptTemplate(
  templates: readonly PromptTemplate[],
  entry: { id?: string; title: string; category: string; prompt: string },
  now = Date.now()
): { templates: PromptTemplate[]; saved: PromptTemplate } {
  const title = entry.title.trim().slice(0, 100) || 'Untitled template'
  const category = entry.category.trim().slice(0, 40) || 'General'
  const prompt = entry.prompt.trim().slice(0, 16_000)
  const id = entry.id?.trim() || `tpl-${now.toString(36)}-${(++tplCounter).toString(36)}`
  const saved: PromptTemplate = { id, title, category, prompt, updatedAt: now }

  const idx = templates.findIndex((t) => t.id === id)
  if (idx >= 0) {
    const next = [...templates]
    next[idx] = saved
    return { templates: next, saved }
  }
  return { templates: [saved, ...templates], saved }
}
