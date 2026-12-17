// File access for the Files pane and the composer's @-mentions. Every path comes
// in relative to a session folder and is checked before it touches the disk.

import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { DirEntry, FileContent } from '@shared/types'
import { findExecutable } from '../util/which'

const MAX_ENTRIES = 2000
const MAX_TEXT_BYTES = 1024 * 1024
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const SNIFF_BYTES = 8192
const WALK_LIMIT = 20_000
const LIST_CACHE_MS = 5000

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp'
}

const OUTSIDE = 'Path is outside the session folder.'

/** Forward slashes on every platform: a `\` from a Windows-style path is a separator, never part of a name. */
function toForward(path: string): string {
  return path.replace(/\\/g, '/')
}

function fold(path: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function extensionOf(path: string): string {
  const name = basename(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/** Scores how well `query` matches `path` as a case-insensitive subsequence; null means no match. */
export function fuzzyScore(path: string, query: string): number | null {
  const p = path.toLowerCase()
  const q = query.toLowerCase()
  if (q.length === 0) return 0
  const nameStart = p.lastIndexOf('/') + 1
  const name = p.slice(nameStart)

  let score = 0
  let from = 0
  let run = 0
  for (let i = 0; i < q.length; i++) {
    const found = p.indexOf(q[i], from)
    if (found < 0) return null
    run = found === from && i > 0 ? run + 1 : 0
    score += 1 + run * 2
    const before = found === 0 ? '/' : p[found - 1]
    if (before === '/' || before === '-' || before === '_' || before === '.') score += 3
    from = found + 1
  }
  if (name.startsWith(q)) score += 120
  else if (name.includes(q)) score += 80
  else if (p.includes(q)) score += 40
  else {
    // subsequence entirely inside the file name
    let cursor = 0
    for (const char of q) {
      cursor = name.indexOf(char, cursor)
      if (cursor < 0) break
      cursor += 1
    }
    if (cursor > 0) score += 30
  }
  return score - p.length * 0.05
}

export class FileService {
  private readonly listCache = new Map<string, { at: number; files: string[] }>()

  invalidateCache(root?: string): void {
    if (!root) {
      this.listCache.clear()
      return
    }
    this.listCache.delete(resolve(root))
  }

  /** Absolute path inside `root`. Throws for escapes: absolute or drive paths, "..", and symlinks leading out. */
  resolveInside(root: string, relPath: string): string {
    if (typeof relPath !== 'string' || relPath.includes('\0')) throw new Error(OUTSIDE)
    const absRoot = resolve(root)
    // Same rules on every OS: `src\a.ts` means src/a.ts, and `\\server\share` is caught below as an absolute path.
    const normalized = toForward(relPath)
    if (normalized === '' || normalized === '.') return absRoot
    if (
      isAbsolute(normalized) ||
      normalized.startsWith('/') ||
      /^[A-Za-z]:/.test(normalized) ||
      (process.platform === 'win32' && normalized.includes(':'))
    ) {
      throw new Error(OUTSIDE)
    }
    const target = resolve(absRoot, normalized)
    if (!isInside(absRoot, target)) throw new Error(OUTSIDE)
    try {
      const realTarget = realpathSync.native(target)
      const realRoot = realpathSync.native(absRoot)
      if (!isInside(fold(realRoot), fold(realTarget))) throw new Error(OUTSIDE)
    } catch (error) {
      if (error instanceof Error && error.message === OUTSIDE) throw error
      // The target does not exist yet; the lexical check above is all there is to do.
    }
    return target
  }

  async listDir(root: string, relPath: string): Promise<DirEntry[]> {
    const abs = this.resolveInside(root, relPath)
    const entries = await readdir(abs, { withFileTypes: true })
    const prefix = relPath === '' || relPath === '.' ? '' : `${toForward(relPath).replace(/\/+$/, '')}/`
    const result: DirEntry[] = []
    for (const entry of entries) {
      if (entry.name === '.git') continue
      let type: 'file' | 'dir' | null = null
      if (entry.isDirectory()) type = 'dir'
      else if (entry.isFile()) type = 'file'
      else if (entry.isSymbolicLink()) {
        try {
          type = (await stat(resolve(abs, entry.name))).isDirectory() ? 'dir' : 'file'
        } catch {
          type = null // dangling link
        }
      }
      if (type) result.push({ name: entry.name, path: `${prefix}${entry.name}`, type })
    }
    result.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name)
    })
    return result.slice(0, MAX_ENTRIES)
  }

  async readFile(root: string, relPath: string): Promise<FileContent> {
    const abs = this.resolveInside(root, relPath)
    const path = toForward(relPath)
    let info
    try {
      info = await stat(abs)
    } catch {
      return { path, kind: 'missing', size: 0 }
    }
    if (!info.isFile()) return { path, kind: 'missing', size: 0 }

    const mime = IMAGE_MIME[extensionOf(path)]
    if (mime) {
      if (info.size > MAX_IMAGE_BYTES) return { path, kind: 'too_large', size: info.size }
      const data = await readFile(abs)
      return { path, kind: 'image', size: info.size, dataUrl: `data:${mime};base64,${data.toString('base64')}` }
    }

    const handle = await open(abs, 'r')
    try {
      const head = Buffer.alloc(Math.min(SNIFF_BYTES, info.size))
      if (head.length > 0) await handle.read(head, 0, head.length, 0)
      if (head.includes(0)) return { path, kind: 'binary', size: info.size }
    } finally {
      await handle.close()
    }
    if (info.size > MAX_TEXT_BYTES) return { path, kind: 'too_large', size: info.size }
    return { path, kind: 'text', size: info.size, text: (await readFile(abs)).toString('utf8') }
  }

  async searchFiles(root: string, query: string, limit: number): Promise<string[]> {
    const files = await this.fileList(root)
    const trimmed = query.trim()
    if (trimmed === '') return files.slice(0, limit)
    const scored: { path: string; score: number }[] = []
    for (const path of files) {
      const score = fuzzyScore(path, trimmed)
      if (score !== null) scored.push({ path, score })
    }
    scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
    return scored.slice(0, limit).map((entry) => entry.path)
  }

  private async fileList(root: string): Promise<string[]> {
    const key = resolve(root)
    const cached = this.listCache.get(key)
    if (cached && Date.now() - cached.at < LIST_CACHE_MS) return cached.files
    let files = await this.gitFiles(key)
    if (!files) files = await this.walk(key)
    files.sort((a, b) => a.localeCompare(b))
    this.listCache.set(key, { at: Date.now(), files })
    return files
  }

  private gitFiles(root: string): Promise<string[] | null> {
    const executable = findExecutable('git')
    if (!executable) return Promise.resolve(null)
    return new Promise((done) => {
      execFile(
        executable,
        ['-c', 'core.quotepath=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
        { cwd: root, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 20_000, encoding: 'utf8' },
        (error, stdout) => {
          if (error) return done(null)
          const files = stdout.split('\0').filter((entry) => entry.length > 0)
          done([...new Set(files)])
        }
      )
    })
  }

  private async walk(root: string): Promise<string[]> {
    const files: string[] = []
    const queue: string[] = ['']
    while (queue.length > 0 && files.length < WALK_LIMIT) {
      const dir = queue.shift() as string
      let entries
      try {
        entries = await readdir(resolve(root, dir), { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue
        const path = dir === '' ? entry.name : `${dir}/${entry.name}`
        if (entry.isDirectory()) queue.push(path)
        else if (entry.isFile() || entry.isSymbolicLink()) {
          files.push(path)
          if (files.length >= WALK_LIMIT) break
        }
      }
    }
    return files
  }
}
