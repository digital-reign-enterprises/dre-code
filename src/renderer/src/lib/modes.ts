import type { EffortLevel, PermissionMode } from '@shared/types'

export interface ModeOption {
  id: PermissionMode
  label: string
  hint: string
}

const MODES: ModeOption[] = [
  { id: 'default', label: 'Ask first', hint: 'Asks before running commands or changing files.' },
  { id: 'acceptEdits', label: 'Auto-accept edits', hint: 'File edits go through; commands still ask.' },
  { id: 'plan', label: 'Plan first', hint: 'Explores and proposes a plan without changing anything.' },
  { id: 'auto', label: 'Auto', hint: 'A safety check decides; it asks when unsure.' },
  { id: 'bypassPermissions', label: 'No approvals', hint: 'Runs everything without asking. Use only in a sandbox.' }
]

/** The modes a user may pick. "No approvals" is listed only when enabled in Settings. */
export function modeOptions(allowBypass: boolean): ModeOption[] {
  return MODES.filter((mode) => mode.id !== 'bypassPermissions' || allowBypass)
}

export function modeLabel(mode: PermissionMode): string {
  if (mode === 'dontAsk') return 'Pre-approved only'
  return MODES.find((entry) => entry.id === mode)?.label ?? mode
}

export const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Maximum'
}
