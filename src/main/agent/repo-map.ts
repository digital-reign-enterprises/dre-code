// Lightweight, mtime-cached Workspace Repo Map & Smart Conversation Compressor.
// Helps both cloud and small-context local models (LM Studio / Ollama) locate key
// files and symbols on the first turn without burning tokens grepping.

import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

export interface RepoMapOptions {
  cwd: string
  additionalDirs?: readonly string[]
  maxChars: number
  queryHint?: string
}

export interface RepoMapResult {
  markdown: string
  fileCount: number
  totalIndexed: number
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  'release',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.cache',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'vendor',
  '.turbo'
])

const SOURCE_EXTS = new Set([
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs',
  '.html', '.htm', '.css', '.scss',
  '.json', '.md', '.yml', '.yaml'
])

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'have',
  'will', 'what', 'when', 'where', 'which', 'about', 'make', 'create', 'update',
  'build', 'add', 'fix', 'please', 'could', 'would', 'should', 'using', 'there'
])

const MAX_WALK_DEPTH = 5
const MAX_INDEX_FILES = 250
const MAX_SOURCE_BYTES = 200 * 1024

interface CachedEntry {
  mtimeMs: number
  size: number
  symbols: string[]
}

const fileCache = new Map<string, CachedEntry>()

function uniquePush(list: string[], value: string, limit: number): void {
  const clean = value.trim()
  if (!clean || list.length >= limit || list.includes(clean)) return
  list.push(clean)
}

function extractSymbolsForContent(relPath: string, content: string): string[] {
  const ext = extname(relPath).toLowerCase()
  const base = basename(relPath).toLowerCase()
  const symbols: string[] = []

  if (base === 'package.json') {
    try {
      const pkg = JSON.parse(content) as { scripts?: Record<string, unknown> }
      if (pkg.scripts && typeof pkg.scripts === 'object') {
        const keys = Object.keys(pkg.scripts).slice(0, 8)
        if (keys.length > 0) symbols.push(`scripts: ${keys.join(', ')}`)
      }
    } catch {
      // ignore invalid JSON
    }
    return symbols
  }

  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts' || ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
    const exportRe = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
    let m: RegExpExecArray | null
    while ((m = exportRe.exec(content)) !== null && symbols.length < 10) {
      uniquePush(symbols, m[1], 10)
    }
    if (symbols.length === 0) {
      const topRe = /^(?:async\s+)?(?:function\*?|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm
      while ((m = topRe.exec(content)) !== null && symbols.length < 10) {
        uniquePush(symbols, m[1], 10)
      }
    }
    return symbols
  }

  if (ext === '.py') {
    const pyRe = /^(?:class|(?:async\s+)?def)\s+([A-Za-z_][A-Za-z0-9_]*)/gm
    let m: RegExpExecArray | null
    while ((m = pyRe.exec(content)) !== null && symbols.length < 10) {
      uniquePush(symbols, m[1], 10)
    }
    return symbols
  }

  if (ext === '.go') {
    const goFuncRe = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)/gm
    const goTypeRe = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)\b/gm
    let m: RegExpExecArray | null
    while ((m = goTypeRe.exec(content)) !== null && symbols.length < 10) uniquePush(symbols, m[1], 10)
    while ((m = goFuncRe.exec(content)) !== null && symbols.length < 10) uniquePush(symbols, m[1], 10)
    return symbols
  }

  if (ext === '.rs') {
    const rsRe = /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/gm
    let m: RegExpExecArray | null
    while ((m = rsRe.exec(content)) !== null && symbols.length < 10) {
      uniquePush(symbols, m[1], 10)
    }
    return symbols
  }

  if (ext === '.html' || ext === '.htm') {
    const titleMatch = /<title[^>]*>([^<]{1,60})<\/title>/i.exec(content)
    if (titleMatch?.[1]?.trim()) uniquePush(symbols, `title:"${titleMatch[1].trim()}"`, 10)

    const srcRe = /<(?:script|link)\b[^>]*(?:src|href)=["']([^"'#?]+)["']/gi
    let m: RegExpExecArray | null
    while ((m = srcRe.exec(content)) !== null && symbols.length < 6) {
      if (!/^https?:\/\//i.test(m[1])) uniquePush(symbols, m[1], 10)
    }

    const idRe = /\bid=["']([A-Za-z][A-Za-z0-9_-]{1,32})["']/g
    let idCount = 0
    while ((m = idRe.exec(content)) !== null && idCount < 5 && symbols.length < 10) {
      uniquePush(symbols, `#${m[1]}`, 10)
      idCount += 1
    }
    return symbols
  }

  if (ext === '.css' || ext === '.scss') {
    const varRe = /(--[a-zA-Z0-9_-]{2,32})\s*:/g
    let m: RegExpExecArray | null
    while ((m = varRe.exec(content)) !== null && symbols.length < 4) {
      uniquePush(symbols, m[1], 6)
    }
    const selRe = /^([.#][A-Za-z][A-Za-z0-9_-]{1,32})\s*\{/gm
    while ((m = selRe.exec(content)) !== null && symbols.length < 6) {
      uniquePush(symbols, m[1], 6)
    }
    return symbols
  }

  return symbols
}

async function readSymbolsCached(absPath: string, relPath: string): Promise<string[] | null> {
  let info
  try {
    info = await stat(absPath)
    if (!info.isFile() || info.size > MAX_SOURCE_BYTES) return null
  } catch {
    return null
  }

  const cached = fileCache.get(absPath)
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cached.symbols
  }

  let buf: Buffer
  try {
    buf = await readFile(absPath)
  } catch {
    return null
  }
  if (buf.subarray(0, 4096).includes(0)) return null

  const text = buf.toString('utf8')
  const symbols = extractSymbolsForContent(relPath, text)
  if (fileCache.size > 1500) fileCache.clear()
  fileCache.set(absPath, { mtimeMs: info.mtimeMs, size: info.size, symbols })
  return symbols
}

function tokenizeQuery(queryHint?: string): string[] {
  if (!queryHint) return []
  const tokens = queryHint.toLowerCase().match(/[a-z0-9_.-]{3,}/g) ?? []
  const unique: string[] = []
  for (const t of tokens) {
    if (STOP_WORDS.has(t) || unique.includes(t)) continue
    unique.push(t)
    if (unique.length >= 18) break
  }
  return unique
}

function scoreEntry(relPath: string, symbols: string[], keywords: string[]): number {
  const lowerPath = relPath.toLowerCase()
  const base = basename(lowerPath)
  const depth = relPath.split('/').length
  let score = Math.max(0, 12 - depth * 2)

  if (base === 'package.json' || base === 'readme.md' || /^index\.[a-z]+$/.test(base) || /^main\.[a-z]+$/.test(base) || /^app\.[a-z]+$/.test(base)) {
    score += 18
  }
  if (symbols.length > 0) score += 4

  const joinedSyms = symbols.join(' ').toLowerCase()
  for (const kw of keywords) {
    if (base.includes(kw)) score += 35
    else if (lowerPath.includes(kw)) score += 22
    if (joinedSyms.includes(kw)) score += 16
  }
  return score
}

export async function buildRepoMap(options: RepoMapOptions): Promise<RepoMapResult> {
  const { cwd, additionalDirs = [], maxChars, queryHint } = options
  const candidates: { absPath: string; relPath: string }[] = []

  const walk = async (root: string, relPrefix: string, displayPrefix: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH || candidates.length >= MAX_INDEX_FILES) return
    const dirPath = relPrefix ? join(root, relPrefix) : root
    const entries = await readdir(dirPath, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (candidates.length >= MAX_INDEX_FILES) break
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
        await walk(root, nextRel, displayPrefix, depth + 1)
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase()
        if (!SOURCE_EXTS.has(ext) && entry.name !== 'Dockerfile' && entry.name !== 'Makefile') continue
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
        candidates.push({
          absPath: join(root, rel),
          relPath: `${displayPrefix}${rel}`
        })
      }
    }
  }

  await walk(cwd, '', '', 0)
  for (const extraDir of additionalDirs) {
    if (candidates.length >= MAX_INDEX_FILES) break
    const prefix = `${basename(extraDir)}/`
    await walk(extraDir, '', prefix, 0)
  }

  if (candidates.length === 0) {
    return { markdown: '', fileCount: 0, totalIndexed: 0 }
  }

  const keywords = tokenizeQuery(queryHint)
  const indexed: { relPath: string; symbols: string[]; score: number }[] = []

  for (const item of candidates) {
    const syms = await readSymbolsCached(item.absPath, item.relPath)
    if (syms === null) continue
    indexed.push({
      relPath: item.relPath,
      symbols: syms,
      score: scoreEntry(item.relPath, syms, keywords)
    })
  }

  if (indexed.length === 0) {
    return { markdown: '', fileCount: 0, totalIndexed: 0 }
  }

  indexed.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath))

  const lines: string[] = []
  const headerReserve = 72
  let used = headerReserve
  for (const entry of indexed) {
    const line =
      entry.symbols.length > 0 ? `- ${entry.relPath}: ${entry.symbols.join(', ')}` : `- ${entry.relPath}`
    if (used + line.length + 1 > maxChars && lines.length > 0) break
    lines.push(line)
    used += line.length + 1
  }

  const header = `## Workspace Repo Map (showing ${lines.length} of ${indexed.length} files)`
  const markdown = `${header}\n${lines.join('\n')}`
  return {
    markdown: markdown.length > maxChars ? markdown.slice(0, maxChars) : markdown,
    fileCount: lines.length,
    totalIndexed: indexed.length
  }
}

/**
 * Collapses bulky fenced code blocks and verbose tool outputs in older conversation turns
 * (keeping the most recent 4 turns verbatim) when estimated prompt tokens exceed 35% of `contextWindow`.
 */
export function compressConversationForBudget<T extends { role: 'user' | 'assistant'; text: string }>(
  turns: readonly T[],
  contextWindow: number
): T[] {
  if (turns.length <= 4) return [...turns]

  let totalChars = 0
  for (const t of turns) totalChars += t.text.length
  const estimatedTokens = Math.ceil(totalChars / 3.6)
  if (estimatedTokens <= contextWindow * 0.35) {
    return [...turns]
  }

  const keepRecentFrom = turns.length - 4
  return turns.map((turn, idx) => {
    if (idx >= keepRecentFrom) return turn

    let text = turn.text.replace(/```([A-Za-z0-9_.:/-]*)\n([\s\S]*?)```/g, (full, lang: string, body: string) => {
      const lineCount = body.split('\n').length
      if (lineCount <= 18 && body.length <= 900) return full
      return `\`\`\`${lang}\n// [compressed: ${lineCount} lines omitted — use Read to inspect current file]\n\`\`\``
    })

    text = text.replace(/^\(Completed ([A-Za-z0-9_-]+): ([\s\S]*?)\)$/gm, (full, toolName: string, detail: string) => {
      if (detail.length <= 180) return full
      return `(Completed ${toolName}: ${detail.slice(0, 180)}…)`
    })

    return text === turn.text ? turn : { ...turn, text }
  })
}
