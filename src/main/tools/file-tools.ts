import { mkdir, open, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { z } from 'zod'
import { displayPath } from '@shared/tools'
import type { FileService } from '../services/files'
import { resolveSessionPath, type WorkspaceToolDefinition } from './types'

const MAX_WRITE_BYTES = 4 * 1024 * 1024
const MAX_READ_BYTES = 2 * 1024 * 1024
const SNIFF_BYTES = 8192

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp'
}

function extOf(filePath: string): string {
  const base = basename(filePath)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let pos = 0
  while (true) {
    const idx = haystack.indexOf(needle, pos)
    if (idx < 0) break
    count += 1
    pos = idx + needle.length
  }
  return count
}

function invalidateAll(files: FileService, cwd: string, additionalDirs?: string[]): void {
  files.invalidateCache(cwd)
  for (const extra of additionalDirs ?? []) files.invalidateCache(extra)
}

export function createFileTools(files: FileService): WorkspaceToolDefinition[] {
  const readTool: WorkspaceToolDefinition = {
    name: 'Read',
    description: 'Read a text or image file inside the session workspace (or any attached folder). Returns line-numbered contents.',
    schema: z.object({
      file_path: z.string().describe('Path to the file, relative to the session workspace or inside any attached folder.'),
      offset: z.number().int().min(1).optional().describe('1-based starting line number.'),
      limit: z.number().int().min(1).max(2000).optional().describe('Maximum number of lines to read (default 500).')
    }),
    async execute(input, ctx) {
      const target = resolveSessionPath(files, ctx.cwd, String(input.file_path ?? ''), ctx.additionalDirs)
      const shown = displayPath(target, ctx.cwd)
      let info
      try {
        info = await stat(target)
      } catch {
        return { text: `File does not exist: ${shown}`, isError: true }
      }
      if (!info.isFile()) {
        return { text: `Not a regular file: ${shown}`, isError: true }
      }

      const mime = IMAGE_MIME[extOf(target)]
      if (mime) {
        if (info.size > 5 * 1024 * 1024) return { text: `Image is too large (${info.size} bytes).`, isError: true }
        const buf = await readFile(target)
        return {
          text: `Read image ${shown} (${info.size} bytes).`,
          images: [{ mediaType: mime, dataBase64: buf.toString('base64') }]
        }
      }

      const handle = await open(target, 'r')
      try {
        const head = Buffer.alloc(Math.min(SNIFF_BYTES, info.size))
        if (head.length > 0) await handle.read(head, 0, head.length, 0)
        if (head.includes(0)) return { text: `Cannot read binary file: ${shown}`, isError: true }
      } finally {
        await handle.close()
      }

      if (info.size > MAX_READ_BYTES) {
        return { text: `File is too large to read directly (${info.size} bytes): ${shown}`, isError: true }
      }

      const content = await readFile(target, 'utf8')
      const lines = content.split(/\r?\n/)
      const start = typeof input.offset === 'number' && input.offset >= 1 ? Math.floor(input.offset) : 1
      const limit = typeof input.limit === 'number' && input.limit >= 1 ? Math.min(2000, Math.floor(input.limit)) : 500
      const slice = lines.slice(start - 1, start - 1 + limit)
      const numbered = slice.map((line, idx) => `${String(start + idx).padStart(5, ' ')} | ${line}`).join('\n')
      const suffix =
        start - 1 + slice.length < lines.length
          ? `\n... (${lines.length - (start - 1 + slice.length)} more lines; total ${lines.length} lines)`
          : ''
      return { text: numbered + suffix }
    }
  }

  const writeTool: WorkspaceToolDefinition = {
    name: 'Write',
    description: 'Create or overwrite a file inside the session workspace.',
    schema: z.object({
      file_path: z.string().describe('Path to the file to write, inside the session workspace.'),
      content: z.string().describe('Full text contents to write to the file.')
    }),
    async execute(input, ctx) {
      const target = resolveSessionPath(files, ctx.cwd, String(input.file_path ?? ''), ctx.additionalDirs)
      const content = typeof input.content === 'string' ? input.content : ''
      if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
        return { text: 'Content exceeds the 4 MB write limit.', isError: true }
      }
      await ctx.recordFileChange?.(dirname(target), 'dir')
      await ctx.recordFileChange?.(target, 'file')
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, content, 'utf8')
      invalidateAll(files, ctx.cwd, ctx.additionalDirs)
      const lines = content === '' ? 0 : content.split('\n').length
      return { text: `Wrote ${displayPath(target, ctx.cwd)} (${lines} lines).` }
    }
  }

  const editTool: WorkspaceToolDefinition = {
    name: 'Edit',
    description: 'Replace an exact snippet in an existing file with new text.',
    schema: z.object({
      file_path: z.string().describe('Path to the file to modify, inside the session workspace.'),
      old_string: z.string().describe('Exact text to find in the file.'),
      new_string: z.string().describe('Replacement text.'),
      replace_all: z.boolean().optional().describe('Replace every occurrence instead of requiring a unique match.')
    }),
    async execute(input, ctx) {
      const target = resolveSessionPath(files, ctx.cwd, String(input.file_path ?? ''), ctx.additionalDirs)
      const shown = displayPath(target, ctx.cwd)
      const oldStr = typeof input.old_string === 'string' ? input.old_string : ''
      const newStr = typeof input.new_string === 'string' ? input.new_string : ''
      const replaceAll = input.replace_all === true

      if (!oldStr) return { text: 'old_string must not be empty.', isError: true }
      if (oldStr === newStr) return { text: 'old_string and new_string are identical.', isError: true }

      let original: string
      try {
        original = await readFile(target, 'utf8')
      } catch {
        return { text: `File does not exist: ${shown}`, isError: true }
      }

      // Normalize CRLF match fallback if file uses CRLF while model supplied LF.
      let effectiveOld = oldStr
      let effectiveNew = newStr
      if (!original.includes(effectiveOld) && original.includes('\r\n') && !effectiveOld.includes('\r\n')) {
        const crlfOld = effectiveOld.replace(/\n/g, '\r\n')
        if (original.includes(crlfOld)) {
          effectiveOld = crlfOld
          effectiveNew = effectiveNew.replace(/\n/g, '\r\n')
        }
      }

      const matches = countOccurrences(original, effectiveOld)
      if (matches === 0) {
        return { text: `old_string was not found in ${shown}. Read the file first to verify exact whitespace.`, isError: true }
      }
      if (matches > 1 && !replaceAll) {
        return {
          text: `old_string matched ${matches} times in ${shown}. Include more surrounding context or set replace_all: true.`,
          isError: true
        }
      }

      const updated = replaceAll ? original.split(effectiveOld).join(effectiveNew) : original.replace(effectiveOld, () => effectiveNew)
      await ctx.recordFileChange?.(target, 'file')
      await writeFile(target, updated, 'utf8')
      invalidateAll(files, ctx.cwd, ctx.additionalDirs)
      return { text: `Updated ${shown} (${replaceAll ? matches : 1} replacement${replaceAll && matches > 1 ? 's' : ''}).` }
    }
  }

  const multiEditTool: WorkspaceToolDefinition = {
    name: 'MultiEdit',
    description: 'Apply multiple sequential exact text replacements to a single file atomically.',
    schema: z.object({
      file_path: z.string().describe('Path to the file to modify, inside the session workspace.'),
      edits: z
        .array(
          z.object({
            old_string: z.string(),
            new_string: z.string(),
            replace_all: z.boolean().optional()
          })
        )
        .min(1)
        .describe('Ordered list of replacements to apply.')
    }),
    async execute(input, ctx) {
      const target = resolveSessionPath(files, ctx.cwd, String(input.file_path ?? ''), ctx.additionalDirs)
      const shown = displayPath(target, ctx.cwd)
      const edits = Array.isArray(input.edits) ? input.edits : []
      if (edits.length === 0) return { text: 'edits must contain at least one edit.', isError: true }

      let content: string
      try {
        content = await readFile(target, 'utf8')
      } catch {
        return { text: `File does not exist: ${shown}`, isError: true }
      }

      const hasCrlf = content.includes('\r\n')
      for (let i = 0; i < edits.length; i++) {
        const entry = edits[i] as { old_string?: unknown; new_string?: unknown; replace_all?: unknown }
        let oldStr = typeof entry?.old_string === 'string' ? entry.old_string : ''
        let newStr = typeof entry?.new_string === 'string' ? entry.new_string : ''
        const replaceAll = entry?.replace_all === true
        if (!oldStr) return { text: `Edit #${i + 1}: old_string must not be empty.`, isError: true }
        if (!content.includes(oldStr) && hasCrlf && !oldStr.includes('\r\n')) {
          const crlfOld = oldStr.replace(/\n/g, '\r\n')
          if (content.includes(crlfOld)) {
            oldStr = crlfOld
            newStr = newStr.replace(/\n/g, '\r\n')
          }
        }
        const matches = countOccurrences(content, oldStr)
        if (matches === 0) return { text: `Edit #${i + 1}: old_string was not found in ${shown}.`, isError: true }
        if (matches > 1 && !replaceAll) {
          return { text: `Edit #${i + 1}: old_string matched ${matches} times in ${shown}.`, isError: true }
        }
        content = replaceAll ? content.split(oldStr).join(newStr) : content.replace(oldStr, () => newStr)
      }

      await ctx.recordFileChange?.(target, 'file')
      await writeFile(target, content, 'utf8')
      invalidateAll(files, ctx.cwd, ctx.additionalDirs)
      return { text: `Applied ${edits.length} edits to ${shown}.` }
    }
  }

  const makeDirTool: WorkspaceToolDefinition = {
    name: 'MakeDirectory',
    description: 'Create a directory (and any parent directories) inside the session workspace or an attached folder.',
    schema: z.object({
      dir_path: z.string().describe('Path of the directory to create inside the session workspace.')
    }),
    async execute(input, ctx) {
      const raw = String(input.dir_path ?? input.file_path ?? input.path ?? '')
      const target = resolveSessionPath(files, ctx.cwd, raw, ctx.additionalDirs)
      await ctx.recordFileChange?.(target, 'dir')
      await mkdir(target, { recursive: true })
      invalidateAll(files, ctx.cwd, ctx.additionalDirs)
      return { text: `Created directory ${displayPath(target, ctx.cwd)}.` }
    }
  }

  return [readTool, writeTool, editTool, multiEditTool, makeDirTool]
}
