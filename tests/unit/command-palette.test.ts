import { describe, expect, it } from 'vitest'
import { filterPaletteItems, scorePaletteMatch, type PaletteCategory } from '../../src/renderer/src/lib/command-palette'

interface TestEntry {
  id: string
  category: PaletteCategory
  label: string
  hint?: string
  keywords?: string
}

const SAMPLE_ITEMS: readonly TestEntry[] = [
  { id: '1', category: 'Actions', label: 'Open Settings', hint: 'Providers and voice', keywords: 'config' },
  { id: '2', category: 'Panes', label: 'Open Preview pane', hint: 'Live HTML preview' },
  { id: '3', category: 'Actions', label: 'Pop out Live Preview window', hint: 'Multi-monitor mode' },
  { id: '4', category: 'Slash Commands', label: '/review', hint: 'Review uncommitted changes' },
  { id: '5', category: 'Appearance', label: 'Accent: DRE Green', keywords: 'mint color' }
]

describe('command-palette matching & ranking', () => {
  it('ranks prefix > word-boundary > substring > hint/keywords > fuzzy subsequence', () => {
    const prefix = scorePaletteMatch('open', { category: 'Actions', label: 'Open Settings' })
    const word = scorePaletteMatch('settings', { category: 'Actions', label: 'Open Settings' })
    const substr = scorePaletteMatch('etting', { category: 'Actions', label: 'Open Settings' })
    const hint = scorePaletteMatch('providers', { category: 'Actions', label: 'Open Settings', hint: 'Providers' })
    const fuzzy = scorePaletteMatch('opst', { category: 'Actions', label: 'Open Settings' })
    const miss = scorePaletteMatch('zzzz', { category: 'Actions', label: 'Open Settings' })

    expect(prefix).toBeGreaterThan(word)
    expect(word).toBeGreaterThan(substr)
    expect(substr).toBeGreaterThan(hint)
    expect(hint).toBeGreaterThan(fuzzy)
    expect(fuzzy).toBeGreaterThan(0)
    expect(miss).toBe(0)
  })

  it('returns slice up to limit when query is empty', () => {
    expect(filterPaletteItems(SAMPLE_ITEMS, '', 3).map((i) => i.id)).toEqual(['1', '2', '3'])
    expect(filterPaletteItems(SAMPLE_ITEMS, '   ', 10)).toHaveLength(5)
  })

  it('filters and ranks matching items cleanly', () => {
    const matches = filterPaletteItems(SAMPLE_ITEMS, 'preview')
    expect(matches.map((i) => i.id)).toEqual(['2', '3'])

    const colorMatches = filterPaletteItems(SAMPLE_ITEMS, 'mint')
    expect(colorMatches.map((i) => i.id)).toEqual(['5'])
  })
})
