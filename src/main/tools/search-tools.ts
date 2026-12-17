import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { basename, relative, resolve } from 'node:path'
import { z } from 'zod'
import { displayPath } from '@shared/tools'
import type { FileService } from '../services/files'
import { findExecutable } from '../util/which'
import { resolveSessionPath, type WorkspaceToolDefinition } from './types'

const MAX_GLOB_MATCHES = 400
const MAX_GREP_MATCHES = 250
const MAX_GREP_FILE_BYTES = 1024 * 1024

/** Converts a standard glob (`**`, `*`, `?`, `{a,b}`) into a RegExp against forward-slash relative paths. */
export function globToRegExp(glob: string): RegExp {
  const norm = glob.replace(/\\/g, '/').replace(/^\.\//, '')
  let regex = '^'
  let i = 0
  while (i < norm.length) {
    const ch = norm[i]
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          regex += '(?:.*/)?'
          i += 3
          continue
        }
        regex += '.*'
        i += 2
        continue
      }
      regex += '[^/]*'
      i += 1
      continue
    }
    if (ch === '?') {
      regex += '[^/]'
      i += 1
      continue
    }
    if (ch === '{') {
      const end = norm.indexOf('}', i + 1)
      if (end > i + 1) {
        const parts = norm
          .slice(i + 1, end)
          .split(',')
          .map((part) => part.replace(/[.+^$|()[\]\\]/g, '\\$&'))
        regex += `(?:${parts.join('|')})`
        i = end + 1
        continue
      }
    }
    if ('/+^$.|()[]\\'.includes(ch)) regex += ch === '/' ? '/' : `\\${ch}`
    else regex += ch
    i += 1
  }
  regex += '$'
  return new RegExp(regex, process.platform === 'win32' ? 'i' : '')
}

function runRipgrep(rg: string, args: string[], cwd: string, signal: AbortSignal): Promise<string | null> {
  return new Promise((done) => {
    execFile(
      rg,
      args,
      { cwd, windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 15_000, signal, encoding: 'utf8' },
      (error, stdout) => {
        if (!error) return done(stdout)
        const code = (error as { code?: unknown }).code
        // Exit code 1 means zero matches in ripgrep.
        if (code === 1) return done('')
        done(null)
      }
    )
  })
}

export function createSearchTools(files: FileService): WorkspaceToolDefinition[] {
  const globTool: WorkspaceToolDefinition = {
    name: 'Glob',
    description: 'Find files in the workspace matching a glob pattern (for example `**/*.tsx` or `src/**/*.ts`).',
    schema: z.object({
      pattern: z.string().describe('Glob pattern to match against relative file paths.'),
      path: z.string().optional().describe('Optional subdirectory inside the workspace to search.')
    }),
    async execute(input, ctx) {
      const pattern = String(input.pattern ?? '').trim()
      if (!pattern) return { text: 'pattern is required.', isError: true }
      const matcher = globToRegExp(pattern)
      const baseMatcher = !pattern.includes('/') ? globToRegExp(`**/${pattern}`) : null

      if (input.path) {
        const searchRoot = resolveSessionPath(files, ctx.cwd, String(input.path), ctx.additionalDirs)
        const all = await files.searchFiles(searchRoot, '', 20_000)
        const matched = all.filter((entry) => matcher.test(entry) || (baseMatcher ? baseMatcher.test(entry) : false))
        const shown = matched.slice(0, MAX_GLOB_MATCHES).map((entry) => displayPath(resolve(searchRoot, entry), ctx.cwd))
        if (shown.length === 0) return { text: 'No matching files found.' }
        const more = matched.length > MAX_GLOB_MATCHES ? `\n... (${matched.length - MAX_GLOB_MATCHES} more matches)` : ''
        return { text: shown.join('\n') + more }
      }

      const roots = [resolve(ctx.cwd), ...(ctx.additionalDirs ?? []).map((d) => resolve(d))]
      const collected: string[] = []
      for (let r = 0; r < roots.length; r++) {
        const root = roots[r]
        const all = await files.searchFiles(root, '', 20_000).catch(() => [])
        const matched = all.filter((entry) => matcher.test(entry) || (baseMatcher ? baseMatcher.test(entry) : false))
        for (const entry of matched) {
          collected.push(r === 0 ? entry : `${basename(root)}/${entry}`)
        }
      }
      const shown = collected.slice(0, MAX_GLOB_MATCHES)
      if (shown.length === 0) return { text: 'No matching files found.' }
      const more = collected.length > MAX_GLOB_MATCHES ? `\n... (${collected.length - MAX_GLOB_MATCHES} more matches)` : ''
      return { text: shown.join('\n') + more }
    }
  }

  const grepTool: WorkspaceToolDefinition = {
    name: 'Grep',
    description: 'Search file contents in the workspace using a regular expression.',
    schema: z.object({
      pattern: z.string().describe('Regular expression pattern to search for.'),
      path: z.string().optional().describe('Optional file or subdirectory inside the workspace to search.'),
      glob: z.string().optional().describe('Optional glob filter such as `*.ts`.'),
      ignore_case: z.boolean().optional().describe('Case-insensitive matching.')
    }),
    async execute(input, ctx) {
      const pattern = String(input.pattern ?? '')
      if (!pattern) return { text: 'pattern is required.', isError: true }
      const target = input.path ? resolveSessionPath(files, ctx.cwd, String(input.path), ctx.additionalDirs) : resolve(ctx.cwd)
      const extraTargets = !input.path ? (ctx.additionalDirs ?? []).map((d) => resolve(d)) : []
      const ignoreCase = input.ignore_case === true
      const globFilter = typeof input.glob === 'string' && input.glob.trim() ? input.glob.trim() : null

      // Try ripgrep first when available for speed.
      const rg = findExecutable('rg')
      if (rg) {
        const args = ['--line-number', '--no-heading', '--color=never', '--max-columns=300', '--max-count=50']
        if (ignoreCase) args.push('-i')
        if (globFilter) args.push('--glob', globFilter)
        args.push('--', pattern, target, ...extraTargets)
        const out = await runRipgrep(rg, args, ctx.cwd, ctx.signal)
        if (out !== null) {
          if (!out.trim()) return { text: 'No matches found.' }
          const lines = out
            .trimEnd()
            .split(/\r?\n/)
            .slice(0, MAX_GREP_MATCHES)
            .map((line) => {
              // Relativize leading path when possible.
              const norm = line.replace(/\\/g, '/')
              const cwdNorm = resolve(ctx.cwd).replace(/\\/g, '/').replace(/\/+$/, '')
              return norm.toLowerCase().startsWith(`${cwdNorm.toLowerCase()}/`) ? norm.slice(cwdNorm.length + 1) : line
            })
          return { text: lines.join('\n') }
        }
      }

      // Pure-Node fallback so Grep works everywhere without external binaries.
      let regex: RegExp
      try {
        regex = new RegExp(pattern, ignoreCase ? 'i' : '')
      } catch (err) {
        return { text: `Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`, isError: true }
      }

      let candidateFiles: string[] = []
      const targetInfo = await stat(target).catch(() => null)
      if (!targetInfo) return { text: `Path does not exist: ${displayPath(target, ctx.cwd)}`, isError: true }

      if (targetInfo.isFile()) {
        candidateFiles = [target]
      } else {
        const list = await files.searchFiles(target, '', 5000)
        const globRegex = globFilter ? globToRegExp(globFilter.includes('/') ? globFilter : `**/${globFilter}`) : null
        candidateFiles = list
          .filter((rel) => !globRegex || globRegex.test(rel))
          .map((rel) => resolve(target, rel))
      }

      const hits: string[] = []
      for (const absFile of candidateFiles) {
        if (ctx.signal.aborted) break
        if (hits.length >= MAX_GREP_MATCHES) break
        try {
          const info = await stat(absFile)
          if (!info.isFile() || info.size > MAX_GREP_FILE_BYTES) continue
          const buf = await readFile(absFile)
          if (buf.subarray(0, 4096).includes(0)) continue
          const relLabel = displayPath(absFile, ctx.cwd)
          const lines = buf.toString('utf8').split(/\r?\n/)
          for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
            if (regex.test(lines[lineIdx])) {
              const snippet = lines[lineIdx].length > 300 ? `${lines[lineIdx].slice(0, 300)}…` : lines[lineIdx]
              hits.push(`${relLabel}:${lineIdx + 1}:${snippet}`)
              if (hits.length >= MAX_GREP_MATCHES) break
            }
          }
        } catch {
          // unreadable file; skip
        }
      }

      return { text: hits.length > 0 ? hits.join('\n') : 'No matches found.' }
    }
  }

  return [globTool, grepTool]
}
