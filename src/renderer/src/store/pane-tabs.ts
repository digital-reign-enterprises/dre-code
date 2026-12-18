// Pure state helpers for closable RightPane tabs and multi-tab Live Preview windows.

export type RightPaneId = 'changes' | 'terminal' | 'files' | 'tasks' | 'preview' | 'output'

export interface PreviewTab {
  id: string
  target: string
}

export interface SessionPreviewState {
  tabs: PreviewTab[]
  activeTabId: string | null
  dismissedDefaults: boolean
}

export function normalizePreviewTarget(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(trimmed)) return `http://${trimmed}`
  return trimmed
}

function previewTargetsMatch(a: string, b: string): boolean {
  const normA = normalizePreviewTarget(a)
  const normB = normalizePreviewTarget(b)
  if (/^https?:\/\//i.test(normA) || /^https?:\/\//i.test(normB)) {
    return normA.toLowerCase() === normB.toLowerCase()
  }
  return normA === normB
}

export function previewTabLabel(target: string): string {
  const norm = normalizePreviewTarget(target)
  if (/^https?:\/\//i.test(norm)) {
    try {
      const parsed = new URL(norm)
      const pathPart = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : ''
      return `${parsed.host}${pathPart}`
    } catch {
      return norm
    }
  }
  const clean = norm.replace(/^@extra:\d+\//, '').replace(/^\/+/, '')
  const parts = clean.split('/').filter(Boolean)
  if (parts.length === 0) return 'Preview'
  const last = parts[parts.length - 1]
  if (/^index\.html?$/i.test(last) && parts.length >= 2) {
    return parts[parts.length - 2]
  }
  return last
}

export function openRightPaneState(
  open: RightPaneId[],
  id: RightPaneId
): { openRightPanes: RightPaneId[]; rightPane: RightPaneId } {
  const openRightPanes = open.includes(id) ? open : [...open, id]
  return { openRightPanes, rightPane: id }
}

export function closeRightPaneState(
  open: RightPaneId[],
  active: RightPaneId | null,
  id: RightPaneId
): { openRightPanes: RightPaneId[]; rightPane: RightPaneId | null } {
  const idx = open.indexOf(id)
  if (idx === -1) {
    return { openRightPanes: open, rightPane: active === id ? (open[open.length - 1] ?? null) : active }
  }
  const openRightPanes = open.filter((entry) => entry !== id)
  if (active !== id) {
    return { openRightPanes, rightPane: active }
  }
  const nextActive = openRightPanes[Math.min(idx, openRightPanes.length - 1)] ?? null
  return { openRightPanes, rightPane: nextActive }
}

export function openPreviewTabState(
  state: SessionPreviewState | undefined,
  rawTarget: string,
  makeId: () => string
): SessionPreviewState {
  const current: SessionPreviewState = state ?? { tabs: [], activeTabId: null, dismissedDefaults: false }
  const norm = normalizePreviewTarget(rawTarget)
  if (!norm) return current
  const existing = current.tabs.find((tab) => previewTargetsMatch(tab.target, norm))
  if (existing) {
    return { ...current, activeTabId: existing.id }
  }
  const tab: PreviewTab = { id: makeId(), target: norm }
  return {
    ...current,
    tabs: [...current.tabs, tab],
    activeTabId: tab.id
  }
}

export function closePreviewTabState(
  state: SessionPreviewState | undefined,
  tabId: string
): SessionPreviewState {
  const current: SessionPreviewState = state ?? { tabs: [], activeTabId: null, dismissedDefaults: false }
  const idx = current.tabs.findIndex((tab) => tab.id === tabId)
  if (idx === -1) {
    return { ...current, dismissedDefaults: true }
  }
  const tabs = current.tabs.filter((tab) => tab.id !== tabId)
  const activeTabId =
    current.activeTabId === tabId
      ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? null)
      : current.activeTabId
  return {
    tabs,
    activeTabId,
    dismissedDefaults: true
  }
}

export function updatePreviewTabState(
  state: SessionPreviewState | undefined,
  tabId: string | null,
  rawTarget: string,
  makeId: () => string
): SessionPreviewState {
  const current: SessionPreviewState = state ?? { tabs: [], activeTabId: null, dismissedDefaults: false }
  const norm = normalizePreviewTarget(rawTarget)
  if (!norm) return current
  if (!tabId || !current.tabs.some((tab) => tab.id === tabId)) {
    return openPreviewTabState(current, norm, makeId)
  }
  const duplicate = current.tabs.find((tab) => tab.id !== tabId && previewTargetsMatch(tab.target, norm))
  if (duplicate) {
    return {
      ...current,
      tabs: current.tabs.filter((tab) => tab.id !== tabId),
      activeTabId: duplicate.id
    }
  }
  return {
    ...current,
    tabs: current.tabs.map((tab) => (tab.id === tabId ? { ...tab, target: norm } : tab)),
    activeTabId: tabId
  }
}

const PRODUCED_FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit'])

export function extractProducedFileToolId(content: readonly unknown[]): string | null {
  let latest: string | null = null
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const obj = block as { type?: unknown; name?: unknown; id?: unknown }
    if (
      obj.type === 'tool_use' &&
      PRODUCED_FILE_TOOLS.has(String(obj.name ?? '')) &&
      typeof obj.id === 'string' &&
      obj.id.length > 0
    ) {
      latest = obj.id
    }
  }
  return latest
}

export function autoPopProducedFilePane(
  openPanes: readonly RightPaneId[],
  currentPane: RightPaneId | null,
  toolId: string
): { openRightPanes: RightPaneId[]; rightPane: RightPaneId | null; inspectedToolId: string } {
  const nextOpen = openPanes.includes('output') ? [...openPanes] : [...openPanes, 'output' as RightPaneId]
  if (currentPane === 'preview') {
    return {
      openRightPanes: nextOpen,
      rightPane: 'preview',
      inspectedToolId: toolId
    }
  }
  return {
    ...openRightPaneState(nextOpen, 'output'),
    inspectedToolId: toolId
  }
}
