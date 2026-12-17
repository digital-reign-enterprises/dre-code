import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildSingleHunkPatch, GitService, parseStatusV2, sanitizeRemoteUrl } from '../../src/main/services/git'

let gitAvailable = true
try {
  execFileSync('git', ['--version'], { stdio: 'ignore' })
} catch {
  gitAvailable = false
}

const scratch = mkdtempSync(join(tmpdir(), 'dre-git-'))
const worktrees = join(scratch, 'worktrees')
const service = new GitService(() => worktrees)
const repo = join(scratch, 'repo')
const plain = join(scratch, 'plain')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd,
    encoding: 'utf8'
  })
}

beforeAll(() => {
  mkdirSync(plain)
  if (!gitAvailable) return
  mkdirSync(join(repo, 'src'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'src', 'a.ts'), 'one\ntwo\nthree\n')
  writeFileSync(join(repo, 'gone.txt'), 'bye\n')
  writeFileSync(join(repo, 'old name.txt'), 'same content line 1\nsame content line 2\nsame content line 3\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'init')
  writeFileSync(join(repo, 'src', 'a.ts'), 'one\nTWO\nthree\nfour\n')
  rmSync(join(repo, 'gone.txt'))
  writeFileSync(join(repo, 'new file.md'), 'fresh\nlines\n')
  writeFileSync(join(repo, 'image.bin'), Buffer.from([0, 1, 2, 3]))
  git(repo, 'mv', 'old name.txt', 'new name.txt')
})

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
})

describe('parseStatusV2', () => {
  it('reads branch headers and every record kind', () => {
    const raw = [
      '# branch.oid 0123456789abcdef',
      '# branch.head main',
      '# branch.upstream origin/main',
      '# branch.ab +2 -1',
      '1 .M N... 100644 100644 100644 aaa bbb src/with space.ts',
      '1 A. N... 000000 100644 100644 000 ccc added.ts',
      '1 .D N... 100644 100644 000000 ddd ddd removed.ts',
      '2 R. N... 100644 100644 100644 eee eee R100 renamed.ts',
      'original.ts',
      'u UU N... 100644 100644 100644 100644 fff ggg hhh conflict.ts',
      '? untracked dir/file.txt',
      ''
    ].join('\0')
    const parsed = parseStatusV2(raw)
    expect(parsed).toMatchObject({ branch: 'main', ahead: 2, behind: 1 })
    expect(parsed.files.map((file) => [file.path, file.status, file.staged])).toEqual([
      ['src/with space.ts', 'modified', false],
      ['added.ts', 'added', true],
      ['removed.ts', 'deleted', false],
      ['renamed.ts', 'renamed', true],
      ['conflict.ts', 'conflicted', false],
      ['untracked dir/file.txt', 'untracked', false]
    ])
    expect(parsed.files[3].oldPath).toBe('original.ts')
  })

  it('describes a detached head', () => {
    const parsed = parseStatusV2('# branch.oid abcdef1234567\0# branch.head (detached)\0')
    expect(parsed.branch).toBe('HEAD detached at abcdef1')
  })
})

describe.skipIf(!gitAvailable)('GitService', () => {
  it('reports a folder outside any repository as not a repo', async () => {
    const status = await service.status(plain)
    expect(status).toEqual({
      isRepo: false,
      root: null,
      branch: null,
      ahead: 0,
      behind: 0,
      remoteUrl: null,
      hasUpstream: false,
      files: []
    })
    await expect(service.fileDiff(plain, 'x.txt')).rejects.toThrow('not a git repository')
  })

  it('lists changes with line counts', async () => {
    const status = await service.status(join(repo, 'src'))
    expect(status.isRepo).toBe(true)
    expect(status.branch).toBe('main')
    const byPath = new Map(status.files.map((file) => [file.path, file]))
    expect(byPath.get('src/a.ts')).toMatchObject({ status: 'modified', additions: 2, deletions: 1 })
    expect(byPath.get('gone.txt')).toMatchObject({ status: 'deleted', deletions: 1 })
    expect(byPath.get('new file.md')).toMatchObject({ status: 'untracked', additions: 2 })
    expect(byPath.get('new name.txt')).toMatchObject({ status: 'renamed', oldPath: 'old name.txt', staged: true })
    expect(byPath.get('image.bin')).toMatchObject({ status: 'untracked', additions: null })
  })

  it('diffs tracked, untracked, renamed and binary files', async () => {
    const tracked = await service.fileDiff(repo, 'src/a.ts')
    expect(tracked).toMatchObject({ path: 'src/a.ts', additions: 2, deletions: 1, binary: false })

    const untracked = await service.fileDiff(repo, 'new file.md')
    expect(untracked).toMatchObject({ path: 'new file.md', additions: 2, deletions: 0 })
    expect(untracked.hunks[0].lines.map((line) => line.text)).toEqual(['fresh', 'lines'])

    const renamed = await service.fileDiff(repo, 'new name.txt')
    expect(renamed.oldPath).toBe('old name.txt')
    expect(renamed.additions).toBe(0)

    expect(await service.fileDiff(repo, 'image.bin')).toMatchObject({ binary: true, hunks: [] })
  })

  it('refuses paths outside the repository', async () => {
    await expect(service.fileDiff(repo, '../plain/x')).rejects.toThrow('outside')
    await expect(service.fileDiff(repo, '')).rejects.toThrow('Invalid')
  })

  it('creates a worktree on its own branch and removes it only while clean', async () => {
    const created = await service.createWorktree(join(repo, 'src'), 'abcdef12-3456-4789-abcd-ef0123456789')
    expect(created.branch).toBe('dre/abcdef12')
    expect(created.path).toBe(join(worktrees, 'repo-abcdef12', 'src'))
    expect(existsSync(join(created.path, 'a.ts'))).toBe(true)

    writeFileSync(join(created.path, 'scratch.txt'), 'work in progress')
    expect(await service.removeWorktreeIfClean({ path: created.path, repoRoot: created.repoRoot })).toBe(false)
    expect(existsSync(created.path)).toBe(true)

    rmSync(join(created.path, 'scratch.txt'))
    expect(await service.removeWorktreeIfClean({ path: created.path, repoRoot: created.repoRoot })).toBe(true)
    expect(existsSync(join(worktrees, 'repo-abcdef12'))).toBe(false)
    expect(git(repo, 'branch', '--list', 'dre/abcdef12').trim()).toBe('')
  })

  it('never removes the main working tree', async () => {
    expect(await service.removeWorktreeIfClean({ path: repo, repoRoot: repo })).toBe(false)
    expect(existsSync(join(repo, 'src', 'a.ts'))).toBe(true)
  })

  it('needs a commit before it can create a worktree', async () => {
    const empty = join(scratch, 'empty-repo')
    mkdirSync(empty)
    git(empty, 'init', '-q')
    await expect(service.createWorktree(empty, 'x1234567')).rejects.toThrow('no commits yet')
    await expect(service.createWorktree(plain, 'x1234567')).rejects.toThrow('need a git repository')
  })

  it('stages, unstages, discards, commits, switches branches, and drafts commit messages', async () => {
    const actionRepo = join(scratch, 'actions-repo')
    mkdirSync(join(actionRepo, 'src'), { recursive: true })
    git(actionRepo, 'init', '-q')
    git(actionRepo, 'config', 'user.name', 'Test User')
    git(actionRepo, 'config', 'user.email', 'test@example.invalid')
    writeFileSync(join(actionRepo, 'src', 'a.ts'), 'export const a = 1\n')
    git(actionRepo, 'add', '.')
    git(actionRepo, 'commit', '-q', '-m', 'init')

    writeFileSync(join(actionRepo, 'src', 'a.ts'), 'export const a = 99\n')
    writeFileSync(join(actionRepo, 'temp.txt'), 'scratch\n')

    // Stage single file and unstage it
    let st = await service.stage(actionRepo, ['src/a.ts'])
    expect(st.files.find((f) => f.path === 'src/a.ts')?.staged).toBe(true)
    expect(st.files.find((f) => f.path === 'temp.txt')?.staged).toBe(false)

    st = await service.unstage(actionRepo, ['src/a.ts'])
    expect(st.files.find((f) => f.path === 'src/a.ts')?.staged).toBe(false)

    // Discard tracked edit and untracked file; reject outside path
    await expect(service.discard(actionRepo, '../escape.txt')).rejects.toThrow('outside')
    st = await service.discard(actionRepo, 'temp.txt')
    expect(existsSync(join(actionRepo, 'temp.txt'))).toBe(false)
    st = await service.discard(actionRepo, 'src/a.ts')
    expect(st.files).toHaveLength(0)

    // Create branch, reject unsafe branch names, commit staged changes
    await expect(service.switchBranch(actionRepo, '--evil', true)).rejects.toThrow('Invalid branch name')
    await expect(service.switchBranch(actionRepo, 'feat..bad', true)).rejects.toThrow('Invalid branch name')
    st = await service.switchBranch(actionRepo, 'feat/git-actions', true)
    expect(st.branch).toBe('feat/git-actions')

    const branches = await service.listBranches(actionRepo)
    expect(branches.current).toBe('feat/git-actions')
    expect(branches.branches).toContain('feat/git-actions')

    writeFileSync(join(actionRepo, 'feature.ts'), 'export const ok = true\n')
    await expect(service.commit(actionRepo, '')).rejects.toThrow('Enter a commit message')
    await expect(service.commit(actionRepo, 'feat: empty')).rejects.toThrow('Stage at least one file')

    const draft = await service.generateCommitDraft(actionRepo)
    expect(draft).toMatch(/^feat:/)

    await service.stage(actionRepo, ['feature.ts'])
    const committed = await service.commit(actionRepo, draft)
    expect(committed.hash.length).toBeGreaterThanOrEqual(4)
    expect(committed.status.files).toHaveLength(0)
  })

  it('sanitizes remote URLs and extracts individual diff hunks cleanly', () => {
    expect(sanitizeRemoteUrl('  https://user:secret@github.com/org/repo.git  ')).toBe('https://github.com/org/repo.git')
    expect(sanitizeRemoteUrl('')).toBeNull()

    const raw = [
      'diff --git a/file.txt b/file.txt',
      'index 111..222 100644',
      '--- a/file.txt',
      '+++ b/file.txt',
      '@@ -1,2 +1,2 @@',
      '-old1',
      '+new1',
      '@@ -20,2 +20,2 @@',
      '-old2',
      '+new2',
      ''
    ].join('\n')

    const h0 = buildSingleHunkPatch(raw, 0)!
    expect(h0).toContain('-old1')
    expect(h0).not.toContain('-old2')
    const h1 = buildSingleHunkPatch(raw, 1)!
    expect(h1).toContain('-old2')
    expect(h1).not.toContain('-old1')
    expect(buildSingleHunkPatch(raw, 2)).toBeNull()
  })

  it('stages, unstages, and reverts individual hunks and pushes/pulls against a bare remote', async () => {
    const bare = join(scratch, 'remote.git')
    const localA = join(scratch, 'local-a')
    const localB = join(scratch, 'local-b')
    mkdirSync(bare, { recursive: true })
    mkdirSync(localA, { recursive: true })

    git(bare, 'init', '--bare', '-q', '-b', 'main')
    git(localA, 'init', '-q', '-b', 'main')
    git(localA, 'config', 'user.name', 'Test User')
    git(localA, 'config', 'user.email', 'test@example.invalid')
    const baseLines = Array.from({ length: 24 }, (_, idx) => `line-${idx + 1}`).join('\n') + '\n'
    writeFileSync(join(localA, 'multi.txt'), baseLines)
    git(localA, 'add', '.')
    git(localA, 'commit', '-q', '-m', 'init')
    git(localA, 'remote', 'add', 'origin', bare)

    // Push first commit (publishes branch and sets upstream)
    const pushed1 = await service.push(localA)
    expect(pushed1.ok).toBe(true)
    expect(pushed1.status.hasUpstream).toBe(true)
    expect(pushed1.status.remoteUrl).toBeTruthy()

    // Modify two separated regions -> 2 hunks
    const modified = baseLines.replace('line-2', 'LINE-2-EDIT').replace('line-22', 'LINE-22-EDIT')
    writeFileSync(join(localA, 'multi.txt'), modified)

    const unstagedBefore = await service.fileDiff(localA, 'multi.txt', 'unstaged')
    expect(unstagedBefore.hunks).toHaveLength(2)

    // Stage only hunk 0
    await service.stageHunk(localA, 'multi.txt', 0)
    const stagedAfter = await service.fileDiff(localA, 'multi.txt', 'staged')
    const unstagedAfter = await service.fileDiff(localA, 'multi.txt', 'unstaged')
    expect(stagedAfter.hunks).toHaveLength(1)
    expect(unstagedAfter.hunks).toHaveLength(1)

    // Unstage hunk 0 back to unstaged
    await service.unstageHunk(localA, 'multi.txt', 0)
    expect((await service.fileDiff(localA, 'multi.txt', 'staged')).hunks).toHaveLength(0)
    expect((await service.fileDiff(localA, 'multi.txt', 'unstaged')).hunks).toHaveLength(2)

    // Discard hunk 1 cleanly
    await service.discardHunk(localA, 'multi.txt', 1)
    expect((await service.fileDiff(localA, 'multi.txt', 'unstaged')).hunks).toHaveLength(1)

    // Clone into localB, push a commit from localB, then pull in localA
    git(scratch, 'clone', '-q', bare, localB)
    git(localB, 'config', 'user.name', 'Test B')
    git(localB, 'config', 'user.email', 'b@example.invalid')
    writeFileSync(join(localB, 'from-b.txt'), 'hello from b\n')
    git(localB, 'add', '.')
    git(localB, 'commit', '-q', '-m', 'feat: add from-b')
    await service.push(localB)

    // Clean localA working tree before pull
    await service.discard(localA, 'multi.txt')
    const pulled = await service.pull(localA)
    expect(pulled.ok).toBe(true)
    expect(existsSync(join(localA, 'from-b.txt'))).toBe(true)
  })

  it('compares and merges an isolated worktree branch safely back into main', async () => {
    const wtRepo = join(scratch, 'wt-merge-repo')
    mkdirSync(wtRepo, { recursive: true })
    git(wtRepo, 'init', '-q', '-b', 'main')
    git(wtRepo, 'config', 'user.name', 'Test User')
    git(wtRepo, 'config', 'user.email', 'test@example.invalid')
    writeFileSync(join(wtRepo, 'base.txt'), 'base\n')
    git(wtRepo, 'add', '.')
    git(wtRepo, 'commit', '-q', '-m', 'init')

    const created = await service.createWorktree(wtRepo, 'fork0001')
    expect(created.branch).toBe('dre/fork0001')

    // Initially 0 commits ahead
    const before = await service.compareWorktree(created.path, created.repoRoot, created.branch)
    expect(before.commitsAhead).toBe(0)
    expect(before.targetBranch).toBe('main')
    await expect(service.mergeWorktreeBranch(created.path, created.repoRoot, created.branch)).rejects.toThrow(
      'no new commits'
    )

    // Uncommitted change in worktree blocks merge until committed
    writeFileSync(join(created.path, 'parallel.txt'), 'from parallel worktree\n')
    await expect(service.mergeWorktreeBranch(created.path, created.repoRoot, created.branch)).rejects.toThrow(
      'uncommitted changes inside the worktree'
    )

    await service.stage(created.path, ['parallel.txt'])
    await service.commit(created.path, 'feat: parallel change')

    const ready = await service.compareWorktree(created.path, created.repoRoot, created.branch)
    expect(ready).toMatchObject({
      branch: 'dre/fork0001',
      targetBranch: 'main',
      commitsAhead: 1,
      filesChanged: 1,
      worktreeDirty: false,
      mainDirty: false
    })

    const merged = await service.mergeWorktreeBranch(created.path, created.repoRoot, created.branch)
    expect(merged.merged).toBe(true)
    expect(existsSync(join(wtRepo, 'parallel.txt'))).toBe(true)
  })
})
