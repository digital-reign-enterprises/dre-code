// End-to-end smoke test. Builds the app, launches it with the scripted demo
// engine against a throwaway project and data folder, and drives the main flows:
// create a session, send a prompt, approve tool calls, open every side pane,
// answer a question, approve a plan, open settings.
//
// Usage: npm run test:e2e            (add -- --no-build to reuse the last build)
// Screenshots land in tests/e2e/artifacts/.

import { execFileSync, execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const artifacts = join(root, 'tests', 'e2e', 'artifacts')
// --packaged tests release/win-unpacked (run `npm run package` first) instead of the dev build.
const packaged = process.argv.includes('--packaged')
const skipBuild = packaged || process.argv.includes('--no-build')
const launchTarget = packaged
  ? { executablePath: join(root, 'release', process.platform === 'win32' ? 'win-unpacked' : 'linux-unpacked', process.platform === 'win32' ? 'DRE Code.exe' : 'dre-code') }
  : { args: ['.'], cwd: root }

const tid = (id) => `[data-testid="${id}"]`
const steps = []
const problems = []

function makeProject() {
  const dir = mkdtempSync(join(tmpdir(), 'dre-e2e-project-'))
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src', 'index.ts'), "console.log('hello')\n")
  writeFileSync(join(dir, 'README.md'), '# Sample project\n')
  try {
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
    git('init', '-q')
    git('add', '.')
    git('-c', 'user.name=DRE E2E', '-c', 'user.email=e2e@example.invalid', 'commit', '-q', '-m', 'Initial commit')
    // Leave something for the Changes pane to show.
    writeFileSync(join(dir, 'src', 'index.ts'), "console.log('hello')\nconsole.log('changed')\n")
    writeFileSync(join(dir, 'notes.md'), 'A new, untracked file.\n')
  } catch {
    console.log('git is not available; the Changes pane check will be skipped')
    return { dir, hasGit: false }
  }
  return { dir, hasGit: true }
}

async function main() {
  if (!skipBuild) {
    console.log('building...')
    execSync('npx electron-vite build', { cwd: root, stdio: 'inherit' })
  }
  rmSync(artifacts, { recursive: true, force: true })
  mkdirSync(artifacts, { recursive: true })

  const userData = mkdtempSync(join(tmpdir(), 'dre-e2e-data-'))
  const project = makeProject()

  const app = await electron.launch({
    ...launchTarget,
    env: {
      ...process.env,
      DRE_CODE_MOCK: '1',
      DRE_CODE_MOCK_FAST: '1',
      DRE_CODE_USER_DATA: userData,
      ELECTRON_ENABLE_LOGGING: '1'
    }
  })
  const page = await app.firstWindow()
  page.setDefaultTimeout(20_000)
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console error: ${message.text()}`)
  })

  const shot = async (name) => {
    await page.screenshot({ path: join(artifacts, `${name}.png`) })
  }
  const step = async (name, run) => {
    try {
      await run()
      steps.push({ name, ok: true })
      console.log(`  ok   ${name}`)
    } catch (error) {
      steps.push({ name, ok: false, error: String(error?.message ?? error).split('\n')[0] })
      console.log(`  FAIL ${name}: ${String(error?.message ?? error).split('\n')[0]}`)
      await shot(`failed-${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`).catch(() => {})
    }
  }

  const sendPrompt = async (text) => {
    const input = page.locator(tid('composer-input'))
    await input.click()
    await input.fill(text)
    await input.press('Enter')
    await page.waitForTimeout(250)
    // A slash-command menu may have used the first Enter to complete the command.
    if ((await input.inputValue()).trim().length > 0) await input.press('Enter')
  }
  const resultCount = () => page.locator(`${tid('transcript-item')}[data-kind="result"]`).count()
  /** Approves whatever the agent asks until one more turn result shows up. */
  const approveUntilNextResult = async (before, respond) => {
    const deadline = Date.now() + 30_000
    while ((await resultCount()) <= before) {
      if (Date.now() > deadline) throw new Error('timed out waiting for the turn to finish')
      await respond()
      await page.waitForTimeout(120)
    }
  }
  const clickIfPresent = async (id) => {
    const target = page.locator(tid(id)).first()
    if (await target.isVisible().catch(() => false)) await target.click({ timeout: 2000 }).catch(() => {})
  }

  await step('app starts on the empty state', async () => {
    await page.waitForSelector(tid('new-session-button'))
    await page.waitForSelector(tid('empty-new-session'))
    await shot('01-empty-state')
  })

  await step('create a session', async () => {
    await page.click(tid('new-session-button'))
    await page.fill(tid('new-session-folder'), project.dir)
    await shot('02-new-session-dialog')
    await page.click(tid('new-session-create'))
    await page.waitForSelector(tid('composer-input'))
    if ((await page.locator(tid('sidebar-session')).count()) !== 1) throw new Error('the session is not in the sidebar')
  })

  await step('send a prompt and approve the tool calls', async () => {
    const before = await resultCount()
    await sendPrompt('Add a start-up message to the entry file')
    await page.waitForSelector(tid('permission-card'))
    await shot('03-approval')
    await approveUntilNextResult(before, () => clickIfPresent('permission-allow'))
    await page.getByText('I updated', { exact: false }).first().waitFor()
    if ((await page.locator(`${tid('transcript-item')}[data-kind="tool"]`).count()) < 3) {
      throw new Error('expected at least three tool calls in the transcript')
    }
    await shot('04-turn-finished')
  })

  await step('changes pane lists and shows a diff', async () => {
    await page.click(tid('titlebar-pane-changes'))
    await page.waitForSelector(tid('pane-tab-changes'))
    if (!project.hasGit) return
    await page.waitForSelector(tid('changes-file'))
    await page.locator(tid('changes-file')).first().click()
    await page.waitForTimeout(600)
    await shot('05-changes-pane')
  })

  await step('terminal pane runs a command', async () => {
    await page.click(tid('titlebar-pane-terminal'))
    await page.waitForSelector(`${tid('terminal-host')} .xterm`)
    await page.waitForTimeout(2500)
    await page.locator(`${tid('terminal-host')} .xterm`).click()
    await page.keyboard.type('echo dre-terminal-ok')
    await page.keyboard.press('Enter')
    await page.waitForFunction(
      (selector) => (document.querySelector(selector)?.textContent ?? '').split('dre-terminal-ok').length > 2,
      `${tid('terminal-host')} .xterm-rows`,
      { timeout: 15_000 }
    )
    await shot('06-terminal-pane')
    // App shortcuts must not steal keys meant for the shell (Ctrl+L clears the screen).
    await page.keyboard.press('Control+l')
    await page.waitForTimeout(300)
    const stillInTerminal = await page.evaluate(() => !!document.activeElement?.closest('.xterm'))
    if (!stillInTerminal) throw new Error('Ctrl+L moved focus out of the terminal')
  })

  await step('files pane previews a file', async () => {
    await page.click(tid('titlebar-pane-files'))
    await page.waitForSelector(tid('pane-tab-files'))
    await page.getByText('README.md', { exact: true }).first().click()
    await page.getByText('Sample project', { exact: false }).first().waitFor()
    await shot('07-files-pane')
  })

  await step('tasks pane shows the task list', async () => {
    await page.click(tid('titlebar-pane-tasks'))
    // The step in progress is shown by its "doing" label.
    await page.locator('.tasks-pane').getByText('Running the tests', { exact: true }).waitFor()
    await page.locator('.tasks-pane').getByText('Inspect the project', { exact: true }).waitFor()
    await shot('08-tasks-pane')
    await page.click(tid('titlebar-pane-tasks'))
  })

  await step('answer a question from the agent', async () => {
    const before = await resultCount()
    await sendPrompt('/ask')
    await page.waitForSelector(tid('question-option'))
    await page.locator(tid('question-option')).first().click()
    await shot('09-question')
    await page.click(tid('question-submit'))
    await approveUntilNextResult(before, async () => {})
    await page.getByText('set the tests up with', { exact: false }).first().waitFor()
  })

  await step('approve a plan', async () => {
    const before = await resultCount()
    await sendPrompt('/plan')
    await page.waitForSelector(tid('plan-approve-ask'))
    await shot('10-plan')
    await page.click(tid('plan-approve-ask'))
    await approveUntilNextResult(before, async () => {})
    await page.getByText('Plan approved', { exact: false }).first().waitFor()
  })

  await step('deny a tool call', async () => {
    const before = await resultCount()
    await sendPrompt('Do it once more')
    await page.waitForSelector(tid('permission-deny'))
    await page.click(tid('permission-deny'))
    await approveUntilNextResult(before, async () => {})
    await page.getByText('did not run that command', { exact: false }).first().waitFor()
    await shot('11-denied')
  })

  await step('settings open on every tab', async () => {
    await page.click(tid('open-settings'))
    for (const tab of ['general', 'agent', 'account', 'mcp', 'about']) {
      await page.click(tid(`settings-tab-${tab}`))
      await page.waitForTimeout(150)
      await shot(`12-settings-${tab}`)
    }
    await page.keyboard.press('Escape')
    await page.waitForSelector(tid('settings-tab-general'), { state: 'detached' })
  })

  await step('sessions survive a restart', async () => {
    const title = await page.locator(tid('sidebar-session')).first().innerText()
    if (!title.trim()) throw new Error('the session row has no title')
  })

  await app.close().catch(() => {})

  // Second launch with the same data folder: the session and its history must come back.
  const again = await electron.launch({
    ...launchTarget,
    env: { ...process.env, DRE_CODE_MOCK: '1', DRE_CODE_MOCK_FAST: '1', DRE_CODE_USER_DATA: userData }
  })
  const page2 = await again.firstWindow()
  page2.setDefaultTimeout(20_000)
  try {
    await page2.waitForSelector(tid('sidebar-session'))
    await page2.getByText('I updated', { exact: false }).first().waitFor()
    await page2.screenshot({ path: join(artifacts, '13-after-restart.png') })
    steps.push({ name: 'history is restored after a restart', ok: true })
    console.log('  ok   history is restored after a restart')
  } catch (error) {
    steps.push({ name: 'history is restored after a restart', ok: false, error: String(error?.message ?? error).split('\n')[0] })
    console.log(`  FAIL history is restored after a restart: ${String(error?.message ?? error).split('\n')[0]}`)
    await page2.screenshot({ path: join(artifacts, 'failed-after-restart.png') }).catch(() => {})
  }
  await again.close().catch(() => {})

  rmSync(userData, { recursive: true, force: true, maxRetries: 3 })
  rmSync(project.dir, { recursive: true, force: true, maxRetries: 3 })

  const failed = steps.filter((entry) => !entry.ok)
  console.log(`\n${steps.length - failed.length}/${steps.length} steps passed`)
  if (problems.length > 0) {
    console.log(`\n${problems.length} error(s) reported by the page:`)
    for (const problem of [...new Set(problems)].slice(0, 20)) console.log(`  - ${problem}`)
  }
  process.exit(failed.length > 0 || problems.length > 0 ? 1 : 0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
