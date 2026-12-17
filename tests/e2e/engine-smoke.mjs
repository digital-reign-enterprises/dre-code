// Smoke test of the REAL native multi-provider engine + bidirectional MCP bridge,
// with zero external network calls or API cost.
//
// 1. Spins up a local Anthropic-Messages-compatible SSE server on 127.0.0.1.
// 2. Launches DRE Code (real native engine, NOT demo mode), creates a session,
//    and verifies `native-backend.ts` executes a real `Read` tool call and streams
//    the final assistant answer into the transcript.
// 3. Extracts the MCP Stdio Bridge config from Settings > MCP Hub and connects a
//    real `@modelcontextprotocol/sdk` `StdioClientTransport` through
//    `scripts/mcp-stdio-bridge.mjs` into the running Electron app's MCP server.

import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { _electron as electron } from 'playwright'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const artifacts = join(root, 'tests', 'e2e', 'artifacts')
const tid = (id) => `[data-testid="${id}"]`

const packaged = process.argv.includes('--packaged')
if (!packaged && !process.argv.includes('--no-build')) execSync('npx electron-vite build', { cwd: root, stdio: 'inherit' })
const launchTarget = packaged
  ? {
      executablePath: join(
        root,
        'release',
        process.platform === 'win32' ? 'win-unpacked' : 'linux-unpacked',
        process.platform === 'win32' ? 'DRE Code.exe' : 'dre-code'
      )
    }
  : { args: ['.'], cwd: root }
mkdirSync(artifacts, { recursive: true })

const REPLY = 'Hello from the local universal engine test server.'
const requests = []

function sseToolUse(model) {
  const events = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_local_tool_1',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 25, output_tokens: 1 }
        }
      }
    ],
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'toolu_smoke_read_1', name: 'Read', input: {} }
      }
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"file_path":"README.md"}' }
      }
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 12 } }
    ],
    ['message_stop', { type: 'message_stop' }]
  ]
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('')
}

function sseFinalText(model) {
  const events = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_local_final_2',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 48, output_tokens: 1 }
        }
      }
    ],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello from ' } }],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'the local universal engine test server.' } }
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } }
    ],
    ['message_stop', { type: 'message_stop' }]
  ]
  return events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('')
}

const server = createServer((request, response) => {
  let body = ''
  request.on('data', (chunk) => (body += chunk))
  request.on('end', () => {
    const path = request.url.split('?')[0]
    requests.push(`${request.method} ${path}`)
    let parsed = {}
    try {
      parsed = JSON.parse(body || '{}')
    } catch {
      // ignore
    }
    const model = typeof parsed.model === 'string' ? parsed.model : 'claude-sonnet-5-5'
    if (request.method === 'POST' && path === '/v1/messages') {
      const hasToolResult = JSON.stringify(parsed.messages ?? []).includes('tool_result')
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      return response.end(hasToolResult ? sseFinalText(model) : sseToolUse(model))
    }
    response.writeHead(404, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'not found' } }))
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const scratch = mkdtempSync(join(tmpdir(), 'dre-engine-smoke-'))
const userData = join(scratch, 'data')
const project = join(scratch, 'project')
mkdirSync(project, { recursive: true })
writeFileSync(join(project, 'README.md'), '# Universal Engine Smoke Test\n')
writeFileSync(join(project, 'AGENTS.md'), 'Always verify README.md first.\n')

const env = { ...process.env }
for (const name of Object.keys(env)) {
  if (/^(ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_GENERATIVE_|OPENROUTER_)/.test(name)) delete env[name]
}
Object.assign(env, {
  ANTHROPIC_API_KEY: 'sk-ant-local-smoke-placeholder',
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/v1`,
  DRE_CODE_USER_DATA: userData
})
delete env.DRE_CODE_MOCK

let ok = false
const app = await electron.launch({ ...launchTarget, env })
try {
  const page = await app.firstWindow()
  page.setDefaultTimeout(30_000)
  const problems = []
  page.on('pageerror', (error) => problems.push(error.message))

  await page.click(tid('new-session-button'))
  await page.fill(tid('new-session-folder'), project)
  await page.click(tid('new-session-create'))
  await page.fill(tid('composer-input'), 'Read README.md and reply with hello.')
  await page.press(tid('composer-input'), 'Enter')

  await page.locator(`${tid('transcript-item')}[data-kind="text"]`, { hasText: REPLY }).first().waitFor({ timeout: 30_000 })
  await page.locator(`${tid('transcript-item')}[data-kind="result"]`).first().waitFor({ timeout: 30_000 })
  await page.locator(tid('composer-stop')).waitFor({ state: 'detached', timeout: 15_000 })

  // Verify the stdio MCP bridge connects to the running Electron app's MCP Workspace Server!
  await page.click(tid('open-settings'))
  await page.click(tid('settings-tab-mcp'))
  const snippetText = await page.locator('.mcp-code').first().innerText()
  await page.keyboard.press('Escape')

  const parsedMcp = JSON.parse(snippetText)
  const bridgeCfg = parsedMcp.mcpServers['dre-code']
  const mcpClient = new Client({ name: 'smoke-stdio-client', version: '1.0.0' }, { capabilities: {} })
  const stdioTransport = new StdioClientTransport({
    command: bridgeCfg.command,
    args: bridgeCfg.args,
    env: { ...process.env, ...bridgeCfg.env },
    stderr: 'ignore'
  })
  await mcpClient.connect(stdioTransport)
  const mcpRead = await mcpClient.callTool({ name: 'read_file', arguments: { file_path: 'README.md' } })
  const mcpReadText = JSON.stringify(mcpRead.content)
  await mcpClient.close()

  await page.waitForTimeout(400)
  await page.screenshot({ path: join(artifacts, 'engine-smoke.png') })

  const texts = await page.locator(`${tid('transcript-item')}[data-kind="text"]`).allInnerTexts()
  const toolsCount = await page.locator(`${tid('transcript-item')}[data-kind="tool"]`).count()
  console.log('local LLM requests:', requests.length, '| tools in transcript:', toolsCount)
  if (problems.length) console.log('page errors:', problems.join(' | '))

  ok =
    requests.filter((r) => r === 'POST /v1/messages').length >= 2 &&
    texts.some((t) => t.includes(REPLY)) &&
    toolsCount >= 2 && // 1 from native Read + 1 from external MCP read_file!
    mcpReadText.includes('Universal Engine Smoke Test') &&
    problems.length === 0
} catch (error) {
  console.error('smoke test failed:', error)
} finally {
  await app.close().catch(() => {})
  server.close()
  rmSync(scratch, { recursive: true, force: true, maxRetries: 3 })
}
console.log(ok ? 'ENGINE + MCP SMOKE: PASS' : 'ENGINE + MCP SMOKE: FAIL')
process.exit(ok ? 0 : 1)
