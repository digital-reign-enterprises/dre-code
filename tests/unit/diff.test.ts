import { describe, expect, it } from 'vitest'
import { diffTexts, parseUnifiedDiff } from '../../src/shared/diff'

const MODIFIED = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,4 +1,5 @@
 import a from 'a'
-const x = 1
+const x = 2
+const y = 3
 export {}

@@ -20,3 +21,3 @@ function tail() {
 one
-two
+TWO
 three
`

describe('parseUnifiedDiff', () => {
  it('parses a modified file with two hunks and numbers every line', () => {
    const [file] = parseUnifiedDiff(MODIFIED)
    expect(file.path).toBe('src/app.ts')
    expect(file.oldPath).toBeUndefined()
    expect(file.hunks).toHaveLength(2)
    expect(file.additions).toBe(3)
    expect(file.deletions).toBe(2)

    const first = file.hunks[0]
    expect(first.oldStart).toBe(1)
    expect(first.newStart).toBe(1)
    expect(first.lines.map((line) => line.type)).toEqual(['context', 'del', 'add', 'add', 'context', 'context'])
    expect(first.lines[1]).toMatchObject({ type: 'del', text: 'const x = 1', oldNo: 2, newNo: null })
    expect(first.lines[2]).toMatchObject({ type: 'add', text: 'const x = 2', oldNo: null, newNo: 2 })
    expect(first.lines[4]).toMatchObject({ type: 'context', oldNo: 3, newNo: 4 })

    const second = file.hunks[1]
    expect(second.header).toContain('function tail()')
    expect(second.lines[0]).toMatchObject({ oldNo: 20, newNo: 21 })
  })

  it('parses new and deleted files', () => {
    const [added, removed] = parseUnifiedDiff(`diff --git a/new.txt b/new.txt
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/new.txt
@@ -0,0 +1,2 @@
+hello
+world
diff --git a/old.txt b/old.txt
deleted file mode 100644
index 4444444..0000000
--- a/old.txt
+++ /dev/null
@@ -1,2 +0,0 @@
-bye
-now
`)
    expect(added.path).toBe('new.txt')
    expect(added.additions).toBe(2)
    expect(added.deletions).toBe(0)
    expect(added.hunks[0].lines.map((line) => line.newNo)).toEqual([1, 2])
    expect(removed.path).toBe('old.txt')
    expect(removed.additions).toBe(0)
    expect(removed.deletions).toBe(2)
  })

  it('parses a rename with changes', () => {
    const [file] = parseUnifiedDiff(`diff --git a/before name.ts b/after name.ts
similarity index 80%
rename from before name.ts
rename to after name.ts
index 5555555..6666666 100644
--- a/before name.ts
+++ b/after name.ts
@@ -1,2 +1,2 @@
 keep
-old
+new
`)
    expect(file.path).toBe('after name.ts')
    expect(file.oldPath).toBe('before name.ts')
    expect(file.additions).toBe(1)
    expect(file.deletions).toBe(1)
  })

  it('marks binary files and gives them no hunks', () => {
    const [file] = parseUnifiedDiff(`diff --git a/logo.png b/logo.png
index 7777777..8888888 100644
Binary files a/logo.png and b/logo.png differ
`)
    expect(file.path).toBe('logo.png')
    expect(file.binary).toBe(true)
    expect(file.hunks).toEqual([])
  })

  it('ignores the "No newline at end of file" marker', () => {
    const [file] = parseUnifiedDiff(`diff --git a/a.txt b/a.txt
index 1..2 100644
--- a/a.txt
+++ b/a.txt
@@ -1 +1 @@
-first
\\ No newline at end of file
+second
\\ No newline at end of file
`)
    expect(file.hunks[0].lines).toHaveLength(2)
    expect(file.additions).toBe(1)
    expect(file.deletions).toBe(1)
  })

  it('splits several files in one diff and handles empty input', () => {
    const files = parseUnifiedDiff(MODIFIED + MODIFIED.replace(/src\/app\.ts/g, 'src/other.ts'))
    expect(files.map((file) => file.path)).toEqual(['src/app.ts', 'src/other.ts'])
    expect(parseUnifiedDiff('')).toEqual([])
  })

  it('keeps blank context lines that git writes as a single space', () => {
    const [file] = parseUnifiedDiff('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n a\n \n-b\n+c\n')
    expect(file.hunks[0].lines.map((line) => line.type)).toEqual(['context', 'context', 'del', 'add'])
  })
})

describe('diffTexts', () => {
  it('numbers lines on both sides and counts changes', () => {
    const { hunks, additions, deletions } = diffTexts('a\nb\nc\nd\n', 'a\nB\nc\nd\ne\n')
    expect(additions).toBe(2)
    expect(deletions).toBe(1)
    expect(hunks).toHaveLength(1)
    const lines = hunks[0].lines
    expect(lines[0]).toMatchObject({ type: 'context', text: 'a', oldNo: 1, newNo: 1 })
    expect(lines.find((line) => line.type === 'del')).toMatchObject({ text: 'b', oldNo: 2, newNo: null })
    expect(lines.filter((line) => line.type === 'add').map((line) => line.newNo)).toEqual([2, 5])
  })

  it('treats an empty old text as all additions', () => {
    const { hunks, additions, deletions } = diffTexts('', 'one\ntwo\n')
    expect(additions).toBe(2)
    expect(deletions).toBe(0)
    expect(hunks[0].lines.map((line) => line.newNo)).toEqual([1, 2])
  })

  it('returns no hunks for identical text', () => {
    expect(diffTexts('same\n', 'same\n')).toEqual({ hunks: [], additions: 0, deletions: 0 })
  })

  it('splits distant changes into separate hunks', () => {
    const base = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`)
    const changed = base.slice()
    changed[1] = 'changed early'
    changed[37] = 'changed late'
    const { hunks } = diffTexts(base.join('\n'), changed.join('\n'), 2)
    expect(hunks).toHaveLength(2)
  })
})
