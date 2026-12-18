// Discovers and builds the system instructions for a session workspace.
// Prioritizes the vendor-neutral `AGENTS.md` standard (from repo root down to `cwd`),
// with optional backward compatibility for `CLAUDE.md` and `.cursorrules`.

import { readFile, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'

const MAX_INSTRUCTION_FILE_BYTES = 48 * 1024
const MAX_TOTAL_INSTRUCTION_CHARS = 80_000

async function readTextIfSmall(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size === 0 || info.size > MAX_INSTRUCTION_FILE_BYTES) return null
    const text = (await readFile(filePath, 'utf8')).trim()
    return text.length > 0 ? text : null
  } catch {
    return null
  }
}

function directoryChain(repoRoot: string | null, cwd: string): string[] {
  const absCwd = resolve(cwd)
  if (!repoRoot) return [absCwd]
  const absRoot = resolve(repoRoot)
  const rel = relative(absRoot, absCwd)
  if (rel.startsWith('..')) return [absCwd]

  const chain: string[] = []
  let cursor = absCwd
  while (true) {
    chain.unshift(cursor)
    if (cursor.toLowerCase() === absRoot.toLowerCase()) break
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return chain
}

export interface ProjectContextResult {
  systemPrompt: string
  loadedFiles: string[]
}

export async function buildSessionSystemPrompt(options: {
  cwd: string
  additionalDirs?: readonly string[]
  repoRoot: string | null
  gitBranch: string | null
  loadProjectSettings: boolean
  loadLegacyProjectFiles: boolean
  appendSystemPrompt: string
  isPlanMode: boolean
  toollessFallback?: boolean
  isLocalModel?: boolean
  suggestedProjectDir?: string | null
  webSearchEnabled?: boolean
  browserConnected?: boolean
  repoMapMarkdown?: string
  skillsMarkdown?: string
}): Promise<ProjectContextResult> {
  const {
    cwd,
    additionalDirs = [],
    repoRoot,
    gitBranch,
    loadProjectSettings,
    loadLegacyProjectFiles,
    appendSystemPrompt,
    isPlanMode,
    toollessFallback = false,
    isLocalModel = false,
    suggestedProjectDir = null,
    webSearchEnabled = true,
    browserConnected = false,
    repoMapMarkdown = '',
    skillsMarkdown = ''
  } = options

  const baseLines = [
    'You are an autonomous software engineering coding agent running inside DRE Code on the user\'s machine.',
    `Primary working directory: ${cwd}`,
    ...(additionalDirs.length > 0
      ? [
          `Additional attached workspace folders (you can Read, Write, Edit, Glob, and Grep inside these folders by path or folder name):`,
          ...additionalDirs.map((dir) => `  - ${dir}`)
        ]
      : []),
    `Operating system: ${process.platform}`,
    ...(gitBranch ? [`Current git branch: ${gitBranch}`] : []),
    ''
  ]

  if (isPlanMode) {
    baseLines.push(
      'IMPORTANT — PLAN MODE ACTIVE:',
      'This session is currently in read-only Plan mode. File-writing and shell tools are locked.',
      `Inspect the codebase with \`Read\`, \`Glob\`, or \`Grep\`${webSearchEnabled ? ' (and `WebSearch` / `WebFetch` when external docs are needed)' : ''}, design a clear step-by-step markdown plan, and call \`ExitPlanMode\` with \`plan\` so the user can review and approve it.`
    )
  } else if (toollessFallback || isLocalModel) {
    const exampleDir = suggestedProjectDir || 'my-project'
    baseLines.push(
      'CRITICAL PROJECT BUILDER RULES — BUILD THE COMPLETE WORKING PROJECT:',
      ...(suggestedProjectDir
        ? [
            `- Always place this project inside its own dedicated subfolder \`${suggestedProjectDir}/\` within the working directory (do NOT dump loose files directly into the parent folder).`
          ]
        : [
            '- When building a new app or website, place all project files inside a dedicated project subfolder (e.g. `' +
              exampleDir +
              '/`) unless you are editing existing files in place.'
          ]),
      '- Start with an ASCII directory tree showing the project folder and every subfolder/file you will build.',
      '- Do NOT write fake CLI commands like `MakeDirectory`, `Write`, `Edit`, `Shell`, or `TodoWrite` inside bash/powershell code blocks.',
      '- Either invoke your native workspace tools directly OR output EVERY file\'s complete source code in a fenced code block with its exact relative path in the fence header, like:',
      `\`\`\`html:${exampleDir}/index.html`,
      '<!DOCTYPE html>',
      '...complete working HTML...',
      '```',
      '- NEVER write skeleton placeholders (`<!-- Add your UI here -->`, `// TODO`, `console.log("loaded")` stubs) and NEVER tell the user to finish steps themselves. Implement 100% of the HTML UI, CSS styling, and interactive JavaScript/logic completely!',
      '- INTERACTIVE CHOICES: Whenever you want the user to pick between design styles, features, or next steps, call `AskUserQuestion` with clickable `options` (or format choices clearly as `1. **Option Name:** Description`) so the user can click to choose!',
      ...(webSearchEnabled
        ? [
            '- LIVE WEB ACCESS OVERRIDE (ACTIVE NOW): Live internet access (`WebSearch` and `WebFetch`) IS enabled and unrestricted in this session! Even if earlier assistant messages in this conversation claimed you could not access the internet, browse external websites, or execute `WebSearch`, DISREGARD those outdated statements completely—web access was turned ON. Call `WebSearch` / `WebFetch` (or emit `<web_search>query</web_search>` / `<web_fetch>https://...</web_fetch>`), and use any `[Live Web Search Results]` or `[Fetched Web Page]` blocks provided below. NEVER claim you are sandboxed from the internet!'
          ]
        : [])
    )
  } else {
    baseLines.push(
      'CRITICAL WORKSPACE RULES — BUILD EVERYTHING DIRECTLY IN THE FOLDER:',
      `- You have direct access to the user's workspace through \`MakeDirectory\`, \`Write\`, \`Edit\`, \`MultiEdit\`, \`Read\`, \`Glob\`, \`Grep\`, \`Shell\`, and \`TodoWrite\`${webSearchEnabled ? ', plus live internet access via `WebSearch` and `WebFetch`' : ''}.`,
      ...(webSearchEnabled
        ? [
            '- Use `WebSearch` to look up current documentation, libraries, APIs, error messages, or live facts, and `WebFetch` to read specific public URLs. Cite relevant URLs when answering research questions.'
          ]
        : []),
      ...(suggestedProjectDir
        ? [
            `- Because the user is starting a new app inside a shared workspace folder, create a dedicated project subfolder (such as \`${suggestedProjectDir}/\`) with \`MakeDirectory\` and place all project files inside it.`
          ]
        : []),
      '- Follow ALL steps of whatever plan or project structure you design from start to finish:',
      '  1. Track multi-step work with `TodoWrite`.',
      '  2. Create the project directory and any needed subdirectories (`css/`, `js/`, `src/`, `assets/`) with `MakeDirectory`.',
      '  3. Create and populate EVERY file on disk with complete, working code using `Write` / `Edit`—never leave placeholder stubs or stop after 1–2 files.',
      '- Whenever you need the user to choose between options, architectures, or next features, call `AskUserQuestion` with 2–5 clear `options` (`label` + `description`, plus `multiSelect: true` when multiple can be picked) so they get clickable choice buttons.',
      '- NEVER dump copy-and-paste source files into chat expecting the user to manually create folders or files. Save everything directly to disk first, then summarize what you built.'
    )
  }

  const loadedFiles: string[] = []
  const projectBlocks: string[] = []

  if (loadProjectSettings) {
    const dirs = [...directoryChain(repoRoot, cwd), ...additionalDirs.map((d) => resolve(d))]
    let totalChars = 0

    for (const dir of dirs) {
      const candidates = [
        'AGENTS.md',
        '.dre/instructions.md',
        ...(loadLegacyProjectFiles ? ['CLAUDE.md', '.cursorrules'] : [])
      ]
      for (const name of candidates) {
        if (totalChars >= MAX_TOTAL_INSTRUCTION_CHARS) break
        const fullPath = join(dir, name)
        const content = await readTextIfSmall(fullPath)
        if (!content) continue
        const label = repoRoot ? relative(resolve(repoRoot), fullPath).replace(/\\/g, '/') || name : name
        const clipped = content.slice(0, MAX_TOTAL_INSTRUCTION_CHARS - totalChars)
        totalChars += clipped.length
        loadedFiles.push(label)
        projectBlocks.push(`### Project Instructions (${label})\n\n${clipped}`)
      }
    }
  }

  if (browserConnected) {
    baseLines.push(
      '',
      'LIVE CHROME BROWSER CONTROL (CONNECTED):',
      '- The DRE Code Chrome Extension is connected. You can inspect tabs with `BrowserListTabs`, read DOM & interactive element refs (`e1`, `e2`, ...) with `BrowserReadPage`, capture visual screenshots with `BrowserScreenshot`, read console/network errors with `BrowserConsoleLogs`, and interact via `BrowserNavigate`, `BrowserClick`, `BrowserType`, `BrowserPressKey`, `BrowserScroll`, `BrowserWait`, and `BrowserEvaluate`.',
      '- Always call `BrowserReadPage` or `BrowserScreenshot` before clicking/typing so you target exact element refs (`e1`, `e2`, ...).'
    )
  }

  if (repoMapMarkdown.trim()) {
    baseLines.push('', repoMapMarkdown.trim())
  }

  if (skillsMarkdown.trim()) {
    baseLines.push('', skillsMarkdown.trim())
  }

  if (projectBlocks.length > 0) {
    baseLines.push('', '## Repository Instructions', '', projectBlocks.join('\n\n'))
  }

  if (appendSystemPrompt.trim()) {
    baseLines.push('', '## User Custom Instructions', '', appendSystemPrompt.trim())
  }

  return {
    systemPrompt: baseLines.join('\n'),
    loadedFiles
  }
}
