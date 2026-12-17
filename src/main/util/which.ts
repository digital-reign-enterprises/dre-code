// Finds an executable on PATH and returns its absolute path.
//
// Spawning a bare name such as "git" with `cwd` set to a project folder is unsafe on
// Windows: the system looks in the working folder before PATH, so a git.exe placed in
// a repository would run instead of the real one. Only absolute PATH entries are
// searched here, never the working folder.

import { statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

const found = new Map<string, string>()

function candidatesFor(name: string): string[] {
  if (process.platform !== 'win32') return [name]
  // Batch files cannot be started without a shell, so only real executables count.
  return /\.(exe|com)$/i.test(name) ? [name] : [`${name}.exe`, `${name}.com`]
}

export function findExecutable(name: string): string | null {
  const cached = found.get(name)
  if (cached) return cached
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue
    for (const candidate of candidatesFor(name)) {
      const full = join(dir, candidate)
      try {
        if (statSync(full).isFile()) {
          found.set(name, full)
          return full
        }
      } catch {
        // not in this directory
      }
    }
  }
  return null
}
