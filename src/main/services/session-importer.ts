// Imports native DRE Code sessions (`index.json` + `<id>/log.jsonl` + optional `attachments/`)
// from a previous DRE Code data directory or a user-selected DRE Code backup folder.

import { existsSync } from 'node:fs'
import { cp, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { SessionMeta } from '@shared/types'
import { isSafeId, paths } from '../paths'
import { readJson } from '../util/json-file'

export interface ImportSessionsResult {
  imported: number
  skipped: number
  sessions: { meta: SessionMeta; seq: number }[]
}

/**
 * Imports native DRE Code sessions from a DRE Code `sessions/` backup folder
 * (or parent `userData` folder containing `sessions/index.json`).
 */
export async function importSessionsIntoStore(params: {
  existingIds: ReadonlySet<string>
  sourceDir?: string
  targetSessionsDir?: string
}): Promise<ImportSessionsResult> {
  const { existingIds, sourceDir, targetSessionsDir = paths.sessionsDir() } = params
  const seen = new Set<string>(existingIds)
  const importedSessions: { meta: SessionMeta; seq: number }[] = []
  let skipped = 0

  const importNativeBackupIndex = async (sessionsRoot: string): Promise<boolean> => {
    if (resolve(sessionsRoot).toLowerCase() === resolve(targetSessionsDir).toLowerCase()) {
      return false
    }
    const indexPath = join(sessionsRoot, 'index.json')
    if (!existsSync(indexPath)) return false
    const idx = await readJson<{ version?: number; sessions?: SessionMeta[]; seq?: Record<string, number> }>(indexPath, {})
    if (!Array.isArray(idx.sessions)) return false

    for (const stored of idx.sessions) {
      if (!stored || !isSafeId(stored.id) || typeof stored.cwd !== 'string') continue
      if (seen.has(stored.id)) {
        skipped += 1
        continue
      }
      const srcDir = join(sessionsRoot, stored.id)
      const srcLog = join(srcDir, 'log.jsonl')
      if (!existsSync(srcLog)) continue

      const destDir = join(targetSessionsDir, stored.id)
      await mkdir(destDir, { recursive: true })
      await cp(srcDir, destDir, { recursive: true, force: true })

      const meta: SessionMeta = {
        ...stored,
        status: 'idle',
        lastError: null
      }
      seen.add(meta.id)
      importedSessions.push({ meta, seq: idx.seq?.[meta.id] ?? 1 })
    }
    return true
  }

  if (sourceDir) {
    const resolved = resolve(sourceDir)
    const handledDirect = await importNativeBackupIndex(resolved)
    if (!handledDirect) {
      await importNativeBackupIndex(join(resolved, 'sessions'))
    }
  } else {
    // Check only DRE Code's own sibling dev/prod userData directory (`%APPDATA%/dre-code/sessions`)
    const appDataParent = dirname(paths.userData())
    for (const altName of ['dre-code', 'DRE Code']) {
      await importNativeBackupIndex(join(appDataParent, altName, 'sessions'))
    }
  }

  return {
    imported: importedSessions.length,
    skipped,
    sessions: importedSessions
  }
}
