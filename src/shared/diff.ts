// Diff helpers shared by the main process (git output) and the renderer
// (tool-call previews). Pure functions; no Node or DOM APIs.

import { structuredPatch } from 'diff'
import type { DiffHunk, DiffLine, FileDiff } from './types'

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') return raw
  return raw
    .slice(1, -1)
    .replace(/\\(["\\tn])/g, (_match, char: string) => (char === 't' ? '\t' : char === 'n' ? '\n' : char))
}

function stripPrefix(path: string): string {
  const clean = unquoteGitPath(path.replace(/\t.*$/, ''))
  return clean.replace(/^[ab]\//, '')
}

/** Splits the "a/X b/X" tail of a `diff --git` line, which is ambiguous when names contain spaces. */
function pathsFromGitHeader(rest: string): { oldPath: string; newPath: string } {
  const half = (rest.length - 5) / 2
  if (Number.isInteger(half) && half > 0) {
    const first = rest.slice(2, 2 + half)
    if (rest === `a/${first} b/${first}`) return { oldPath: first, newPath: first }
  }
  const match = /^"?a\/(.+?)"? "?b\/(.+)"?$/.exec(rest)
  if (match) return { oldPath: unquoteGitPath(match[1]), newPath: unquoteGitPath(match[2]) }
  return { oldPath: rest, newPath: rest }
}

function emptyFile(path: string): FileDiff {
  return { path, binary: false, tooLarge: false, additions: 0, deletions: 0, hunks: [] }
}

/** Parses the output of `git diff` (several files, renames, binary files, no-newline markers). */
export function parseUnifiedDiff(text: string): FileDiff[] {
  const files: FileDiff[] = []
  let file: FileDiff | null = null
  let hunk: DiffHunk | null = null
  let oldNo = 0
  let newNo = 0
  let oldRemain = 0
  let newRemain = 0
  let renameFrom: string | null = null
  let renameTo: string | null = null
  let headerOld: string | null = null

  const finishFile = (): void => {
    if (!file) return
    if (renameFrom !== null && renameTo !== null) {
      file.oldPath = renameFrom
      file.path = renameTo
    } else if (headerOld !== null && headerOld !== file.path && !file.oldPath) {
      // `--- a/x` and `+++ b/y` naming different files without rename lines
      file.oldPath = headerOld
    }
    files.push(file)
    file = null
    hunk = null
    renameFrom = renameTo = headerOld = null
    oldRemain = newRemain = 0
  }

  const lines = text.split('\n')
  for (const line of lines) {
    if (hunk && file && (oldRemain > 0 || newRemain > 0 || line.startsWith('\\'))) {
      const mark = line[0]
      if (mark === '\\') continue
      let diffLine: DiffLine
      if (mark === '+') {
        diffLine = { type: 'add', text: line.slice(1), oldNo: null, newNo: newNo++ }
        newRemain -= 1
        file.additions += 1
      } else if (mark === '-') {
        diffLine = { type: 'del', text: line.slice(1), oldNo: oldNo++, newNo: null }
        oldRemain -= 1
        file.deletions += 1
      } else {
        diffLine = { type: 'context', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ }
        oldRemain -= 1
        newRemain -= 1
      }
      hunk.lines.push(diffLine)
      continue
    }

    if (line.startsWith('diff --git ')) {
      finishFile()
      const { oldPath, newPath } = pathsFromGitHeader(line.slice('diff --git '.length))
      file = emptyFile(newPath)
      headerOld = oldPath
      continue
    }
    if (line.startsWith('--- ') && (!file || file.hunks.length > 0)) {
      finishFile()
      file = emptyFile('')
    }
    if (!file) continue

    if (line.startsWith('rename from ')) renameFrom = unquoteGitPath(line.slice('rename from '.length))
    else if (line.startsWith('rename to ')) renameTo = unquoteGitPath(line.slice('rename to '.length))
    else if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) file.binary = true
    else if (line.startsWith('--- ')) {
      const name = line.slice(4)
      if (name !== '/dev/null') headerOld = stripPrefix(name)
      if (name !== '/dev/null' && !file.path) file.path = stripPrefix(name)
    } else if (line.startsWith('+++ ')) {
      const name = line.slice(4)
      if (name !== '/dev/null') file.path = stripPrefix(name)
      else if (headerOld) file.path = headerOld
    } else {
      const match = HUNK_HEADER.exec(line)
      if (match) {
        const oldStart = Number(match[1])
        const oldLines = match[2] === undefined ? 1 : Number(match[2])
        const newStart = Number(match[3])
        const newLines = match[4] === undefined ? 1 : Number(match[4])
        hunk = { header: line, oldStart, oldLines, newStart, newLines, lines: [] }
        file.hunks.push(hunk)
        oldNo = oldStart
        newNo = newStart
        oldRemain = oldLines
        newRemain = newLines
      }
    }
  }
  finishFile()
  return files
}

/** Line-based diff of two strings, as hunks with line numbers on both sides. */
export function diffTexts(
  oldText: string,
  newText: string,
  context = 3
): { hunks: DiffHunk[]; additions: number; deletions: number } {
  const patch = structuredPatch('a', 'b', oldText, newText, undefined, undefined, { context })
  let additions = 0
  let deletions = 0
  const hunks: DiffHunk[] = patch.hunks.map((source) => {
    let oldNo = source.oldStart
    let newNo = source.newStart
    const lines: DiffLine[] = []
    for (const raw of source.lines) {
      const mark = raw[0]
      if (mark === '\\') continue
      if (mark === '+') {
        lines.push({ type: 'add', text: raw.slice(1), oldNo: null, newNo: newNo++ })
        additions += 1
      } else if (mark === '-') {
        lines.push({ type: 'del', text: raw.slice(1), oldNo: oldNo++, newNo: null })
        deletions += 1
      } else {
        lines.push({ type: 'context', text: raw.slice(1), oldNo: oldNo++, newNo: newNo++ })
      }
    }
    return {
      header: `@@ -${source.oldStart},${source.oldLines} +${source.newStart},${source.newLines} @@`,
      oldStart: source.oldStart,
      oldLines: source.oldLines,
      newStart: source.newStart,
      newLines: source.newLines,
      lines
    }
  })
  return { hunks, additions, deletions }
}
