import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { formatVerifyFailurePrompt, resolveVerifyCommand } from '../../src/main/agent/auto-verify'

describe('resolveVerifyCommand', () => {
  const temps: string[] = []
  const makeDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dre-verify-'))
    temps.push(dir)
    return dir
  }

  afterEach(async () => {
    await Promise.all(temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('prefers .dre/verify.json even when settings toggle is off and clamps maxRetries', async () => {
    const dir = await makeDir()
    await mkdir(join(dir, '.dre'), { recursive: true })
    await writeFile(join(dir, '.dre', 'verify.json'), JSON.stringify({ command: 'npm run check', maxRetries: 9 }))

    expect(await resolveVerifyCommand(dir, '', false)).toEqual({
      command: 'npm run check',
      source: 'project',
      maxRetries: 3
    })
  })

  it('returns null when disabled and no .dre/verify.json exists', async () => {
    const dir = await makeDir()
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { typecheck: 'tsc --noEmit' } }))
    expect(await resolveVerifyCommand(dir, '', false)).toBeNull()
  })

  it('uses explicit settings command when enabled', async () => {
    const dir = await makeDir()
    expect(await resolveVerifyCommand(dir, 'pytest -q', true)).toEqual({
      command: 'pytest -q',
      source: 'settings',
      maxRetries: 2
    })
  })

  it('auto-detects package.json scripts, Cargo.toml, and go.mod when blank', async () => {
    const nodeDir = await makeDir()
    await writeFile(
      join(nodeDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' } })
    )
    expect(await resolveVerifyCommand(nodeDir, '', true)).toEqual({
      command: 'npm run typecheck',
      source: 'detected',
      maxRetries: 2
    })

    const placeholderDir = await makeDir()
    await writeFile(
      join(placeholderDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1', build: 'vite build' } })
    )
    expect(await resolveVerifyCommand(placeholderDir, '', true)).toEqual({
      command: 'npm run build',
      source: 'detected',
      maxRetries: 2
    })

    const rustDir = await makeDir()
    await writeFile(join(rustDir, 'Cargo.toml'), '[package]\nname = "demo"\n')
    expect(await resolveVerifyCommand(rustDir, '', true)).toEqual({
      command: 'cargo check',
      source: 'detected',
      maxRetries: 2
    })

    const goDir = await makeDir()
    await writeFile(join(goDir, 'go.mod'), 'module example.com/demo\n')
    expect(await resolveVerifyCommand(goDir, '', true)).toEqual({
      command: 'go test ./...',
      source: 'detected',
      maxRetries: 2
    })
  })
})

describe('formatVerifyFailurePrompt', () => {
  it('includes command, attempt counts, and truncates huge logs', () => {
    const huge = 'x'.repeat(5000)
    const prompt = formatVerifyFailurePrompt('npm run typecheck', huge, 1, 2)
    expect(prompt).toContain('attempt 1/2')
    expect(prompt).toContain('npm run typecheck')
    expect(prompt.length).toBeLessThan(3800)
  })
})
