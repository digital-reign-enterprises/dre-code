import { existsSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { z } from 'zod'
import type { PermissionMode } from '@shared/types'
import type { FileService } from '../services/files'

export interface ToolExecutionContext {
  sessionId: string
  cwd: string
  additionalDirs?: string[]
  projectRoot: string
  signal: AbortSignal
  extraEnv: Record<string, string>
  searxngUrl?: string
  getPermissionMode(): PermissionMode
  setPermissionMode(mode: PermissionMode): Promise<void>
  onProgress?(elapsedSec: number, outputDelta?: string): void
  spawnSubAgent?(input: { description?: string; prompt: string }): Promise<string>
  recordFileChange?(absPath: string, kind: 'file' | 'dir'): Promise<void>
  recordShellActivity?(): Promise<void>
}

export interface WorkspaceToolResult {
  text: string
  isError?: boolean
  structured?: unknown
  images?: { mediaType: string; dataBase64: string }[]
}

export interface WorkspaceToolDefinition {
  name: string
  description: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  schema: z.ZodObject<any>
  execute(input: Record<string, unknown>, ctx: ToolExecutionContext): Promise<WorkspaceToolResult>
}

/**
 * Resolves either a relative path or an in-workspace absolute path safely inside `cwd` or any
 * attached `additionalDirs`, delegating symlink and boundary checks to `FileService.resolveInside`.
 */
export function resolveSessionPath(
  files: FileService,
  cwd: string,
  rawPath: string,
  additionalDirs: readonly string[] = []
): string {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('File path is required.')
  }
  const trimmed = rawPath.trim()
  if (trimmed === '.') return files.resolveInside(cwd, '.')

  const roots = [resolve(cwd), ...additionalDirs.map((d) => resolve(d))]

  if (isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    const candidate = resolve(trimmed)
    // Prefer the most specific (longest) matching attached workspace root
    const sortedRoots = [...roots].sort((a, b) => b.length - a.length)
    for (const root of sortedRoots) {
      const computed = relative(root, candidate)
      if (computed === '') return files.resolveInside(root, '.')
      if (computed !== '..' && !computed.startsWith(`..${sep}`) && !isAbsolute(computed)) {
        return files.resolveInside(root, computed)
      }
    }
    throw new Error('Path is outside the session folder.')
  }

  // Relative path: allow addressing an attached folder by its folder basename (e.g. `my-website/index.html`)
  // when that name is not already a subdirectory inside primary `cwd`.
  const normRel = trimmed.replace(/\\/g, '/').replace(/^\.\//, '')
  const slashIdx = normRel.indexOf('/')
  const firstSegment = (slashIdx >= 0 ? normRel.slice(0, slashIdx) : normRel).toLowerCase()
  const restSegment = slashIdx >= 0 ? normRel.slice(slashIdx + 1) : '.'

  if (additionalDirs.length > 0 && firstSegment && !existsSync(resolve(cwd, firstSegment))) {
    const matchedExtra = additionalDirs.find((dir) => basename(resolve(dir)).toLowerCase() === firstSegment)
    if (matchedExtra) {
      return files.resolveInside(resolve(matchedExtra), restSegment || '.')
    }
  }

  return files.resolveInside(cwd, trimmed)
}
