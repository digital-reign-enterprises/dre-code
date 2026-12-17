export type PaletteCategory =
  | 'Actions'
  | 'Panes'
  | 'Files'
  | 'Slash Commands'
  | 'Templates'
  | 'Sessions'
  | 'Models'
  | 'Appearance'
  | 'Guide'

export interface PaletteItem {
  id: string
  category: PaletteCategory
  label: string
  hint?: string
  shortcut?: string
  keywords?: string
  badge?: string
  active?: boolean
  run: () => void
}

export function scorePaletteMatch(
  query: string,
  item: Pick<PaletteItem, 'label' | 'hint' | 'category' | 'keywords'>
): number {
  const q = query.trim().toLowerCase()
  if (!q) return 1

  const label = item.label.toLowerCase()
  if (label.startsWith(q)) return 120

  const words = label.split(/[\s\-_./:]+/)
  if (words.some((w) => w.startsWith(q))) return 95

  if (label.includes(q)) return 75

  const secondary = `${item.hint ?? ''} ${item.keywords ?? ''} ${item.category}`.toLowerCase()
  if (secondary.includes(q)) return 50

  // Subsequence fuzzy match on label
  let qi = 0
  let firstIdx = -1
  let lastIdx = -1
  for (let i = 0; i < label.length && qi < q.length; i++) {
    if (label[i] === q[qi]) {
      if (firstIdx < 0) firstIdx = i
      lastIdx = i
      qi++
    }
  }
  if (qi === q.length) {
    const span = Math.max(1, lastIdx - firstIdx + 1)
    const compactBonus = Math.min(15, Math.round((q.length / span) * 15))
    return 30 + compactBonus
  }

  return 0
}

export function filterPaletteItems<T extends Pick<PaletteItem, 'label' | 'hint' | 'category' | 'keywords'>>(
  items: readonly T[],
  query: string,
  limit = 40
): T[] {
  const q = query.trim()
  if (!q) return items.slice(0, limit)

  const scored = items
    .map((item, idx) => ({ item, idx, score: scorePaletteMatch(q, item) }))
    .filter((entry) => entry.score > 0)

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
  return scored.slice(0, limit).map((entry) => entry.item)
}
