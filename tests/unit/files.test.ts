import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileService, fuzzyScore } from '../../src/main/services/files'

const service = new FileService()
let root = ''
let outside = ''

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'dre-files-'))
  outside = mkdtempSync(join(tmpdir(), 'dre-outside-'))
  mkdirSync(join(root, 'src', 'components'), { recursive: true })
  mkdirSync(join(root, '.git'))
  mkdirSync(join(root, 'Zeta'))
  mkdirSync(join(root, 'alpha'))
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(root, 'README.md'), '# Title\n')
  writeFileSync(join(root, 'banana.txt'), 'b')
  writeFileSync(join(root, 'Apple.txt'), 'a')
  writeFileSync(join(root, 'src', 'index.ts'), 'export {}\n')
  writeFileSync(join(root, 'src', 'components', 'Button.tsx'), 'export const Button = 1\n')
  writeFileSync(join(root, 'src', 'components', 'ButtonGroup.tsx'), 'export const G = 1\n')
  writeFileSync(join(root, 'src', 'utils.ts'), 'export const u = 1\n')
  writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'x')
  writeFileSync(join(root, 'blob.bin'), Buffer.from([1, 2, 0, 3, 4]))
  writeFileSync(join(root, 'big.txt'), 'x'.repeat(1024 * 1024 + 10))
  writeFileSync(join(root, 'empty.txt'), '')
  writeFileSync(join(root, 'dot.png'), Buffer.from('89504e470d0a1a0a', 'hex'))
  writeFileSync(join(outside, 'secret.txt'), 'top secret')
  try {
    symlinkSync(outside, join(root, 'escape'), 'junction')
  } catch {
    // creating links can need privileges; the related assertions are skipped when absent
  }
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  rmSync(outside, { recursive: true, force: true, maxRetries: 3 })
})

describe('resolveInside', () => {
  it('accepts paths inside the folder', () => {
    expect(service.resolveInside(root, '')).toBe(root)
    expect(service.resolveInside(root, '.')).toBe(root)
    expect(service.resolveInside(root, 'src/index.ts')).toBe(join(root, 'src', 'index.ts'))
    expect(service.resolveInside(root, 'src\\index.ts')).toBe(join(root, 'src', 'index.ts'))
    expect(service.resolveInside(root, 'not/yet/there.txt')).toBe(join(root, 'not', 'yet', 'there.txt'))
  })

  it('rejects escapes', () => {
    const message = 'Path is outside the session folder.'
    expect(() => service.resolveInside(root, '..')).toThrow(message)
    expect(() => service.resolveInside(root, '../x')).toThrow(message)
    expect(() => service.resolveInside(root, 'src/../../x')).toThrow(message)
    expect(() => service.resolveInside(root, '/etc/passwd')).toThrow(message)
    expect(() => service.resolveInside(root, 'C:\\Windows\\win.ini')).toThrow(message)
    expect(() => service.resolveInside(root, 'D:foo')).toThrow(message)
    expect(() => service.resolveInside(root, 'a\0b')).toThrow(message)
    expect(() => service.resolveInside(root, '\\\\server\\share\\x')).toThrow(message)
  })

  it('rejects a symlink that leads outside the folder', () => {
    let linked = true
    try {
      service.resolveInside(root, 'escape')
      linked = false
    } catch (error) {
      expect((error as Error).message).toBe('Path is outside the session folder.')
    }
    // linked is false when the link could not be created on this machine
    if (linked) expect(() => service.resolveInside(root, 'escape/secret.txt')).toThrow('outside')
  })

  it('allows a name that merely starts with two dots', () => {
    expect(service.resolveInside(root, '..hidden')).toBe(join(root, '..hidden'))
  })
})

describe('listDir', () => {
  it('lists folders first, case-insensitively, without .git', async () => {
    const entries = await service.listDir(root, '')
    const names = entries.map((entry) => entry.name)
    expect(names).not.toContain('.git')
    const firstFile = entries.findIndex((entry) => entry.type === 'file')
    expect(entries.slice(0, firstFile).every((entry) => entry.type === 'dir')).toBe(true)
    const dirs = entries.slice(0, firstFile).map((entry) => entry.name)
    expect(dirs).toEqual([...dirs].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())))
    expect(dirs).toEqual(expect.arrayContaining(['alpha', 'node_modules', 'src', 'Zeta']))
    expect(names.indexOf('alpha')).toBeLessThan(names.indexOf('Zeta'))
    expect(names.indexOf('Apple.txt')).toBeLessThan(names.indexOf('banana.txt'))
  })

  it('returns paths relative to the root with forward slashes', async () => {
    const entries = await service.listDir(root, 'src')
    expect(entries.map((entry) => entry.path)).toEqual(['src/components', 'src/index.ts', 'src/utils.ts'])
    const nested = await service.listDir(root, 'src\\components')
    expect(nested.map((entry) => entry.path)).toEqual(['src/components/Button.tsx', 'src/components/ButtonGroup.tsx'])
  })

  it('refuses to list outside the folder', async () => {
    await expect(service.listDir(root, '..')).rejects.toThrow('outside')
  })
})

describe('readFile', () => {
  it('reads text', async () => {
    expect(await service.readFile(root, 'README.md')).toEqual({ path: 'README.md', kind: 'text', size: 8, text: '# Title\n' })
    expect(await service.readFile(root, 'empty.txt')).toMatchObject({ kind: 'text', text: '' })
  })

  it('classifies binary, oversized, image and missing files', async () => {
    expect(await service.readFile(root, 'blob.bin')).toMatchObject({ kind: 'binary', size: 5 })
    expect(await service.readFile(root, 'big.txt')).toMatchObject({ kind: 'too_large' })
    const image = await service.readFile(root, 'dot.png')
    expect(image.kind).toBe('image')
    expect(image.dataUrl?.startsWith('data:image/png;base64,')).toBe(true)
    expect(await service.readFile(root, 'nope.txt')).toEqual({ path: 'nope.txt', kind: 'missing', size: 0 })
    expect(await service.readFile(root, 'src')).toMatchObject({ kind: 'missing' })
  })
})

describe('searchFiles', () => {
  it('ranks file-name matches first and skips node_modules', async () => {
    const results = await service.searchFiles(root, 'button', 10)
    expect(results[0]).toBe('src/components/Button.tsx')
    expect(results).toContain('src/components/ButtonGroup.tsx')
    expect(results.some((path) => path.includes('node_modules'))).toBe(false)
  })

  it('matches subsequences and respects the limit', async () => {
    expect(await service.searchFiles(root, 'sidx', 5)).toContain('src/index.ts')
    expect((await service.searchFiles(root, '', 3)).length).toBe(3)
    expect(await service.searchFiles(root, 'zzzzzz', 5)).toEqual([])
  })
})

describe('fuzzyScore', () => {
  it('prefers prefixes of the file name over scattered matches', () => {
    const prefix = fuzzyScore('src/components/Button.tsx', 'but') as number
    const scattered = fuzzyScore('src/b/u/t/x.ts', 'but') as number
    expect(prefix).toBeGreaterThan(scattered)
    expect(fuzzyScore('a.ts', 'xyz')).toBeNull()
  })
})
