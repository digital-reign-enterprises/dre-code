import { describe, expect, it } from 'vitest'
import {
  autoPopProducedFilePane,
  closePreviewTabState,
  closeRightPaneState,
  extractProducedFileToolId,
  normalizePreviewTarget,
  openPreviewTabState,
  openRightPaneState,
  previewTabLabel,
  updatePreviewTabState,
  type RightPaneId,
  type SessionPreviewState
} from '../../src/renderer/src/store/pane-tabs'

describe('right pane tab state', () => {
  it('opens a single pane without opening all panes', () => {
    const first = openRightPaneState([], 'preview')
    expect(first).toEqual({ openRightPanes: ['preview'], rightPane: 'preview' })

    const second = openRightPaneState(first.openRightPanes, 'output')
    expect(second).toEqual({ openRightPanes: ['preview', 'output'], rightPane: 'output' })

    const dedup = openRightPaneState(second.openRightPanes, 'preview')
    expect(dedup).toEqual({ openRightPanes: ['preview', 'output'], rightPane: 'preview' })
  })

  it('closes individual panes and focuses the neighbor or null when empty', () => {
    const open: RightPaneId[] = ['preview', 'output', 'terminal']

    const afterCloseInactive = closeRightPaneState(open, 'output', 'terminal')
    expect(afterCloseInactive).toEqual({ openRightPanes: ['preview', 'output'], rightPane: 'output' })

    const afterCloseActive = closeRightPaneState(afterCloseInactive.openRightPanes, 'output', 'output')
    expect(afterCloseActive).toEqual({ openRightPanes: ['preview'], rightPane: 'preview' })

    const afterCloseLast = closeRightPaneState(afterCloseActive.openRightPanes, 'preview', 'preview')
    expect(afterCloseLast).toEqual({ openRightPanes: [], rightPane: null })
  })
})

describe('preview tab state', () => {
  let seq = 0
  const makeId = () => `tab-${++seq}`

  it('normalizes localhost targets and formats concise tab labels', () => {
    expect(normalizePreviewTarget('localhost:5173')).toBe('http://localhost:5173')
    expect(normalizePreviewTarget('127.0.0.1:3000/app')).toBe('http://127.0.0.1:3000/app')
    expect(previewTabLabel('dre-clone/index.html')).toBe('dre-clone')
    expect(previewTabLabel('@extra:0/apps/speedtest/index.html')).toBe('speedtest')
    expect(previewTabLabel('http://localhost:5173')).toBe('localhost:5173')
  })

  it('opens, deduplicates, and closes individual preview windows independently', () => {
    let state: SessionPreviewState | undefined
    state = openPreviewTabState(state, 'dre-clone/index.html', makeId)
    state = openPreviewTabState(state, 'localhost:5173', makeId)

    expect(state.tabs).toHaveLength(2)
    expect(state.tabs[0].target).toBe('dre-clone/index.html')
    expect(state.tabs[1].target).toBe('http://localhost:5173')
    expect(state.activeTabId).toBe(state.tabs[1].id)

    // Re-opening an existing target activates it rather than duplicating.
    const refocused = openPreviewTabState(state, 'dre-clone/index.html', makeId)
    expect(refocused.tabs).toHaveLength(2)
    expect(refocused.activeTabId).toBe(state.tabs[0].id)

    // Closing dre-clone leaves localhost open and marks dismissedDefaults.
    const afterCloseFirst = closePreviewTabState(refocused, state.tabs[0].id)
    expect(afterCloseFirst.tabs).toHaveLength(1)
    expect(afterCloseFirst.tabs[0].target).toBe('http://localhost:5173')
    expect(afterCloseFirst.activeTabId).toBe(state.tabs[1].id)
    expect(afterCloseFirst.dismissedDefaults).toBe(true)

    // Closing localhost leaves 0 tabs and does not lose dismissedDefaults.
    const afterCloseAll = closePreviewTabState(afterCloseFirst, state.tabs[1].id)
    expect(afterCloseAll.tabs).toEqual([])
    expect(afterCloseAll.activeTabId).toBeNull()
    expect(afterCloseAll.dismissedDefaults).toBe(true)
  })

  it('updates an existing tab target or deduplicates when navigating to an already-open target', () => {
    let state = openPreviewTabState(undefined, 'a.html', makeId)
    state = openPreviewTabState(state, 'b.html', makeId)
    const idA = state.tabs[0].id
    const idB = state.tabs[1].id

    const updated = updatePreviewTabState(state, idB, 'c.html', makeId)
    expect(updated.tabs.map((t) => t.target)).toEqual(['a.html', 'c.html'])
    expect(updated.activeTabId).toBe(idB)

    const merged = updatePreviewTabState(updated, idB, 'a.html', makeId)
    expect(merged.tabs.map((t) => t.target)).toEqual(['a.html'])
    expect(merged.activeTabId).toBe(idA)
  })
})

describe('auto-pop produced file helpers', () => {
  it('extracts the latest Write/Edit/MultiEdit tool_use id and ignores Read/MakeDirectory', () => {
    expect(
      extractProducedFileToolId([
        { type: 'tool_use', name: 'Read', id: 't-read' },
        { type: 'tool_use', name: 'MakeDirectory', id: 't-mkdir' }
      ])
    ).toBeNull()

    expect(
      extractProducedFileToolId([
        { type: 'tool_use', name: 'Write', id: 't-1' },
        { type: 'tool_use', name: 'Read', id: 't-2' },
        { type: 'tool_use', name: 'Edit', id: 't-3' }
      ])
    ).toBe('t-3')
  })

  it('pops Output pane from closed or non-preview panes, while preserving active Live Preview', () => {
    expect(autoPopProducedFilePane([], null, 't-1')).toEqual({
      openRightPanes: ['output'],
      rightPane: 'output',
      inspectedToolId: 't-1'
    })

    expect(autoPopProducedFilePane(['terminal'], 'terminal', 't-2')).toEqual({
      openRightPanes: ['terminal', 'output'],
      rightPane: 'output',
      inspectedToolId: 't-2'
    })

    expect(autoPopProducedFilePane(['preview'], 'preview', 't-3')).toEqual({
      openRightPanes: ['preview', 'output'],
      rightPane: 'preview',
      inspectedToolId: 't-3'
    })
  })
})
