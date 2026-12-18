import {
  Cpu,
  Eye,
  GitBranch,
  Globe,
  Keyboard,
  Rocket,
  RotateCcw,
  Sparkles,
  SquareTerminal
} from 'lucide-react'
import { useCallback, useMemo, useState, type ReactNode } from 'react'
import { useApp } from '../store/app'
import { Button } from '../ui/Button'
import { Dialog } from '../ui/Dialog'
import './GuideDialog.css'

interface GuideSection {
  id: string
  title: string
  subtitle: string
  icon: ReactNode
  keywords: string
  content: ReactNode
}

const SECTIONS: readonly GuideSection[] = [
  {
    id: 'start',
    title: 'Quick Start',
    subtitle: 'Sessions, folders, local/cloud models, and approval modes.',
    icon: <Rocket size={14} />,
    keywords: 'new session folder multi folder lm studio ollama api key approval mode ask first accept edits plan auto',
    content: (
      <>
        <div className="guide__card">
          <h4>1. Pick a project folder (or multiple folders)</h4>
          <p>
            Click <strong>New session</strong> (<code>Ctrl+N</code>) to choose your primary project folder. Need the AI to
            work across two folders at once (like a frontend + backend)? Click the folder pill in the top bar or the{' '}
            <strong>+ folder</strong> icon in the <strong>Files</strong> pane to attach extra folders.
          </p>
        </div>
        <div className="guide__card">
          <h4>2. Connect local or cloud AI models</h4>
          <p>
            DRE Code auto-discovers <strong>LM Studio</strong> and <strong>Ollama</strong> locally with zero API keys, and
            supports Anthropic, OpenAI, Google Gemini, OpenRouter, and custom OpenAI-compatible endpoints in{' '}
            <strong>Settings → Providers</strong>. Switch models anytime right from the composer pill.
          </p>
        </div>
        <div className="guide__card">
          <h4>3. Approval Modes</h4>
          <ul>
            <li>
              <strong>Ask first</strong> — Prompts you before editing files or running shell commands.
            </li>
            <li>
              <strong>Accept edits</strong> — Automatically writes/edits files while still asking before shell commands.
            </li>
            <li>
              <strong>Plan</strong> — Read-only mode; inspects the repo and builds a step-by-step plan for you to approve.
            </li>
            <li>
              <strong>Auto / No approvals</strong> — Runs commands &amp; edits autonomously (if enabled in Settings).
            </li>
          </ul>
        </div>
      </>
    )
  },
  {
    id: 'preview',
    title: 'Side Panes & Live Preview',
    subtitle: 'Closable tabs, multi-tab Live Preview, Click-to-Edit, Snap Preview & Pop-Out Window.',
    icon: <Eye size={14} />,
    keywords: 'preview tabs close window html localhost viewport mobile tablet console errors send to agent picker inspect click-to-edit snap screenshot capture popout pop-out multi monitor always on top dock back',
    content: (
      <>
        <div className="guide__card">
          <h4>Closable Right-Pane Tabs</h4>
          <p>
            Click any icon in the top-right bar (<strong>Preview</strong>, <strong>Output</strong>, <strong>Changes</strong>,{' '}
            <strong>Terminal</strong>, <strong>Files</strong>, <strong>Tasks</strong>) to open only that pane. Each tab has its own{' '}
            <strong>×</strong> button (or middle-click) to close just that tab without closing the others, and a{' '}
            <strong>+</strong> menu to open more.
          </p>
        </div>
        <div className="guide__card">
          <h4>Multi-Tab Live Preview, Click-to-Edit, Snap Preview &amp; Pop-Out Window</h4>
          <ul>
            <li>
              Open multiple workspace <code>.html</code> files or <code>localhost:&lt;port&gt;</code> dev servers as separate tabs
              inside <strong>Preview</strong>, each with its own <strong>×</strong> close button.
            </li>
            <li>
              Click <strong>+</strong> in Preview to pick from discovered HTML files, running background servers, or localhost presets.
            </li>
            <li>
              <strong>Click-to-Edit Element Picker</strong> (crosshair icon) lets you hover and click any element inside a
              workspace HTML preview to attach its exact CSS selector, dimensions, computed styles, and HTML straight into the
              composer.
            </li>
            <li>
              <strong>Snap Preview</strong> (camera icon) captures a crisp PNG screenshot of the current Live Preview viewport
              (workspace HTML or running <code>localhost</code> dev server) and attaches it directly to your composer for vision
              models.
            </li>
            <li>
              <strong>Pop-Out Multi-Monitor Window</strong> (picture-in-picture icon) detaches Live Preview into a standalone window
              (auto-placed on your second monitor when connected) with <strong>Always on Top</strong>, auto-reload, and live
              Click-to-Edit / Snap Preview / Console error relay back to the main window.
            </li>
            <li>
              Test responsive layouts with <strong>Desktop</strong>, <strong>Tablet</strong>, and <strong>Mobile</strong> buttons.
            </li>
            <li>
              Runtime errors in the preview are captured in the bottom <strong>Console</strong> bar — click{' '}
              <strong>Send errors to agent</strong> to paste/send them straight to the AI to fix.
            </li>
          </ul>
        </div>
      </>
    )
  },
  {
    id: 'git',
    title: 'Git & Changes Pane',
    subtitle: 'Staging, per-hunk controls, commits, Push/Pull, PRs & Parallel Worktrees.',
    icon: <GitBranch size={14} />,
    keywords: 'git changes stage unstage commit discard branch diff init initialize draft message push pull pr pull request hunk revert worktree fork parallel merge',
    content: (
      <>
        <div className="guide__card">
          <h4>What is Git here?</h4>
          <p>
            Git is a save-history system for your code folder. If your folder isn’t tracked by Git yet, open the{' '}
            <strong>Changes</strong> tab and click <strong>Initialize Git Repository</strong>. Once enabled, every edited or new file
            appears in <strong>Changes</strong> with a color-coded diff.
          </p>
        </div>
        <div className="guide__card">
          <h4>How to save (Commit) your work</h4>
          <ol>
            <li>
              <strong>Review &amp; Stage</strong> — Click a file to view its green/red diff. Click <strong>+</strong> next to a file
              (or <strong>Stage all</strong>) to put it in the <strong>Staged</strong> list for your next save point.
            </li>
            <li>
              <strong>Write or Draft Message</strong> — Type a short summary (or click <strong>Draft message</strong> to let the AI
              summarize your diff automatically).
            </li>
            <li>
              <strong>Commit</strong> — Click <strong>Commit</strong> (or press <code>Ctrl+Enter</code>). If nothing is staged yet,
              clicking <strong>Stage all &amp; Commit</strong> saves everything in one click.
            </li>
          </ol>
        </div>
        <div className="guide__card">
          <h4>Branches &amp; Discarding</h4>
          <ul>
            <li>
              <strong>Per-Hunk Staging &amp; Revert</strong> — Hover any diff hunk header (<code>@@ ... @@</code>) to{' '}
              <strong>Stage hunk</strong>, <strong>Unstage hunk</strong>, or <strong>Revert</strong> just that block instead
              of the entire file.
            </li>
            <li>
              <strong>Push, Pull &amp; GitHub PR</strong> — Use the <strong>Pull</strong>, <strong>Push / Publish</strong>, and{' '}
              <strong>PR</strong> buttons right below the branch selector to sync with <code>origin</code> or open a GitHub Pull
              Request via <code>gh</code>.
            </li>
            <li>
              <strong>Parallel Worktree Agents (Fork &amp; Merge)</strong> — Click the <strong>Fork in worktree</strong> button in the
              top bar (or sidebar <code>...</code> menu) to spin up an isolated Git worktree session on its own branch so two agents
              can work side-by-side without file conflicts. When finished, use the <strong>Merge</strong> bar in{' '}
              <strong>Changes</strong> to merge back into your main branch safely.
            </li>
            <li>
              <strong>Switch / Create Branch</strong> — Click the branch name in the Changes toolbar to switch branches or create a
              new experimental branch (e.g. <code>feat/new-ui</code>).
            </li>
            <li>
              <strong>Discard Changes</strong> — Click the undo arrow (<code>↺</code>) then <strong>Sure?</strong> to permanently
              revert a file back to its last commit.
            </li>
          </ul>
        </div>
      </>
    )
  },
  {
    id: 'rewind',
    title: 'Checkpoints & Rewind',
    subtitle: 'Instant per-turn undo for files, chat history, or both.',
    icon: <RotateCcw size={14} />,
    keywords: 'rewind undo checkpoint restore files chat rollback',
    content: (
      <>
        <div className="guide__card">
          <h4>Automatic Turn Snapshots</h4>
          <p>
            Before every turn mutates files, DRE Code automatically saves a content-addressed checkpoint of the files touched in that
            turn. Hover over any prompt you sent and click <strong>↺ Rewind</strong> to choose:
          </p>
          <ul>
            <li>
              <strong>Restore files &amp; rewind chat</strong> — Rolls files back to before that turn and puts your prompt back in the
              composer so you can tweak and resend it.
            </li>
            <li>
              <strong>Restore files only</strong> — Keeps the chat transcript intact while reverting file edits.
            </li>
            <li>
              <strong>Rewind chat only</strong> — Trims the conversation without touching files on disk.
            </li>
          </ul>
        </div>
      </>
    )
  },
  {
    id: 'terminal',
    title: 'Output, Terminal & Servers',
    subtitle: 'Live streaming command output, full diffs, shell terminal, and background servers.',
    icon: <SquareTerminal size={14} />,
    keywords: 'output pane shell streaming terminal background server localhost tasks stop pid',
    content: (
      <>
        <div className="guide__card">
          <h4>Clean Chat + Output Side Pane</h4>
          <p>
            Command outputs and code diffs stay compact in chat as single-line activity rows. Click any <code>Shell</code>,{' '}
            <code>Write</code>, or <code>Edit</code> row (or its side-pane icon) to view live streaming terminal logs or full
            colorized diffs in the <strong>Output</strong> pane.
          </p>
        </div>
        <div className="guide__card">
          <h4>Background Dev Servers &amp; Interactive Terminal</h4>
          <ul>
            <li>
              When the agent starts a long-running server (<code>background: true</code>), a pulsing green{' '}
              <strong>N server</strong> pill appears in the top bar.
            </li>
            <li>
              Open <strong>Tasks → Background servers</strong> to view live logs, click detected <code>localhost</code> URLs to open
              them in <strong>Live Preview</strong>, or click <strong>Stop</strong> to kill the server cleanly.
            </li>
            <li>
              Use the <strong>Terminal</strong> tab anytime for an interactive PowerShell / bash shell inside your workspace.
            </li>
          </ul>
        </div>
      </>
    )
  },
  {
    id: 'skills',
    title: 'Slash Commands, Skills & Prompt Library',
    subtitle: 'Built-in workflows, .dre/skills/ commands, and reusable saved prompt templates.',
    icon: <Sparkles size={14} />,
    keywords: 'slash commands review test fix commit skills map search plan ask compact clear skill.md prompt library templates saved reusable',
    content: (
      <>
        <div className="guide__card">
          <h4>Built-in Slash Commands</h4>
          <table className="guide__cmds">
            <thead>
              <tr>
                <th>Command</th>
                <th>What it does</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>/review [focus]</td>
                <td>Reviews uncommitted git changes or target files for bugs and edge cases.</td>
              </tr>
              <tr>
                <td>/test [filter]</td>
                <td>Detects and runs your project test suite, then summarizes failures.</td>
              </tr>
              <tr>
                <td>/fix [issue]</td>
                <td>Diagnoses failing tests/errors, applies a minimal fix, and re-verifies.</td>
              </tr>
              <tr>
                <td>/commit [hint]</td>
                <td>Audits git changes for secrets, drafts a commit message, and commits.</td>
              </tr>
              <tr>
                <td>/skills</td>
                <td>Lists all discovered project &amp; global skills plus slash commands.</td>
              </tr>
              <tr>
                <td>/map [query]</td>
                <td>Displays the compact Workspace Repo Map injected for this project.</td>
              </tr>
              <tr>
                <td>/search [query]</td>
                <td>Runs a live web search and grounds the response in current sources.</td>
              </tr>
              <tr>
                <td>/plan / /ask</td>
                <td>Switches to Plan mode, or asks you clarifying choices first.</td>
              </tr>
              <tr>
                <td>/compact / /clear</td>
                <td>Summarises earlier turns to save context, or clears context cleanly.</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div className="guide__card">
          <h4>Prompt Library &amp; Saved Templates</h4>
          <p>
            Click <strong>+ → Prompt Library</strong> in the composer (or press <code>Ctrl+K</code> and type{' '}
            <strong>Prompt Library</strong>) to browse starter prompts, save your current composer draft as a reusable
            template, organize by category, and insert or send any template in one click.
          </p>
        </div>
        <div className="guide__card">
          <h4>Creating Custom Skills (<code>.dre/skills/</code>)</h4>
          <p>
            Create a markdown file at <code>.dre/skills/&lt;name&gt;/SKILL.md</code> (project-level) or{' '}
            <code>~/.dre-code/skills/&lt;name&gt;/SKILL.md</code> (global). It automatically appears in <code>/</code> autocomplete!
          </p>
          <pre className="guide__code">{`---\nname: deploy-check\ndescription: Verify build and prepare release notes\nmodel: openai:gpt-4.1\nmode: plan\n---\nCheck {{args}} for build readiness.`}</pre>
        </div>
      </>
    )
  },
  {
    id: 'routing',
    title: 'Smart Context, Routing & Auto-Verify',
    subtitle: 'Repo Map, context compression, multi-model routing, and post-edit verification.',
    icon: <Cpu size={14} />,
    keywords: 'repo map context compression routing planmodel fastmodel auto verify verify.json typecheck',
    content: (
      <>
        <div className="guide__card">
          <h4>Workspace Repo Map &amp; Context Compression</h4>
          <p>
            DRE Code indexes your project symbols automatically (toggle in <strong>Settings → Agent → Workspace Repo Map</strong>) and
            compresses bulky code blocks in older turns once your conversation grows, keeping local &amp; cloud models sharp.
          </p>
        </div>
        <div className="guide__card">
          <h4>Model Routing &amp; Auto-Verify Loop</h4>
          <ul>
            <li>
              <strong>Planning &amp; review model</strong> (Settings → Agent) — Automatically used for Plan mode, <code>/plan</code>,
              and <code>/review</code>.
            </li>
            <li>
              <strong>Fast model</strong> (Settings → Agent) — Automatically used for context compaction and Voice Mode turns.
            </li>
            <li>
              <strong>Auto-verify after edits</strong> — Runs your project’s typecheck/test command after file edits and feeds any
              failure back to the AI to fix (configure in Settings → Agent or <code>.dre/verify.json</code>).
            </li>
          </ul>
        </div>
      </>
    )
  },
  {
    id: 'extras',
    title: 'Voice, Web Search, Shortcuts & MCP',
    subtitle: 'Neural Voice Mode, live web search, system tray, keyboard shortcuts, and MCP Hub.',
    icon: <Keyboard size={14} />,
    keywords: 'voice kokoro whisper web search mcp hub tray shortcuts keyboard ctrl command palette ctrl+k spotlight sync export import profile backup updates',
    content: (
      <>
        <div className="guide__card">
          <h4>Voice Mode, Web Search &amp; System Tray</h4>
          <ul>
            <li>
              <strong>Voice Mode</strong> — Toggle <strong>Voice</strong> in the composer for local Whisper speech-to-text + Kokoro-82M
              neural voice replies (choose voices &amp; preview in Settings → Agent).
            </li>
            <li>
              <strong>Live Web Search</strong> — Toggle <strong>Web</strong> in the composer or use <code>/search</code> for zero-key
              live web lookups and page fetching.
            </li>
            <li>
              <strong>System Tray</strong> — Closing the window keeps active sessions &amp; the MCP server alive in the system tray
              (toggle in Settings → General).
            </li>
            <li>
              <strong>Cross-Machine Profile Sync &amp; Update Checker</strong> — In <strong>Settings → About</strong>, export a
              portable JSON bundle of your Prompt Library templates, global skills, providers, and MCP configs (zero API keys/secrets)
              to move between PCs, or check for new DRE Code releases.
            </li>
            <li>
              <strong>Diagnostics &amp; Bug Reporting</strong> — Errors are logged locally with automatic API-key &amp; path
              redaction. In <strong>Settings → About</strong> (or <code>Ctrl+K</code>), open your logs folder, export/copy a
              redacted diagnostic report, or open a pre-filled GitHub bug report.
            </li>
          </ul>
        </div>
        <div className="guide__card">
          <h4>Keyboard Shortcuts</h4>
          <div className="guide__grid">
            <div className="guide__shortcut">
              <span>Command Palette</span>
              <span className="kbd">Ctrl+K</span>
            </div>
            <div className="guide__shortcut">
              <span>New session</span>
              <span className="kbd">Ctrl+N</span>
            </div>
            <div className="guide__shortcut">
              <span>Toggle sidebar</span>
              <span className="kbd">Ctrl+B</span>
            </div>
            <div className="guide__shortcut">
              <span>Toggle Terminal pane</span>
              <span className="kbd">Ctrl+J</span>
            </div>
            <div className="guide__shortcut">
              <span>Toggle Changes pane</span>
              <span className="kbd">Ctrl+Shift+D</span>
            </div>
            <div className="guide__shortcut">
              <span>Focus composer</span>
              <span className="kbd">Ctrl+L</span>
            </div>
            <div className="guide__shortcut">
              <span>Open Settings</span>
              <span className="kbd">Ctrl+,</span>
            </div>
          </div>
        </div>
      </>
    )
  },
  {
    id: 'chrome',
    title: 'Chrome Browser Control',
    subtitle: 'Control live Chrome tabs, capture screenshots, and send page context to DRE Code.',
    icon: <Globe size={14} />,
    keywords: 'chrome extension browser control side panel pairing click type navigate screenshot console logs pick element',
    content: (
      <>
        <div className="guide__card">
          <h4>1. Pair the Chrome Extension</h4>
          <p>
            Open <strong>Settings → Browser</strong> in DRE Code, click <strong>Open Extension Folder</strong>, load the{' '}
            <code>chrome-extension</code> folder via <code>chrome://extensions</code> (Developer mode → Load unpacked),
            then paste your Pairing Code into the Chrome extension&apos;s side panel and click <strong>Connect</strong>.
          </p>
        </div>
        <div className="guide__card">
          <h4>2. Agent Browser Automation &amp; Approvals</h4>
          <ul>
            <li>
              <strong>Read &amp; Inspect</strong> — Agents can list tabs, read interactive element refs (<code>e1</code>,{' '}
              <code>e2</code>…), capture screenshots, and read console/network errors.
            </li>
            <li>
              <strong>Click, Type &amp; Navigate</strong> — Mutating actions go through <strong>PermissionDock</strong> (or
              you can pause control anytime from the Chrome side panel).
            </li>
            <li>
              <strong>Push from Chrome</strong> — Use <strong>Send Page</strong>, <strong>Snap Screenshot</strong>,{' '}
              <strong>Pick Element</strong>, or <strong>Console Errors</strong> directly from Chrome into DRE Code&apos;s composer.
            </li>
          </ul>
        </div>
      </>
    )
  }
]

export function GuideDialog() {
  const open = useApp((state) => state.ui.guideOpen)
  const section = useApp((state) => state.ui.guideSection)
  const setUi = useApp((state) => state.setUi)
  const [query, setQuery] = useState('')

  const close = useCallback(() => setUi({ guideOpen: false }), [setUi])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return SECTIONS
    return SECTIONS.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.subtitle.toLowerCase().includes(q) ||
        s.keywords.toLowerCase().includes(q)
    )
  }, [query])

  const active = useMemo(
    () => filtered.find((s) => s.id === section) ?? filtered[0] ?? SECTIONS[0],
    [filtered, section]
  )

  if (!open) return null

  return (
    <Dialog
      open={open}
      onClose={close}
      title="DRE Code Guide"
      width={880}
      footer={
        <Button variant="primary" onClick={close}>
          Done
        </Button>
      }
    >
      <div className="guide-dialog__body">
      <aside className="guide__nav" aria-label="Guide topics">
        <input
          className="input guide__search"
          placeholder="Search guide…"
          aria-label="Search guide topics"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="guide__nav-list">
          {filtered.length === 0 ? (
            <p className="muted" style={{ fontSize: 12, padding: '6px 4px', margin: 0 }}>
              No matching topics.
            </p>
          ) : (
            filtered.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className={active.id === entry.id ? 'guide__nav-item is-active' : 'guide__nav-item'}
                onClick={() => setUi({ guideSection: entry.id })}
              >
                {entry.icon}
                <span className="truncate">{entry.title}</span>
              </button>
            ))
          )}
        </div>
      </aside>

      <div className="guide__content selectable">
        <div className="guide__hero">
          <h3>
            {active.icon}
            {active.title}
          </h3>
          <p>{active.subtitle}</p>
        </div>
        {active.content}
      </div>
      </div>
    </Dialog>
  )
}
