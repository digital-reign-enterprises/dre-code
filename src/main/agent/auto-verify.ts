// Resolves the project's post-edit verification command (from `.dre/verify.json`,
// Settings, or manifest auto-detection) and formats failing output for repair loops.

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface ResolvedVerifyConfig {
  command: string
  source: 'project' | 'settings' | 'detected'
  maxRetries: number
}

function clampRetries(value: unknown, fallback = 2): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.min(3, Math.floor(value)))
}

export async function resolveVerifyCommand(
  cwd: string,
  settingsCommand: string,
  enabledInSettings: boolean
): Promise<ResolvedVerifyConfig | null> {
  // 1. Project-local `.dre/verify.json` always opts the repo into verification.
  const projectConfigPath = join(cwd, '.dre', 'verify.json')
  if (existsSync(projectConfigPath)) {
    try {
      const parsed = JSON.parse(await readFile(projectConfigPath, 'utf8')) as Record<string, unknown>
      if (typeof parsed.command === 'string' && parsed.command.trim()) {
        return {
          command: parsed.command.trim(),
          source: 'project',
          maxRetries: clampRetries(parsed.maxRetries, 2)
        }
      }
    } catch {
      // Ignore malformed config and fall through.
    }
  }

  if (!enabledInSettings) return null

  const trimmed = settingsCommand.trim()
  if (trimmed) {
    return { command: trimmed, source: 'settings', maxRetries: 2 }
  }

  // 2. Auto-detect from project manifests.
  const pkgPath = join(cwd, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> }
      const scripts = pkg.scripts ?? {}
      if (typeof scripts.typecheck === 'string' && scripts.typecheck.trim()) {
        return { command: 'npm run typecheck', source: 'detected', maxRetries: 2 }
      }
      if (
        typeof scripts.test === 'string' &&
        scripts.test.trim() &&
        !/no test specified/i.test(scripts.test)
      ) {
        return { command: 'npm test', source: 'detected', maxRetries: 2 }
      }
      if (typeof scripts.build === 'string' && scripts.build.trim()) {
        return { command: 'npm run build', source: 'detected', maxRetries: 2 }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  if (existsSync(join(cwd, 'tsconfig.json'))) {
    return { command: 'npx tsc --noEmit', source: 'detected', maxRetries: 2 }
  }
  if (existsSync(join(cwd, 'Cargo.toml'))) {
    return { command: 'cargo check', source: 'detected', maxRetries: 2 }
  }
  if (existsSync(join(cwd, 'go.mod'))) {
    return { command: 'go test ./...', source: 'detected', maxRetries: 2 }
  }
  if (existsSync(join(cwd, 'pyproject.toml')) || existsSync(join(cwd, 'pytest.ini'))) {
    return { command: 'pytest', source: 'detected', maxRetries: 2 }
  }

  return null
}

export function formatVerifyFailurePrompt(
  command: string,
  output: string,
  attempt: number,
  maxAttempts: number
): string {
  const trimmed = output.trim()
  const tail = trimmed.length > 3500 ? `…\n${trimmed.slice(-3500)}` : trimmed
  return [
    `Auto-verify failed (attempt ${attempt}/${maxAttempts}) when running \`${command}\`:`,
    '',
    '```',
    tail || '(no output)',
    '```',
    '',
    'Fix the errors above using your tools so that verification passes.'
  ].join('\n')
}
