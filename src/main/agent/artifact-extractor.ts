// Extracts structured project blueprints (directory trees, `mkdir` setup steps,
// planned file manifests, `<tool_call>` XML tags, and complete file artifacts)
// so even non-tool-calling or local models in LM Studio / Ollama build out full
// multi-directory projects step-by-step on disk.

export interface ExtractedToolCall {
  name: string
  input: Record<string, unknown>
}

export interface ExtractedFileArtifact {
  file_path: string
  content: string
}

export interface ExtractedProjectBlueprint {
  /** Directories explicitly requested via ASCII trees, `mkdir`/`MakeDirectory` blocks, or folder fallback. */
  directories: string[]
  /** All file paths promised in a project tree or step list (used to detect unfinished steps). */
  plannedFiles: string[]
  /** Extracted files whose content is only a tutorial stub / placeholder (`<!-- Add ... here -->`, 1-line `console.log`). */
  incompleteFiles: string[]
  /** Complete file contents extracted from markdown code blocks in this response. */
  files: ExtractedFileArtifact[]
  /** Top-level project directory detected from a tree root (`my-app/`), `mkdir`/`cd`, or `fallbackProjectDir`. */
  rootDir: string | null
}

const SHELL_FENCE_LANGS = new Set(['bash', 'sh', 'zsh', 'shell', 'console', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'dos'])

const NON_CODE_FENCE_LANGS = new Set([
  ...SHELL_FENCE_LANGS,
  'text',
  'txt',
  'plaintext',
  'output',
  'log',
  'diff',
  'patch',
  'mermaid',
  'tree'
])

const VALID_EXTENSIONS = new Set([
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'json',
  'py',
  'rs',
  'go',
  'java',
  'kt',
  'c',
  'cpp',
  'cc',
  'h',
  'hpp',
  'cs',
  'rb',
  'php',
  'swift',
  'sql',
  'lua',
  'r',
  'md',
  'yml',
  'yaml',
  'toml',
  'xml',
  'svg',
  'vue',
  'svelte',
  'astro',
  'glsl',
  'wgsl',
  'sh',
  'ps1',
  'bat',
  'ini',
  'cfg',
  'conf',
  'prisma',
  'graphql',
  'gql'
])

const SPECIAL_FILENAMES = new Set([
  'dockerfile',
  'makefile',
  '.gitignore',
  '.gitattributes',
  '.editorconfig',
  '.prettierrc',
  '.eslintrc',
  '.env.example',
  'requirements.txt',
  'cargo.toml',
  'go.mod',
  'cmakelists.txt'
])

const DEFAULT_ENTRY_BY_LANG: Record<string, string> = {
  html: 'index.html',
  htm: 'index.html',
  python: 'main.py',
  py: 'main.py',
  javascript: 'index.js',
  js: 'index.js',
  typescript: 'index.ts',
  ts: 'index.ts',
  tsx: 'App.tsx',
  jsx: 'App.jsx',
  css: 'styles.css',
  rust: 'main.rs',
  rs: 'main.rs',
  go: 'main.go',
  java: 'Main.java',
  cpp: 'main.cpp',
  c: 'main.c',
  csharp: 'Program.cs',
  cs: 'Program.cs'
}

export function cleanCandidateDirPath(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^[`'"]+|[`'":;,/\\]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim()

  if (!cleaned || cleaned === '.' || cleaned.length > 160) return null
  if (/^(https?:|file:|mailto:)/i.test(cleaned)) return null
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned) || cleaned.startsWith('-')) return null
  if (cleaned.includes('..') || /[\s<>:"|?*\0$(){}[\]]/.test(cleaned)) return null

  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length === 0 || parts.length > 12) return null
  if (parts.some((p) => !/^[A-Za-z0-9._-]+$/.test(p))) return null
  return parts.join('/')
}

export function cleanCandidatePath(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^[`'"]+|[`'":;,.]+$/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim()

  if (!cleaned || cleaned.length > 180) return null
  if (/^(https?:|file:|mailto:)/i.test(cleaned)) return null
  if (cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) return null
  if (cleaned.includes('..') || /[\s<>:"|?*\0]/.test(cleaned)) return null

  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length === 0 || parts.length > 12) return null
  if (parts.some((p) => !/^[A-Za-z0-9._-]+$/.test(p))) return null
  const base = parts[parts.length - 1].toLowerCase()
  if (SPECIAL_FILENAMES.has(base)) return parts.join('/')

  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return null
  const ext = base.slice(dot + 1)
  if (!VALID_EXTENSIONS.has(ext)) return null

  return parts.join('/')
}

function stripSameRootPrefix(relPath: string, cwdName?: string): string {
  if (!cwdName) return relPath
  const parts = relPath.split('/')
  if (parts.length > 1 && parts[0].toLowerCase() === cwdName.toLowerCase()) {
    return parts.slice(1).join('/')
  }
  return relPath
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Strips literal `cwd` absolute path prefixes (both `\` and `/` forms, even when `cwd` contains spaces
 * like `C:\workspace\my-app\SpeedTestApp`) so relative project paths parse cleanly.
 */
export function stripCwdFromText(text: string, cwd?: string): string {
  if (!cwd || !text) return text
  const trimmedCwd = cwd.trim().replace(/[/\\]+$/, '')
  if (!trimmedCwd) return text

  const forward = trimmedCwd.replace(/\\/g, '/')
  const back = trimmedCwd.replace(/\//g, '\\')
  const variants = [...new Set([back, forward])].sort((a, b) => b.length - a.length)

  let out = text
  for (const variant of variants) {
    const prefixRe = new RegExp(`${escapeRegExp(variant)}[/\\\\]+`, 'gi')
    out = out.replace(prefixRe, '')
  }
  return out
}

const GENERIC_SUBDIRS = new Set([
  'src',
  'css',
  'js',
  'scripts',
  'styles',
  'style',
  'assets',
  'images',
  'img',
  'icons',
  'fonts',
  'public',
  'static',
  'dist',
  'build',
  'out',
  'lib',
  'utils',
  'components',
  'pages',
  'routes',
  'api',
  'server',
  'client',
  'tests',
  'test',
  '__tests__',
  'docs',
  'config',
  'data'
])

/**
 * Infers a clean kebab-case project subfolder slug from a custom session title or a "build a ... app" prompt.
 */
export function inferProjectSlug(
  sessionTitle?: { title: string; isCustom: boolean } | null,
  promptText?: string
): string | null {
  const slugify = (raw: string): string | null => {
    const slug = raw
      .toLowerCase()
      .replace(/['"`]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/g, '')
    return slug.length >= 2 ? slug : null
  }

  if (sessionTitle?.isCustom && sessionTitle.title.trim()) {
    const fromTitle = slugify(sessionTitle.title.trim())
    if (fromTitle && fromTitle !== 'new-session') return fromTitle
  }

  if (!promptText) return null
  const flat = promptText.replace(/\s+/g, ' ').trim()
  const namedMatch =
    /\b(?:called|named)\s+[`'"]?([A-Za-z0-9][A-Za-z0-9 _-]{1,32})[`'"]?/i.exec(flat)
  if (namedMatch) {
    const s = slugify(namedMatch[1])
    if (s) return s
  }

  const buildMatch =
    /\b(?:build|create|make|scaffold|generate|develop|design)\s+(?:me\s+|us\s+)?(?:a\s+|an\s+|the\s+)?(?:simple\s+|basic\s+|modern\s+|clean\s+|full\s+|small\s+|quick\s+|new\s+|responsive\s+|interactive\s+|minimal\s+|complete\s+)*([a-z0-9][a-z0-9 _-]{1,32}?)\s+(app|application|website|site|webpage|game|tool|dashboard|calculator|tracker|clone|project|portfolio|widget)\b/i.exec(
      flat
    )
  if (buildMatch) {
    const words = buildMatch[1]
      .trim()
      .split(/\s+/)
      .filter((w) => !['a', 'an', 'the', 'simple', 'basic', 'new', 'my', 'our'].includes(w.toLowerCase()))
      .slice(-4)
    const kind = buildMatch[2].toLowerCase() === 'application' ? 'app' : buildMatch[2].toLowerCase()
    if (words.length > 0) {
      return slugify(`${words.join('-')}-${kind}`)
    }
  }

  return null
}

/** Detects tutorial placeholder / skeleton files (`<!-- Add ... here -->` or 1-line `console.log` stubs). */
export function isPlaceholderFileContent(filePath: string, content: string): boolean {
  const trimmed = content.trim()
  if (!trimmed) return true

  if (/<!--\s*(?:add|insert|put|write|todo|place)\b[^>]*\bhere\b[^>]*-->/i.test(trimmed)) return true
  if (/\/\/\s*(?:add|insert|put|write)\s+your\s+.*\bhere\b/i.test(trimmed)) return true
  if (/\/\*\s*(?:add|insert|put|write)\s+your\s+.*\bhere\b[\s\S]*?\*\//i.test(trimmed)) return true
  if (/\/\/\s*\.\.\.\s*(?:rest of|existing|more)\s+code/i.test(trimmed)) return true

  const ext = filePath.split('.').pop()?.toLowerCase() ?? ''
  if (['js', 'jsx', 'ts', 'tsx', 'mjs', 'py'].includes(ext)) {
    const codeLines = trimmed
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('//') && !l.startsWith('#') && !l.startsWith('/*') && !l.startsWith('*'))
    if (
      codeLines.length <= 1 &&
      codeLines.every((l) => /^console\.log\s*\(.*\)\s*;?$/i.test(l) || /^pass$/i.test(l) || /^print\s*\(.*\)$/i.test(l))
    ) {
      return true
    }
  }

  return false
}

const TREE_LINE_RE = /^([│| \t]*)(?:├──|└──|\|--|`--|├─|└─)\s*(.+)$/

/** Parses ASCII / Unicode directory trees into explicit directories and planned file paths. */
function parseDirectoryTrees(markdown: string, cwdName?: string): {
  directories: string[]
  plannedFiles: string[]
  rootDir: string | null
} {
  const directories = new Set<string>()
  const plannedFiles = new Set<string>()
  let detectedRootDir: string | null = null

  const lines = markdown.split(/\r?\n/)
  let i = 0

  while (i < lines.length) {
    if (!TREE_LINE_RE.test(lines[i])) {
      i += 1
      continue
    }

    // Check if the line immediately above is a root directory label like `my-app/`
    let rootPrefix: string | null = null
    if (i > 0) {
      const prevRaw = lines[i - 1]
        .trim()
        .replace(/^#{1,6}\s*/, '')
        .replace(/^[`*'"]+|[`*'"\s:]+$/g, '')
        .split(/\s+(?:#|\/\/|--)/)[0]
        .trim()
      if (prevRaw.endsWith('/')) {
        const candidateDir = cleanCandidateDirPath(prevRaw.slice(0, -1))
        if (candidateDir) {
          if (!cwdName || candidateDir.toLowerCase() !== cwdName.toLowerCase()) {
            rootPrefix = candidateDir
            directories.add(candidateDir)
            detectedRootDir ??= candidateDir
          }
        }
      }
    }

    const entries: { indent: number; name: string; explicitDir: boolean }[] = []
    while (i < lines.length) {
      const m = TREE_LINE_RE.exec(lines[i])
      if (!m) {
        // Skip pure vertical connector spacer lines like `│`
        if (/^[│| \t]+$/.test(lines[i]) && i + 1 < lines.length && TREE_LINE_RE.test(lines[i + 1])) {
          i += 1
          continue
        }
        break
      }
      const indent = m[1].replace(/\t/g, '    ').length
      const cleanedItem = m[2]
        .split(/\s+(?:#|\/\/|<-|←|—|--\s|\()/)[0]
        .trim()
        .replace(/^[`'"]+|[`'"]+$/g, '')
      const explicitDir = cleanedItem.endsWith('/')
      const bare = cleanedItem.replace(/\/+$/, '')
      if (bare && bare !== '...' && bare !== '…') {
        entries.push({ indent, name: bare, explicitDir })
      }
      i += 1
    }

    // Reconstruct hierarchy from indent levels
    const stack: { indent: number; name: string }[] = []
    for (let idx = 0; idx < entries.length; idx++) {
      const cur = entries[idx]
      const next = entries[idx + 1]
      const hasChildren = next !== undefined && next.indent > cur.indent
      const isDir = cur.explicitDir || hasChildren

      while (stack.length > 0 && stack[stack.length - 1].indent >= cur.indent) {
        stack.pop()
      }

      const fullRel = stripSameRootPrefix(
        [...(rootPrefix ? [rootPrefix] : []), ...stack.map((s) => s.name), cur.name].join('/'),
        cwdName
      )

      if (isDir) {
        const validDir = cleanCandidateDirPath(fullRel)
        if (validDir) {
          directories.add(validDir)
          stack.push({ indent: cur.indent, name: cur.name })
        }
      } else {
        const validFile = cleanCandidatePath(fullRel)
        if (validFile) {
          plannedFiles.add(validFile)
          const slash = validFile.lastIndexOf('/')
          if (slash > 0) directories.add(validFile.slice(0, slash))
        }
      }
    }
  }

  return {
    directories: [...directories],
    plannedFiles: [...plannedFiles],
    rootDir: detectedRootDir
  }
}

/**
 * Extracts safe relative directories & planned files from `mkdir` / `md` / `MakeDirectory` / `New-Item`
 * setup blocks, stripping `cwd` prefixes and pseudo-tool `Shell ` wrappers and tracking `cd [/d] <subdir>`.
 */
function parseShellSetupDirectories(
  shellCode: string,
  cwdName?: string,
  cwd?: string
): {
  directories: string[]
  plannedFiles: string[]
  enteredRootDir: string | null
} {
  const dirs = new Set<string>()
  const planned = new Set<string>()
  let activeSubdir = ''
  let enteredRootDir: string | null = null

  const normalizedShell = stripCwdFromText(shellCode, cwd)
  const statements = normalizedShell
    .split(/\r?\n|&&|;/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'))

  for (const rawStmt of statements) {
    // Strip pseudo-tool command prefixes (`Shell cd ...`, `PowerShell mkdir ...`) emitted by some local models
    const stmt = rawStmt.replace(/^(?:Shell|Bash|PowerShell)\s+/i, '').trim()

    // Track `cd [/d] <folder>`
    const cdMatch = /^cd\s+(?:\/d\s+)?(?:"([^"]+)"|'([^']+)'|([^\s]+))$/i.exec(stmt)
    if (cdMatch) {
      const rawTarget = (cdMatch[1] ?? cdMatch[2] ?? cdMatch[3] ?? '').trim()
      if (rawTarget === '..') {
        const idx = activeSubdir.lastIndexOf('/')
        activeSubdir = idx > 0 ? activeSubdir.slice(0, idx) : ''
      } else {
        const cleanCd = cleanCandidateDirPath(rawTarget)
        if (cleanCd) {
          if (!activeSubdir && cwdName && cleanCd.toLowerCase() === cwdName.toLowerCase()) {
            activeSubdir = ''
          } else {
            activeSubdir = activeSubdir ? `${activeSubdir}/${cleanCd}` : cleanCd
            enteredRootDir ??= activeSubdir
          }
        }
      }
      continue
    }

    // Match `mkdir [-p] dir1 dir2 ...`, `md dir1`, or pseudo-tool `MakeDirectory dir1`
    const mkdirMatch = /^(?:mkdir|md|MakeDirectory)\s+(.+)$/i.exec(stmt)
    if (mkdirMatch) {
      const tokens = mkdirMatch[1].match(/(?:"[^"]+"|'[^']+'|[^\s]+)/g) ?? []
      for (const tok of tokens) {
        const unquoted = tok.replace(/^['"]|['"]$/g, '')
        if (unquoted.startsWith('-')) continue
        const brace = /^([^{]*)\{([^}]+)\}(.*)$/.exec(unquoted)
        const expanded = brace
          ? brace[2].split(',').map((part) => `${brace[1]}${part.trim()}${brace[3]}`)
          : [unquoted]
        for (const item of expanded) {
          const joined = activeSubdir ? `${activeSubdir}/${item}` : item
          const stripped = stripSameRootPrefix(joined, cwdName)
          const valid = cleanCandidateDirPath(stripped)
          if (valid) dirs.add(valid)
        }
      }
      continue
    }

    // Match pseudo-tool file steps like `Edit index.html`, `Write speedtest.js`, or `touch styles.css`
    const fileStepMatch = /^(?:Write|Edit|touch)\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))$/i.exec(stmt)
    if (fileStepMatch) {
      const rawFile = (fileStepMatch[1] ?? fileStepMatch[2] ?? fileStepMatch[3] ?? '').trim()
      const joined = activeSubdir ? `${activeSubdir}/${rawFile}` : rawFile
      const validFile = cleanCandidatePath(stripSameRootPrefix(joined, cwdName))
      if (validFile) planned.add(validFile)
      continue
    }

    // PowerShell `New-Item -ItemType Directory -Path ...`
    if (/^New-Item\b/i.test(stmt) && /Directory/i.test(stmt)) {
      const pathMatch = /(?:-Path\s+)?(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_./\\-]+))\s*$/i.exec(stmt)
      const target = pathMatch?.[1] ?? pathMatch?.[2] ?? pathMatch?.[3] ?? ''
      const joined = activeSubdir ? `${activeSubdir}/${target}` : target
      const valid = cleanCandidateDirPath(stripSameRootPrefix(joined, cwdName))
      if (valid) dirs.add(valid)
    }
  }

  // If no explicit `cd` ran, but all created directories share a single non-generic project root
  // (e.g. `mkdir SpeedTestApp`), treat that folder as `enteredRootDir` so subsequent files land inside it.
  if (!enteredRootDir && dirs.size > 0) {
    const topRoots = new Set([...dirs].map((d) => d.split('/')[0]))
    if (topRoots.size === 1) {
      const [onlyRoot] = topRoots
      if (onlyRoot && !GENERIC_SUBDIRS.has(onlyRoot.toLowerCase())) {
        enteredRootDir = onlyRoot
      }
    }
  }

  return { directories: [...dirs], plannedFiles: [...planned], enteredRootDir }
}

const PROSE_DIR_STOPWORDS = new Set([
  'for',
  'the',
  'a',
  'an',
  'in',
  'to',
  'of',
  'with',
  'and',
  'or',
  'named',
  'called',
  'first',
  'now',
  'here',
  'below',
  'structure',
  'tree',
  'layout',
  'project',
  'folder',
  'directory'
])

/** Extracts explicit project folder names mentioned in step prose (e.g. `Create folder SpeedTestApp`). */
function parseProseSetupDirectories(markdown: string, cwdName?: string, cwd?: string): string[] {
  const withoutFences = stripCwdFromText(markdown.replace(/```[\s\S]*?```/g, '\n'), cwd)
  const found = new Set<string>()
  for (const rawLine of withoutFences.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match =
      /\b(?:create|created|make|made)\s+(?:a\s+)?(?:new\s+)?(?:project\s+)?(?:folder|directory)\s+(?:(?:named|called)\s+)?(?:`([^`]+)`|"([^"]+)"|'([^']+)'|([A-Za-z0-9][A-Za-z0-9._/-]*))/i.exec(
        line
      )
    if (!match) continue
    const rawDir = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? '').trim()
    if (!rawDir || PROSE_DIR_STOPWORDS.has(rawDir.toLowerCase())) continue
    const valid = cleanCandidateDirPath(stripSameRootPrefix(rawDir, cwdName))
    if (valid && !PROSE_DIR_STOPWORDS.has(valid.toLowerCase())) found.add(valid)
  }
  return [...found]
}

function pathFromFenceInfo(info: string): { lang: string; filePath: string | null } {
  const trimmed = info.trim()
  if (!trimmed) return { lang: '', filePath: null }

  const colonMatch = /^([A-Za-z0-9_+-]+):([^\s]+)$/.exec(trimmed)
  if (colonMatch) {
    return { lang: colonMatch[1].toLowerCase(), filePath: cleanCandidatePath(colonMatch[2]) }
  }

  const attrMatch = /\b(?:file|filename|path|title)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s]+))/i.exec(trimmed)
  const firstToken = trimmed.split(/\s+/)[0] ?? ''

  const directFirst = cleanCandidatePath(firstToken)
  if (directFirst) return { lang: firstToken.split('.').pop()?.toLowerCase() ?? '', filePath: directFirst }

  if (attrMatch) {
    const val = attrMatch[1] ?? attrMatch[2] ?? attrMatch[3] ?? ''
    return { lang: firstToken.toLowerCase(), filePath: cleanCandidatePath(val) }
  }

  const tokens = trimmed.split(/\s+/)
  if (tokens.length >= 2) {
    const second = cleanCandidatePath(tokens[1])
    if (second) return { lang: tokens[0].toLowerCase(), filePath: second }
  }

  return { lang: firstToken.toLowerCase(), filePath: null }
}

function pathFromLeadingComment(code: string): { filePath: string | null; strippedCode: string } {
  const lines = code.split('\n')
  const first = (lines[0] ?? '').trim()
  if (!first) return { filePath: null, strippedCode: code }

  const patterns = [
    /^\/\/\s*(?:file(?:name)?|path)?\s*:?\s*([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+)\s*$/i,
    /^#\s*(?:file(?:name)?|path)?\s*:?\s*([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+)\s*$/i,
    /^<!--\s*(?:file(?:name)?|path)?\s*:?\s*([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+)\s*-->$/i,
    /^\/\*\s*(?:file(?:name)?|path)?\s*:?\s*([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+)\s*\*\/$/i
  ]
  for (const regex of patterns) {
    const match = regex.exec(first)
    if (match) {
      const candidate = cleanCandidatePath(match[1])
      if (candidate) {
        return { filePath: candidate, strippedCode: lines.slice(1).join('\n').replace(/^\n/, '') }
      }
    }
  }
  return { filePath: null, strippedCode: code }
}

function pathFromPrecedingProse(before: string): string | null {
  const lines = before
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-6)
    .reverse()

  for (const line of lines) {
    // 1. Backticked path anywhere on the heading/label line: e.g. ### Step 2: Create `src/app.js`
    const backticks = [...line.matchAll(/`([^`]+)`/g)]
    for (let i = backticks.length - 1; i >= 0; i--) {
      const candidate = cleanCandidatePath(backticks[i][1])
      if (candidate) return candidate
    }

    // 2. Strip markdown headings, "Step N:", bullets, bolding, and trailing parenthetical notes
    const stripped = line
      .replace(/^#{1,6}\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^(?:step\s+\d+\s*[:.-]\s*)/i, '')
      .replace(/^\d+[.)]\s*/, '')
      .replace(/^(?:create|write|add|save(?:\s+as)?|update|file(?:name)?|path)\s+(?:the\s+)?(?:file\s+)?/i, '')
      .replace(/\s*\([^)]*\)\s*:?$/, '')
      .replace(/\s+[—–-]\s+.*$/, '')
      .replace(/\*+/g, '')
      .replace(/:$/, '')
      .trim()

    const direct = cleanCandidatePath(stripped)
    if (direct) return direct

    // 3. Path token inside a short heading line (e.g. "### Step 3 - my-app/src/index.js:")
    if (line.startsWith('#') || /^\*\*.*\*\*:?$/.test(line) || /^step\s+\d+/i.test(line)) {
      const tokens = stripped.split(/\s+/)
      for (const tok of tokens) {
        if (tok.includes('/') || tok.includes('.')) {
          const cand = cleanCandidatePath(tok)
          if (cand) return cand
        }
      }
    }
  }
  return null
}

/** Scans step headings/bullets for promised file creation steps even when no ASCII tree was drawn. */
function parseStepMentionedFiles(markdown: string, cwdName?: string): string[] {
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '\n')
  const found = new Set<string>()
  for (const rawLine of withoutFences.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const isStepOrBullet =
      /^#{1,4}\s*(?:step\s+\d+|\d+[.)])/i.test(line) ||
      /^(?:[-*+]|\d+[.)])\s+(?:create|add|write|build)\b/i.test(line)
    if (!isStepOrBullet) continue
    for (const m of line.matchAll(/`([^`]+)`/g)) {
      const cand = cleanCandidatePath(stripSameRootPrefix(m[1], cwdName))
      if (cand) found.add(cand)
    }
  }
  return [...found]
}

/**
 * Parses `<tool_call>{...}</tool_call>` XML tags AND `[Tool Name({...})]` pseudo-calls
 * emitted as plain text by some local GGUF models.
 */
export function extractXmlToolCalls(text: string): ExtractedToolCall[] {
  const calls: ExtractedToolCall[] = []
  const regex = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi
  let match: RegExpExecArray | null
  while ((match = regex.exec(text))) {
    try {
      const parsed = JSON.parse(match[1]) as { name?: unknown; arguments?: unknown; input?: unknown }
      if (typeof parsed.name !== 'string' || !parsed.name.trim()) continue
      const rawArgs = parsed.arguments ?? parsed.input ?? {}
      const input =
        typeof rawArgs === 'string'
          ? (JSON.parse(rawArgs) as Record<string, unknown>)
          : rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {}
      calls.push({ name: parsed.name.trim(), input })
    } catch {
      // ignore malformed JSON
    }
  }

  // Rescue `[Tool Write({...})]` / `[Tool Edit({...})]` text blocks if emitted outside code fences
  const withoutFences = text.replace(/```[\s\S]*?```/g, '\n')
  const bracketRe = /\[Tool\s+([A-Za-z][A-Za-z0-9_]*)\((\{[\s\S]*?\})\)(?:\s*->[^\]]*)?[)\]]/g
  while ((match = bracketRe.exec(withoutFences))) {
    try {
      const toolName = match[1].trim()
      const input = JSON.parse(match[2]) as Record<string, unknown>
      if (input && typeof input === 'object' && !Array.isArray(input)) {
        calls.push({ name: toolName, input })
      }
    } catch {
      // ignore malformed JSON
    }
  }

  return calls
}

/** Parses `<web_search>query</web_search>` and `<web_fetch>https://...</web_fetch>` tags for non-tool models. */
export function extractInlineWebCalls(text: string): ExtractedToolCall[] {
  const withoutFences = text.replace(/```[\s\S]*?```/g, '\n')
  const calls: ExtractedToolCall[] = []
  const searchRe = /<web_search>\s*([\s\S]*?)\s*<\/web_search>/gi
  let m: RegExpExecArray | null
  while ((m = searchRe.exec(withoutFences)) && calls.length < 4) {
    const query = m[1].replace(/\s+/g, ' ').trim()
    if (query) calls.push({ name: 'WebSearch', input: { query } })
  }
  const fetchRe = /<web_fetch>\s*(https?:\/\/[^\s<>"']+)\s*<\/web_fetch>/gi
  while ((m = fetchRe.exec(withoutFences)) && calls.length < 6) {
    const url = m[1].trim()
    if (url) calls.push({ name: 'WebFetch', input: { url } })
  }
  return calls
}

const IGNORED_DOC_HOSTS = new Set([
  'example.com',
  'www.example.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'www.w3.org',
  'localhost'
])

/** Extracts explicit `https://...` URLs AND bare domain names (e.g. `acme-studio.dev`) from prose. */
export function extractPublicUrls(text: string): string[] {
  if (!text) return []
  const withoutFences = text.replace(/```[\s\S]*?```/g, ' ')
  const results: string[] = []
  const seen = new Set<string>()

  const pushUrl = (raw: string): void => {
    const cleaned = raw.replace(/[.,;:!?)'"`]+$/, '').trim()
    const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`
    try {
      const parsed = new URL(withScheme)
      const host = parsed.hostname.toLowerCase()
      if (IGNORED_DOC_HOSTS.has(host)) return
      if (/^(?:127\.|10\.|192\.168\.|0\.0\.0\.0)/.test(host) || host.endsWith('.local') || host.endsWith('.localhost')) {
        return
      }
      const norm = parsed.toString()
      if (!seen.has(norm.toLowerCase())) {
        seen.add(norm.toLowerCase())
        results.push(norm)
      }
    } catch {
      // ignore invalid URL
    }
  }

  for (const m of withoutFences.matchAll(/https?:\/\/[^\s<>"')]+/gi)) {
    pushUrl(m[0])
  }

  // Bare domains like `acme-studio.dev` or `docs.astro.build/en/getting-started`
  const bareDomainRe =
    /(?<![@:/A-Za-z0-9_.-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|io|dev|ai|app|co|edu|gov|us|uk|ca|de|fr|xyz|tech|site|online|store|info|me|tv|gg|build|cloud)(?:\/[^\s<>"')]*)?)/gi
  for (const m of withoutFences.matchAll(bareDomainRe)) {
    pushUrl(m[1])
  }

  return results
}

/**
 * Detects when a user prompt is asking to search the web, inspect a website/domain, or retry a web lookup
 * from earlier in the conversation—proactively grounding local models in live web results.
 */
export function detectWebSearchIntent(
  promptText: string,
  recentUserHistoryText = ''
): {
  searchQuery: string | null
  urls: string[]
} {
  const trimmed = promptText.trim()
  if (!trimmed) return { searchQuery: null, urls: [] }

  const directUrls = extractPublicUrls(trimmed).slice(0, 2)
  const flat = trimmed.replace(/\s+/g, ' ')

  // 1. Explicit web search phrasing with a target topic ("search the web for X", "google X")
  const explicitMatch =
    /\b(?:search\s+(?:the\s+)?(?:web|internet|online)|web\s+search|look\s+up(?:\s+online|\s+on\s+the\s+web)?|google|find\s+(?:online|on\s+the\s+web)|browse\s+the\s+web)\s+(?:for|about|on)\s+(.+)$/i.exec(
      flat
    )
  if (explicitMatch?.[1]) {
    const cleaned = explicitMatch[1]
      .replace(/\s+(?:and\s+(?:then\s+)?(?:build|create|write|make|summarize|save)\b.*)$/i, '')
      .replace(/[?!.]+$/, '')
      .trim()
      .slice(0, 140)
    if (cleaned.length >= 2) return { searchQuery: cleaned, urls: directUrls }
  }

  // 2. Conversational follow-up / retry ("try the website please", "try it now", "you can now search the web")
  const refersToPriorWebsiteOrSearch =
    /\b(?:try\s+(?:the\s+)?(?:web\s*site|site|url|link|page|search|it)(?:\s+now|\s+again|\s+please)?|check\s+(?:the\s+|our\s+)?(?:web\s*site|site|url)|visit\s+(?:the\s+|our\s+)?(?:web\s*site|site)|search\s+(?:the\s+)?(?:web|internet|online))\b/i.test(
      flat
    )

  if (refersToPriorWebsiteOrSearch && directUrls.length === 0 && recentUserHistoryText) {
    const historyUrls = extractPublicUrls(recentUserHistoryText)
    if (historyUrls.length > 0) {
      const latestUrl = historyUrls[historyUrls.length - 1]
      let domainQuery: string | null = null
      try {
        domainQuery = new URL(latestUrl).hostname
      } catch {
        domainQuery = latestUrl
      }
      return { searchQuery: domainQuery, urls: [latestUrl] }
    }
  }

  // 3. Direct bare domain / URL in prompt ("our website is acme-studio.dev can you model it after that?")
  if (directUrls.length > 0) {
    let hostQuery: string | null = null
    if (refersToPriorWebsiteOrSearch || /\b(?:search|about|who|what)\b/i.test(flat)) {
      try {
        hostQuery = new URL(directUrls[0]).hostname
      } catch {
        hostQuery = null
      }
    }
    return { searchQuery: hostQuery, urls: directUrls }
  }

  // 4. General current-events / live facts / documentation lookup intent
  const liveIntent =
    /\b(?:search\s+the\s+web|search\s+online|on\s+the\s+internet|latest\s+(?:news|version|release|docs|documentation|update|price|score|weather)|current\s+(?:weather|price|news|version|status|date|events)|what\s+is\s+the\s+(?:latest|current|weather)|who\s+(?:won|is\s+the\s+current)|in\s+2025\b|in\s+2026\b|recent\s+news)\b/i.test(
      flat
    )

  if (liveIntent) {
    const query = flat
      .replace(/^(?:please\s+|can\s+you\s+|could\s+you\s+|hey\s+|ok\s+)?(?:search\s+(?:the\s+)?(?:web|internet|online)\s*(?:for|to\s+find)?\s*)?/i, '')
      .replace(/[?!.]+$/, '')
      .trim()
      .slice(0, 140)
    return { searchQuery: query || null, urls: [] }
  }

  return { searchQuery: null, urls: [] }
}

/**
 * Extracts directories, planned file paths, and complete code blocks from a markdown
 * response, aligning bare filenames (`app.js`) into their tree/mkdir subdirectories (`my-app/js/app.js`).
 */
export function extractProjectBlueprint(
  markdown: string,
  options: {
    isDirectoryEmpty: boolean
    cwd?: string
    cwdName?: string
    knownPlannedFiles?: Iterable<string>
    knownRootDir?: string | null
    expectedMissingFiles?: string[]
    fallbackProjectDir?: string | null
  }
): ExtractedProjectBlueprint {
  const {
    isDirectoryEmpty,
    cwd,
    cwdName,
    knownPlannedFiles,
    knownRootDir = null,
    expectedMissingFiles,
    fallbackProjectDir = null
  } = options
  const cwdStrippedMarkdown = stripCwdFromText(markdown, cwd)
  const tree = parseDirectoryTrees(cwdStrippedMarkdown, cwdName)
  const directories = new Set<string>(tree.directories)
  const plannedFiles = new Set<string>(tree.plannedFiles)
  if (knownPlannedFiles) {
    for (const kp of knownPlannedFiles) plannedFiles.add(kp)
  }

  let defaultRootDir: string | null = tree.rootDir ?? knownRootDir
  const shellPendingFiles: string[] = []

  // Pass 1: Scan shell setup fences (`mkdir` / `MakeDirectory` / `cd`) and prose folder mentions upfront
  // so `defaultRootDir` and `directories` are known before aligning step-mentioned files and code blocks.
  const fenceRegex = /```([^\r\n`]*)\r?\n([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = fenceRegex.exec(markdown))) {
    const rawInfo = stripCwdFromText(match[1] ?? '', cwd)
    const rawCode = match[2] ?? ''
    if (!rawCode.trim()) continue
    const { lang, filePath: infoPath } = pathFromFenceInfo(rawInfo)
    if (
      SHELL_FENCE_LANGS.has(lang) &&
      (!infoPath || (!infoPath.endsWith('.sh') && !infoPath.endsWith('.ps1') && !infoPath.endsWith('.bat')))
    ) {
      const shellSetup = parseShellSetupDirectories(rawCode, cwdName, cwd)
      for (const d of shellSetup.directories) directories.add(d)
      shellPendingFiles.push(...shellSetup.plannedFiles)
      if (shellSetup.enteredRootDir) defaultRootDir ??= shellSetup.enteredRootDir
    }
  }

  for (const proseDir of parseProseSetupDirectories(markdown, cwdName, cwd)) {
    directories.add(proseDir)
    if (!defaultRootDir) {
      const top = proseDir.split('/')[0]
      if (top && !GENERIC_SUBDIRS.has(top.toLowerCase())) {
        defaultRootDir = top
      }
    }
  }

  const alignPath = (relPath: string): string => {
    const stripped = stripSameRootPrefix(relPath, cwdName)
    if (plannedFiles.has(stripped)) return stripped
    const suffixMatches = [...plannedFiles].filter((p) => p.toLowerCase().endsWith(`/${stripped.toLowerCase()}`))
    if (suffixMatches.length === 1) return suffixMatches[0]
    if (defaultRootDir && !stripped.toLowerCase().startsWith(`${defaultRootDir.toLowerCase()}/`)) {
      return `${defaultRootDir}/${stripped}`
    }
    return stripped
  }

  for (const sf of shellPendingFiles) {
    plannedFiles.add(alignPath(sf))
  }

  // Merge step-mentioned files (`### Step 2: Create \`index.html\``), aligned against tree / mkdir root
  // so bare `index.html` never duplicates `snake-game/index.html` or misses `SpeedTestApp/`.
  for (const stepFile of parseStepMentionedFiles(cwdStrippedMarkdown, cwdName)) {
    plannedFiles.add(alignPath(stepFile))
  }

  const byPath = new Map<string, string>()
  const unnamedBlocks: { lang: string; content: string }[] = []

  // Pass 2: Extract complete code blocks and align their paths into the project structure.
  fenceRegex.lastIndex = 0
  let lastEnd = 0
  while ((match = fenceRegex.exec(markdown))) {
    const preceding = stripCwdFromText(markdown.slice(lastEnd, match.index), cwd)
    lastEnd = match.index + match[0].length

    const rawInfo = stripCwdFromText(match[1] ?? '', cwd)
    const rawCode = match[2] ?? ''
    if (!rawCode.trim()) continue

    const { lang, filePath: infoPath } = pathFromFenceInfo(rawInfo)
    const firstNewline = rawCode.indexOf('\n')
    const headerLine = firstNewline >= 0 ? stripCwdFromText(rawCode.slice(0, firstNewline), cwd) : stripCwdFromText(rawCode, cwd)
    const codeWithNormalizedHeader = firstNewline >= 0 ? `${headerLine}${rawCode.slice(firstNewline)}` : headerLine
    const { filePath: commentPath, strippedCode } = pathFromLeadingComment(codeWithNormalizedHeader)
    const prosePath = infoPath || commentPath ? null : pathFromPrecedingProse(preceding)
    let resolvedPath = infoPath ?? commentPath ?? prosePath

    if (
      SHELL_FENCE_LANGS.has(lang) &&
      (!resolvedPath || (!resolvedPath.endsWith('.sh') && !resolvedPath.endsWith('.ps1') && !resolvedPath.endsWith('.bat')))
    ) {
      continue
    }

    if (resolvedPath) {
      const ext = resolvedPath.split('.').pop()?.toLowerCase() ?? ''
      if (NON_CODE_FENCE_LANGS.has(lang) && ext !== 'sh' && ext !== 'ps1' && ext !== 'bat') continue

      resolvedPath = alignPath(resolvedPath)

      const slash = resolvedPath.lastIndexOf('/')
      if (slash > 0) directories.add(resolvedPath.slice(0, slash))

      const content = commentPath ? strippedCode : rawCode
      if (content.trim().length > 0) {
        byPath.set(resolvedPath, content.endsWith('\n') ? content : `${content}\n`)
      }
      continue
    }

    if (!NON_CODE_FENCE_LANGS.has(lang) && !TREE_LINE_RE.test(rawCode)) {
      unnamedBlocks.push({ lang, content: rawCode })
    }
  }

  // Fallback when a single unnamed code block clearly corresponds to the sole expected missing file,
  // or to a single entry file in an empty workspace folder.
  if (byPath.size === 0 && unnamedBlocks.length === 1) {
    const block = unnamedBlocks[0]
    if (expectedMissingFiles && expectedMissingFiles.length === 1) {
      const targetFile = expectedMissingFiles[0]
      const slash = targetFile.lastIndexOf('/')
      if (slash > 0) directories.add(targetFile.slice(0, slash))
      const content = block.content.endsWith('\n') ? block.content : `${block.content}\n`
      byPath.set(targetFile, content)
    } else if (isDirectoryEmpty || fallbackProjectDir) {
      const lineCount = block.content.trim().split('\n').length
      let entryName: string | undefined = DEFAULT_ENTRY_BY_LANG[block.lang]
      if (!entryName && /^\s*<!doctype html|^\s*<html/i.test(block.content)) {
        entryName = 'index.html'
      }
      if (entryName && lineCount >= 4) {
        const root = defaultRootDir ?? fallbackProjectDir
        const fullEntry = root ? `${root}/${entryName}` : entryName
        if (root) directories.add(root)
        const content = block.content.endsWith('\n') ? block.content : `${block.content}\n`
        byPath.set(fullEntry, content)
      }
    }
  }

  // Safety net for shared workspace folders: if the model omitted any project subfolder name and emitted only
  // flat top-level files (`index.html`, `app.js`), wrap them inside `fallbackProjectDir` (e.g. `speedtest/`).
  const safeFallbackDir = fallbackProjectDir ? cleanCandidateDirPath(fallbackProjectDir) : null
  if (
    safeFallbackDir &&
    !defaultRootDir &&
    directories.size === 0 &&
    byPath.size > 0 &&
    [...byPath.keys()].every((k) => !k.includes('/'))
  ) {
    defaultRootDir = safeFallbackDir
    directories.add(safeFallbackDir)
    const wrapped = new Map<string, string>()
    for (const [k, v] of byPath.entries()) {
      wrapped.set(`${safeFallbackDir}/${k}`, v)
    }
    byPath.clear()
    for (const [k, v] of wrapped.entries()) byPath.set(k, v)

    const wrappedPlanned = new Set<string>()
    for (const pf of plannedFiles) {
      wrappedPlanned.add(pf.includes('/') ? pf : `${safeFallbackDir}/${pf}`)
    }
    plannedFiles.clear()
    for (const pf of wrappedPlanned) plannedFiles.add(pf)
  }

  // Ensure every extracted file is tracked in `plannedFiles` for checklist & continuation accuracy.
  for (const fileKey of byPath.keys()) {
    plannedFiles.add(fileKey)
  }

  const incompleteFiles: string[] = []
  for (const [fileKey, content] of byPath.entries()) {
    if (isPlaceholderFileContent(fileKey, content)) {
      incompleteFiles.push(fileKey)
    }
  }

  return {
    directories: [...directories],
    plannedFiles: [...plannedFiles],
    incompleteFiles,
    files: [...byPath.entries()].map(([file_path, content]) => ({ file_path, content })),
    rootDir: defaultRootDir
  }
}

/** Convenience wrapper returning just extracted files. */
export function extractMarkdownFiles(markdown: string, isDirectoryEmpty: boolean, cwdName?: string): ExtractedFileArtifact[] {
  return extractProjectBlueprint(markdown, { isDirectoryEmpty, cwdName }).files
}
