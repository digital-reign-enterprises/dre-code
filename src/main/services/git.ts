// Git access for the Changes pane and worktree-per-session isolation.
// git is always run with execFile (never through a shell), paths always come after
// a "--" separator, and literal pathspecs are forced so a file name can never act
// as pathspec magic.

import { execFile, spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { lstat, mkdir, readFile, readlink, rm } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { diffTexts, parseUnifiedDiff } from '@shared/diff'
import type {
  FileDiff,
  GitBranchList,
  GitChangeStatus,
  GitCommitResult,
  GitDiffScope,
  GitFileChange,
  GitPrInput,
  GitPrResult,
  GitStatus,
  GitSyncResult,
  WorktreeCompareInfo,
  WorktreeMergeResult
} from '@shared/types'
import { findExecutable } from '../util/which'

const MAX_DIFF_BYTES = 512 * 1024
const MAX_FILES = 5000
const MAX_UNTRACKED_COUNTED = 50
const UNTRACKED_COUNT_BYTES = 256 * 1024
const SNIFF_BYTES = 8192

interface GitResult {
  code: number
  stdout: string
  stderr: string
  /** git is not installed or the folder does not exist. */
  missing: boolean
  /** Output exceeded the buffer. */
  overflow: boolean
}

function git(args: string[], cwd: string, maxBuffer = 48 * 1024 * 1024): Promise<GitResult> {
  const executable = findExecutable('git')
  if (!executable) {
    return Promise.resolve({ code: -1, stdout: '', stderr: 'git is not installed.', missing: true, overflow: false })
  }
  return new Promise((done) => {
    execFile(
      executable,
      ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args],
      {
        cwd,
        windowsHide: true,
        maxBuffer,
        timeout: 30_000,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
          GIT_LITERAL_PATHSPECS: '1',
          LC_ALL: 'C'
        }
      },
      (error, stdout, stderr) => {
        if (!error) return done({ code: 0, stdout, stderr, missing: false, overflow: false })
        const failure = error as NodeJS.ErrnoException & { code?: string | number }
        done({
          code: typeof failure.code === 'number' ? failure.code : -1,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' && stderr ? stderr : failure.message,
          missing: failure.code === 'ENOENT',
          overflow: failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        })
      }
    )
  })
}

function gitWithStdin(args: string[], cwd: string, stdinText: string): Promise<GitResult> {
  const executable = findExecutable('git')
  if (!executable) {
    return Promise.resolve({ code: -1, stdout: '', stderr: 'git is not installed.', missing: true, overflow: false })
  }
  return new Promise((done) => {
    const child = spawn(executable, ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args], {
      cwd,
      windowsHide: true,
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        GIT_LITERAL_PATHSPECS: '1',
        LC_ALL: 'C'
      }
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
    }, 30_000)
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      const failure = error as NodeJS.ErrnoException
      done({
        code: -1,
        stdout,
        stderr: stderr || failure.message,
        missing: failure.code === 'ENOENT',
        overflow: false
      })
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      done({ code: typeof code === 'number' ? code : -1, stdout, stderr, missing: false, overflow: false })
    })
    child.stdin?.end(stdinText, 'utf8')
  })
}

export function sanitizeRemoteUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  return trimmed.replace(/^(https?:\/\/)[^/@\s]+@/i, '$1')
}

export function extractFirstUrl(text: string): string | null {
  const match = /https?:\/\/[^\s<>"'`]+/.exec(text)
  return match ? match[0] : null
}

/**
 * Extracts a single hunk (0-based index) along with its unified diff file header
 * so `git apply` can stage, unstage, or revert just that hunk.
 */
export function buildSingleHunkPatch(rawDiff: string, hunkIndex: number): string | null {
  if (!Number.isInteger(hunkIndex) || hunkIndex < 0 || !rawDiff.trim()) return null
  const lines = rawDiff.split('\n')
  const headerLines: string[] = []
  const hunks: string[][] = []
  let currentHunk: string[] | null = null

  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      if (currentHunk) hunks.push(currentHunk)
      currentHunk = [line]
      continue
    }
    if (currentHunk) {
      if (line.startsWith('diff --git ')) break
      currentHunk.push(line)
    } else {
      headerLines.push(line)
    }
  }
  if (currentHunk) hunks.push(currentHunk)

  const target = hunks[hunkIndex]
  if (!target || headerLines.length === 0) return null

  // Preserve original trailing newline semantics so git apply accepts the patch cleanly.
  const combined = [...headerLines, ...target]
  while (combined.length > 0 && combined[combined.length - 1] === '') {
    combined.pop()
  }
  return `${combined.join('\n')}\n`
}

/** Forward slashes on every platform: a `\` from a Windows-style path is a separator, never part of a name. */
function toForward(path: string): string {
  return path.replace(/\\/g, '/')
}

function fold(path: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path
}

/**
 * The canonical spelling of an existing path: symlinks followed (macOS `/var` -> `/private/var`) and Windows 8.3
 * short names expanded (`RUNNER~1` -> `runneradmin`), so it compares equal to what git reports. Falls back to the
 * plain resolved path when the path does not exist.
 */
function canonical(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

function samePath(a: string, b: string): boolean {
  return fold(resolve(a)) === fold(resolve(b))
}

function isInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function firstFields(record: string, count: number): { fields: string[]; rest: string } {
  const fields: string[] = []
  let from = 0
  for (let i = 0; i < count; i++) {
    const space = record.indexOf(' ', from)
    if (space < 0) return { fields, rest: '' }
    fields.push(record.slice(from, space))
    from = space + 1
  }
  return { fields, rest: record.slice(from) }
}

function classify(x: string, y: string): GitChangeStatus {
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) return 'conflicted'
  if (x === 'R' || y === 'R' || x === 'C' || y === 'C') return 'renamed'
  if (x === 'D' || y === 'D') return 'deleted'
  if (x === 'A') return 'added'
  return 'modified'
}

interface ParsedStatus {
  branch: string | null
  oid: string | null
  hasUpstream: boolean
  ahead: number
  behind: number
  files: GitFileChange[]
}

export function parseStatusV2(raw: string): ParsedStatus {
  const parts = raw.split('\0')
  const parsed: ParsedStatus = { branch: null, oid: null, hasUpstream: false, ahead: 0, behind: 0, files: [] }
  for (let i = 0; i < parts.length; i++) {
    const record = parts[i]
    if (!record) continue
    if (record.startsWith('# ')) {
      const [, key, ...rest] = record.split(' ')
      const value = rest.join(' ')
      if (key === 'branch.head') parsed.branch = value
      else if (key === 'branch.oid') parsed.oid = value
      else if (key === 'branch.upstream' && value) parsed.hasUpstream = true
      else if (key === 'branch.ab') {
        const match = /^\+(\d+) -(\d+)$/.exec(value)
        if (match) {
          parsed.ahead = Number(match[1])
          parsed.behind = Number(match[2])
        }
      }
      continue
    }
    if (parsed.files.length >= MAX_FILES) continue
    const kind = record[0]
    if (kind === '?') {
      parsed.files.push({
        path: record.slice(2),
        status: 'untracked',
        staged: false,
        unstaged: true,
        additions: null,
        deletions: null
      })
    } else if (kind === '1') {
      const { fields, rest } = firstFields(record, 8)
      const xy = fields[1] ?? '..'
      parsed.files.push({
        path: rest,
        status: classify(xy[0], xy[1]),
        staged: xy[0] !== '.',
        unstaged: xy[1] !== '.',
        additions: null,
        deletions: null
      })
    } else if (kind === '2') {
      const { fields, rest } = firstFields(record, 9)
      const xy = fields[1] ?? '..'
      const oldPath = parts[++i] ?? undefined
      parsed.files.push({
        path: rest,
        ...(oldPath ? { oldPath } : {}),
        status: classify(xy[0], xy[1]) === 'conflicted' ? 'conflicted' : 'renamed',
        staged: xy[0] !== '.',
        unstaged: xy[1] !== '.',
        additions: null,
        deletions: null
      })
    } else if (kind === 'u') {
      const { rest } = firstFields(record, 10)
      parsed.files.push({
        path: rest,
        status: 'conflicted',
        staged: false,
        unstaged: true,
        additions: null,
        deletions: null
      })
    }
  }
  if (parsed.branch === '(detached)') parsed.branch = `HEAD detached at ${(parsed.oid ?? '').slice(0, 7) || 'unknown'}`
  return parsed
}

function parseNumstat(raw: string): Map<string, { additions: number | null; deletions: number | null }> {
  const result = new Map<string, { additions: number | null; deletions: number | null }>()
  const parts = raw.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[i])
    if (!match) continue
    const additions = match[1] === '-' ? null : Number(match[1])
    const deletions = match[2] === '-' ? null : Number(match[2])
    let path = match[3]
    if (path === '') {
      // rename: the next two fields are the old and the new path
      path = parts[i + 2] ?? ''
      i += 2
    }
    if (path) result.set(path, { additions, deletions })
  }
  return result
}

function emptyDiff(path: string, extra: Partial<FileDiff> = {}): FileDiff {
  return { path, binary: false, tooLarge: false, additions: 0, deletions: 0, hunks: [], ...extra }
}

export class GitService {
  constructor(private readonly worktreesDir: () => string) {}

  private async toplevel(cwd: string): Promise<string | null> {
    const result = await git(['rev-parse', '--show-toplevel'], cwd)
    if (result.code !== 0) return null
    const out = result.stdout.trim()
    return out ? resolve(out) : null
  }

  private async hasCommits(root: string): Promise<boolean> {
    return (await git(['rev-parse', '--verify', '--quiet', 'HEAD'], root)).code === 0
  }

  async status(cwd: string): Promise<GitStatus> {
    const notRepo: GitStatus = {
      isRepo: false,
      root: null,
      branch: null,
      ahead: 0,
      behind: 0,
      remoteUrl: null,
      hasUpstream: false,
      files: []
    }
    const root = await this.toplevel(cwd)
    if (!root) return notRepo

    const [result, remoteRes] = await Promise.all([
      git(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], root),
      git(['remote', 'get-url', 'origin'], root)
    ])
    const remoteUrl = remoteRes.code === 0 ? sanitizeRemoteUrl(remoteRes.stdout) : null
    if (result.code !== 0) return { ...notRepo, isRepo: true, root: toForward(root), remoteUrl }
    const parsed = parseStatusV2(result.stdout)

    if (parsed.oid && parsed.oid !== '(initial)' && parsed.files.length > 0) {
      const numstat = await git(['diff', '--numstat', '-z', '-M', 'HEAD'], root)
      if (numstat.code === 0) {
        const counts = parseNumstat(numstat.stdout)
        for (const file of parsed.files) {
          const found = counts.get(file.path)
          if (found) {
            file.additions = found.additions
            file.deletions = found.deletions
          }
        }
      }
    }
    await this.countUntracked(root, parsed.files)

    return {
      isRepo: true,
      root: toForward(root),
      branch: parsed.branch,
      ahead: parsed.ahead,
      behind: parsed.behind,
      remoteUrl,
      hasUpstream: parsed.hasUpstream,
      files: parsed.files
    }
  }

  private async countUntracked(root: string, files: GitFileChange[]): Promise<void> {
    let counted = 0
    for (const file of files) {
      if (file.status !== 'untracked') continue
      if (counted++ >= MAX_UNTRACKED_COUNTED) break
      try {
        const abs = resolve(root, file.path)
        const info = await lstat(abs)
        if (!info.isFile() || info.size > UNTRACKED_COUNT_BYTES) continue
        const data = await readFile(abs)
        if (data.subarray(0, SNIFF_BYTES).includes(0)) continue
        const text = data.toString('utf8')
        const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
        file.additions = lines
        file.deletions = 0
      } catch {
        // unreadable; leave the counts unknown
      }
    }
  }

  /** `path` is relative to the repository root, as returned by `status`. */
  async fileDiff(cwd: string, path: string, scope: GitDiffScope = 'all'): Promise<FileDiff> {
    const root = await this.toplevel(cwd)
    if (!root) throw new Error('This folder is not a git repository.')
    const rel = this.safeRelative(root, path)

    const base = ['diff', '--no-color', '--no-ext-diff']
    if (scope === 'staged') {
      const result = await git([...base, '--cached', '--', rel], root)
      if (result.overflow) return emptyDiff(rel, { tooLarge: true })
      if (result.stdout.length > MAX_DIFF_BYTES) return emptyDiff(rel, { tooLarge: true })
      const file = parseUnifiedDiff(result.stdout)[0]
      if (!file) return emptyDiff(rel)
      if (!file.path) file.path = rel
      return file
    }

    const others = await git(['ls-files', '--others', '--exclude-standard', '-z', '--', rel], root)
    if (others.code === 0 && others.stdout.split('\0').includes(rel)) return this.untrackedDiff(root, rel)

    if (scope === 'unstaged') {
      const result = await git([...base, '--', rel], root)
      if (result.overflow) return emptyDiff(rel, { tooLarge: true })
      if (result.stdout.length > MAX_DIFF_BYTES) return emptyDiff(rel, { tooLarge: true })
      const file = parseUnifiedDiff(result.stdout)[0]
      if (!file) return emptyDiff(rel)
      if (!file.path) file.path = rel
      return file
    }

    const hasHead = await this.hasCommits(root)
    let result = await git(hasHead ? [...base, '-M', 'HEAD', '--', rel] : [...base, '--cached', '--', rel], root)
    if (result.overflow) return emptyDiff(rel, { tooLarge: true })
    if (result.code === 0 && result.stdout === '' && !hasHead) result = await git([...base, '--', rel], root)
    if (result.overflow) return emptyDiff(rel, { tooLarge: true })

    // A staged rename shows up as a brand-new file unless the old path is named too.
    if (hasHead && /^new file mode/m.test(result.stdout)) {
      const status = await git(['status', '--porcelain=v2', '-z', '--untracked-files=no'], root)
      const origin = parseStatusV2(status.stdout).files.find((file) => file.path === rel)?.oldPath
      if (origin) {
        const renamed = await git([...base, '-M', 'HEAD', '--', origin, rel], root)
        if (renamed.code === 0 && renamed.stdout) result = renamed
      }
    }

    if (result.stdout.length > MAX_DIFF_BYTES) return emptyDiff(rel, { tooLarge: true })
    const file = parseUnifiedDiff(result.stdout)[0]
    if (!file) return emptyDiff(rel)
    if (!file.path) file.path = rel
    return file
  }

  private safeRelative(root: string, path: string): string {
    if (typeof path !== 'string' || path === '' || path.includes('\0')) throw new Error('Invalid file path.')
    const normalized = toForward(path) // same rules on every OS (see files.ts resolveInside)
    if (isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) throw new Error('Path is outside the repository.')
    const abs = resolve(root, normalized)
    if (!isInside(root, abs)) throw new Error('Path is outside the repository.')
    return toForward(relative(root, abs))
  }

  private async untrackedDiff(root: string, rel: string): Promise<FileDiff> {
    const abs = resolve(root, rel)
    let info
    try {
      info = await lstat(abs)
    } catch {
      return emptyDiff(rel)
    }
    if (info.isSymbolicLink()) {
      const target = await readlink(abs).catch(() => '')
      const { hunks, additions } = diffTexts('', `-> ${target}\n`)
      return emptyDiff(rel, { hunks, additions })
    }
    if (!info.isFile()) return emptyDiff(rel)
    if (info.size > MAX_DIFF_BYTES) return emptyDiff(rel, { tooLarge: true })
    const data = await readFile(abs)
    if (data.subarray(0, SNIFF_BYTES).includes(0)) return emptyDiff(rel, { binary: true })
    const { hunks, additions } = diffTexts('', data.toString('utf8'))
    return emptyDiff(rel, { hunks, additions })
  }

  // ------------------------------------------------------------ worktrees

  async createWorktree(
    repoDir: string,
    sessionId: string
  ): Promise<{ path: string; branch: string; repoRoot: string }> {
    const root = await this.toplevel(repoDir)
    if (!root) throw new Error('Worktrees need a git repository, and this folder is not one.')
    if (!(await this.hasCommits(root))) {
      throw new Error('This repository has no commits yet, so a worktree cannot be created. Make a first commit and try again.')
    }
    const short = sessionId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'session'
    const branch = `dre/${short}`
    const folder = join(this.worktreesDir(), `${basename(root)}-${short}`)
    await mkdir(this.worktreesDir(), { recursive: true })
    const added = await git(['worktree', 'add', '-b', branch, folder], root)
    if (added.code !== 0) {
      throw new Error(`Could not create the worktree: ${added.stderr.trim() || 'git reported an error.'}`)
    }
    // Keep working in the same subfolder of a monorepo, when it exists in the copy.
    // Compare canonical spellings: git's toplevel and the folder we were given can name the same place differently.
    const sub = relative(canonical(root), canonical(repoDir))
    const inner = sub && !sub.startsWith('..') ? join(folder, sub) : folder
    return { path: existsSync(inner) ? inner : folder, branch, repoRoot: root }
  }

  // ------------------------------------------------------------ interactive git actions

  private validateBranchName(raw: string): string {
    const clean = typeof raw === 'string' ? raw.trim() : ''
    if (
      !clean ||
      clean.length > 120 ||
      !/^[A-Za-z0-9._/-]+$/.test(clean) ||
      clean.startsWith('-') ||
      clean.startsWith('/') ||
      clean.endsWith('/') ||
      clean.includes('..') ||
      clean.includes('@{') ||
      clean.includes('//') ||
      clean.endsWith('.lock')
    ) {
      throw new Error('Invalid branch name.')
    }
    return clean
  }

  async initRepo(cwd: string): Promise<GitStatus> {
    const res = await git(['init'], cwd)
    if (res.code !== 0) throw new Error(res.stderr.trim() || 'Could not initialize git repository.')
    return this.status(cwd)
  }

  async stage(cwd: string, paths?: string[]): Promise<GitStatus> {
    const root = await this.toplevel(cwd)
    if (!root) throw new Error('This folder is not a git repository.')
    if (!paths || paths.length === 0) {
      const res = await git(['add', '-A'], root)
      if (res.code !== 0) throw new Error(res.stderr.trim() || 'Failed to stage changes.')
      return this.status(cwd)
    }
    const rels = paths.map((p) => this.safeRelative(root, p))
    const res = await git(['add', '--', ...rels], root)
    if (res.code !== 0) throw new Error(res.stderr.trim() || 'Failed to stage file.')
    return this.status(cwd)
  }

  async unstage(cwd: string, paths?: string[]): Promise<GitStatus> {
    const root = await this.toplevel(cwd)
    if (!root) throw new Error('This folder is not a git repository.')
    const hasHead = await this.hasCommits(root)
    if (!paths || paths.length === 0) {
      const args = hasHead ? ['reset', 'HEAD'] : ['rm', '--cached', '-r', '--', '.']
      const res = await git(args, root)
      if (res.code !== 0) throw new Error(res.stderr.trim() || 'Failed to unstage changes.')
      return this.status(cwd)
    }
    const rels = paths.map((p) => this.safeRelative(root, p))
    const args = hasHead ? ['reset', 'HEAD', '--', ...rels] : ['rm', '--cached', '--', ...rels]
    const res = await git(args, root)
    if (res.code !== 0) throw new Error(res.stderr.trim() || 'Failed to unstage file.')
    return this.status(cwd)
  }

  async discard(cwd: string, path: string): Promise<GitStatus> {
    const root = await this.toplevel(cwd)
    if (!root) throw new Error('This folder is not a git repository.')
    const rel = this.safeRelative(root, path)
    const others = await git(['ls-files', '--others', '--exclude-standard', '-z', '--', rel], root)
    if (others.code === 0 && others.stdout.split('\0').includes(rel)) {
      const abs = resolve(root, rel)
      if (!isInside(root, abs)) throw new Error('Path is outside the repository.')
      await rm(abs, { force: true })
      return this.status(cwd)
    }
    let res = await git(['checkout', '--', rel], root)
    if (res.code !== 0) {
      res = await git(['restore', '--worktree', '--', rel], root)
    }
    if (res.code !== 0) throw new Error(res.stderr.trim() || 'Failed to discard changes.')
    return this.status(cwd)
  }

  async stageHunk(cwd: string, path: string, hunkIndex: number): Promise<GitStatus> {
    const root = await this.toplevel(cwd)
    if (!root) throw new Error('This folder is not a git repository.')
    const rel = this.safeRelative(root, path)
    const raw = await git(['diff', '--no-color', '--no-ext-diff', '--', rel], root)
    if (raw.code !== 0) throw new Error(raw.stderr.trim() || 'Could not read diff for hunk.')
    const patch = buildSingleHunkPatch(raw.stdout, hunkIndex)
    if (!patch) throw new Error('Selected hunk is no longer available.')
    const applied = await gitWithStdin(['apply', '--cached', '--recount', '--whitespace=nowarn', '-'], root, patch)
    if (applied.code !== 0) throw new Error(applied.stderr.trim() || 'Failed to stage hunk.')
    return this.status(cwd)
  }

  async unstageHunk(cwd: string, path: string, hunkIndex: number): Promise<GitStatus> {
    const root = await this.toplevel(cwd)
    if (!root) throw new Error('This folder is not a git repository.')
    const rel = this.safeRelative(root, path)
    const raw = await git(['diff', '--cached', '--no-color', '--no-ext-diff', '--', rel], root)
    if (raw.code !== 0) throw new Error(raw.stderr.trim() || 'Could not read staged diff for hunk.')
    const patch = buildSingleHunkPatch(raw.stdout, hunkIndex)
    if (!patch) throw new Error('Selected staged hunk is no longer available.')
    const applied = await gitWithStdin(
      ['apply', '--cached', '--reverse', '--recount', '--whitespace=nowarn', '-'],
      root,
      patch
    )
    if (applied.code !== 0) throw new Error(applied.stderr.trim() || 'Failed to unstage hunk.')
    return this.status(cwd)
  }

  async discardHunk(cwd: string, path: string, hunkIndex: number): Promise<GitStatus> {
    const root = await this.toplevel(cwd)
    if (!root) throw new Error('This folder is not a git repository.')
    const rel = this.safeRelative(root, path)
    const raw = await git(['diff', '--no-color', '--no-ext-diff', '--', rel], root)
    if (raw.code !== 0) throw new Error(raw.stderr.trim() || 'Could not read diff for hunk.')
    const patch = buildSingleHunkPatch(raw.stdout, hunkIndex)
    if (!patch) throw new Error('Selected hunk is no longer available.')
    const applied = await gitWithStdin(['apply', '--reverse', '--recount', '--whitespace=nowarn', '-'], root, patch)
    if (applied.code !== 0) throw new Error(applied.stderr.trim() || 'Failed to revert hunk.')
    return this.status(cwd)
  }

  async push(cwd: string): Promise<GitSyncResult> {
    const st = await this.status(cwd)
    if (!st.isRepo || !st.root) throw new Error('This folder is not a git repository.')
    if (!st.remoteUrl) throw new Error('No "origin" remote is configured for this repository.')
    if (!st.branch || st.branch.startsWith('HEAD detached')) {
      throw new Error('Switch to a named branch before pushing.')
    }
    const args = st.hasUpstream ? ['push'] : ['push', '-u', 'origin', st.branch]
    const res = await git(args, st.root)
    const output = (res.stdout + '\n' + res.stderr).trim()
    if (res.code !== 0) throw new Error(res.stderr.trim() || res.stdout.trim() || 'git push failed.')
    return { ok: true, output: output || `Pushed ${st.branch}`, status: await this.status(cwd) }
  }

  async pull(cwd: string): Promise<GitSyncResult> {
    const st = await this.status(cwd)
    if (!st.isRepo || !st.root) throw new Error('This folder is not a git repository.')
    if (!st.remoteUrl) throw new Error('No "origin" remote is configured for this repository.')
    const res = await git(['pull', '--ff-only'], st.root)
    const output = (res.stdout + '\n' + res.stderr).trim()
    if (res.code !== 0) throw new Error(res.stderr.trim() || res.stdout.trim() || 'git pull failed.')
    return { ok: true, output: output || 'Up to date.', status: await this.status(cwd) }
  }

  async createPullRequest(cwd: string, input: GitPrInput): Promise<GitPrResult> {
    const root = await this.toplevel(cwd)
    if (!root) throw new Error('This folder is not a git repository.')
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (!title) throw new Error('Enter a pull request title.')
    const body = typeof input.body === 'string' ? input.body.trim() : ''
    const gh = findExecutable('gh')
    if (!gh) {
      throw new Error('GitHub CLI ("gh") was not found on PATH. Install GitHub CLI and run "gh auth login".')
    }
    const args = ['pr', 'create', '--title', title, '--body', body]
    if (input.draft) args.push('--draft')
    const result = await new Promise<GitResult>((done) => {
      execFile(
        gh,
        args,
        { cwd: root, windowsHide: true, timeout: 45_000, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (!error) return done({ code: 0, stdout, stderr, missing: false, overflow: false })
          const failure = error as NodeJS.ErrnoException & { code?: string | number }
          done({
            code: typeof failure.code === 'number' ? failure.code : -1,
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' && stderr ? stderr : failure.message,
            missing: failure.code === 'ENOENT',
            overflow: false
          })
        }
      )
    })
    const combined = `${result.stdout}\n${result.stderr}`.trim()
    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || 'gh pr create failed.')
    }
    return {
      url: extractFirstUrl(combined),
      output: combined || 'Pull request created.'
    }
  }

  async commit(cwd: string, message: string): Promise<GitCommitResult> {
    const root = await this.toplevel(cwd)
    if (!root) throw new Error('This folder is not a git repository.')
    const trimmed = typeof message === 'string' ? message.trim() : ''
    if (!trimmed) throw new Error('Enter a commit message.')
    const staged = await git(['diff', '--cached', '--name-only'], root)
    if (staged.code !== 0 || !staged.stdout.trim()) {
      throw new Error('Stage at least one file before committing.')
    }
    const res = await git(['commit', '-m', trimmed], root)
    if (res.code !== 0) throw new Error(res.stderr.trim() || res.stdout.trim() || 'Commit failed.')
    const head = await git(['rev-parse', '--short', 'HEAD'], root)
    return {
      hash: head.stdout.trim() || 'HEAD',
      summary: trimmed.split(/\r?\n/)[0].slice(0, 120),
      status: await this.status(cwd)
    }
  }

  async listBranches(cwd: string): Promise<GitBranchList> {
    const root = await this.toplevel(cwd)
    if (!root) return { current: null, branches: [] }
    const [headRes, listRes] = await Promise.all([
      git(['rev-parse', '--abbrev-ref', 'HEAD'], root),
      git(['for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', 'refs/heads'], root)
    ])
    const current = headRes.code === 0 ? headRes.stdout.trim() || null : null
    const branches =
      listRes.code === 0
        ? listRes.stdout
            .split(/\r?\n/)
            .map((b) => b.trim())
            .filter(Boolean)
        : []
    return { current, branches }
  }

  async switchBranch(cwd: string, branch: string, create = false): Promise<GitStatus> {
    const root = await this.toplevel(cwd)
    if (!root) throw new Error('This folder is not a git repository.')
    const clean = this.validateBranchName(branch)
    const res = await git(create ? ['checkout', '-b', clean] : ['checkout', clean], root)
    if (res.code !== 0) throw new Error(res.stderr.trim() || `Could not switch to branch ${clean}.`)
    return this.status(cwd)
  }

  async diffSummaryForCommit(cwd: string): Promise<{ files: string[]; diffExcerpt: string }> {
    const root = await this.toplevel(cwd)
    if (!root) return { files: [], diffExcerpt: '' }
    const stagedNames = await git(['diff', '--cached', '--name-only'], root)
    const hasStaged = stagedNames.code === 0 && Boolean(stagedNames.stdout.trim())
    if (hasStaged) {
      const diff = await git(['diff', '--cached', '--no-color', '--no-ext-diff'], root)
      return {
        files: stagedNames.stdout.split(/\r?\n/).filter(Boolean),
        diffExcerpt: diff.stdout.slice(0, 6000)
      }
    }
    const st = await this.status(cwd)
    const files = st.files.map((f) => `${f.status}: ${f.path}`)
    const hasHead = await this.hasCommits(root)
    const diff = hasHead ? await git(['diff', '--no-color', '--no-ext-diff', 'HEAD'], root) : { stdout: '' }
    return {
      files,
      diffExcerpt: diff.stdout.slice(0, 6000)
    }
  }

  async generateCommitDraft(cwd: string): Promise<string> {
    const st = await this.status(cwd)
    if (!st.isRepo || st.files.length === 0) return 'chore: update workspace'
    const targets = st.files.some((f) => f.staged) ? st.files.filter((f) => f.staged) : st.files
    const paths = targets.map((f) => f.path.toLowerCase())

    let prefix = 'chore'
    if (paths.every((p) => p.endsWith('.md') || p.includes('docs/'))) prefix = 'docs'
    else if (paths.every((p) => p.includes('test') || p.endsWith('.test.ts') || p.endsWith('.spec.ts'))) prefix = 'test'
    else if (paths.every((p) => p.endsWith('.css') || p.endsWith('.scss'))) prefix = 'style'
    else if (targets.some((f) => f.status === 'added' || f.status === 'untracked')) prefix = 'feat'
    else if (targets.some((f) => f.status === 'modified')) prefix = 'fix'

    const first = basename(targets[0].path)
    if (targets.length === 1) return `${prefix}: update ${first}`
    return `${prefix}: update ${first} and ${targets.length - 1} more ${targets.length - 1 === 1 ? 'file' : 'files'}`
  }

  /** Removes a worktree this app created, but only when it has no uncommitted or untracked changes. */
  async removeWorktreeIfClean(worktree: { path: string; repoRoot: string }): Promise<boolean> {
    if (!existsSync(worktree.path)) {
      await git(['worktree', 'prune'], worktree.repoRoot)
      return true
    }
    const top = await this.toplevel(worktree.path)
    // Canonical spellings again: git reports the long, symlink-free path; ours may be a short name or a symlink.
    if (!top || samePath(canonical(top), canonical(worktree.repoRoot))) return false
    if (!isInside(canonical(this.worktreesDir()), canonical(top))) return false

    const status = await git(['status', '--porcelain'], top)
    if (status.code !== 0 || status.stdout.trim() !== '') return false
    const head = await git(['rev-parse', '--abbrev-ref', 'HEAD'], top)

    const removed = await git(['worktree', 'remove', top], worktree.repoRoot)
    if (removed.code !== 0) return false
    const branch = head.stdout.trim()
    if (branch.startsWith('dre/')) await git(['branch', '-d', branch], worktree.repoRoot)
    return true
  }

  async compareWorktree(worktreePath: string, repoRoot: string, branch: string): Promise<WorktreeCompareInfo> {
    const cleanBranch = this.validateBranchName(branch)
    const [headRes, aheadRes, diffRes, wtStatusRes, mainStatusRes] = await Promise.all([
      git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot),
      git(['rev-list', '--count', `HEAD..${cleanBranch}`], repoRoot),
      git(['diff', '--name-only', `HEAD...${cleanBranch}`], repoRoot),
      git(['status', '--porcelain'], worktreePath),
      git(['status', '--porcelain'], repoRoot)
    ])

    const targetBranch = headRes.code === 0 ? headRes.stdout.trim() || 'HEAD' : 'HEAD'
    const commitsAhead = aheadRes.code === 0 ? Math.max(0, Number.parseInt(aheadRes.stdout.trim(), 10) || 0) : 0
    const filesChanged =
      diffRes.code === 0
        ? diffRes.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean).length
        : 0

    return {
      branch: cleanBranch,
      targetBranch,
      commitsAhead,
      filesChanged,
      worktreeDirty: wtStatusRes.code !== 0 || wtStatusRes.stdout.trim() !== '',
      mainDirty: mainStatusRes.code !== 0 || mainStatusRes.stdout.trim() !== ''
    }
  }

  async mergeWorktreeBranch(worktreePath: string, repoRoot: string, branch: string): Promise<WorktreeMergeResult> {
    const info = await this.compareWorktree(worktreePath, repoRoot, branch)
    if (info.worktreeDirty) {
      throw new Error('Commit or discard uncommitted changes inside the worktree first.')
    }
    if (info.mainDirty) {
      throw new Error('Your main repository has uncommitted changes. Commit or stash them before merging this worktree.')
    }
    if (info.commitsAhead === 0) {
      throw new Error('This worktree branch has no new commits to merge yet.')
    }

    const res = await git(['merge', '--no-ff', '-m', `Merge worktree branch ${info.branch}`, info.branch], repoRoot)
    if (res.code !== 0) {
      await git(['merge', '--abort'], repoRoot)
      const reason = res.stderr.trim() || res.stdout.trim() || 'merge conflict'
      throw new Error(`Could not cleanly merge ${info.branch} into ${info.targetBranch} (merge aborted): ${reason}`)
    }

    return {
      merged: true,
      branch: info.branch,
      targetBranch: info.targetBranch,
      summary: `Merged ${info.commitsAhead} commit${info.commitsAhead === 1 ? '' : 's'} from ${info.branch} into ${info.targetBranch}.`
    }
  }
}
