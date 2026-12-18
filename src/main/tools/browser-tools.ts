// 13 Chrome browser-control tools powered by BrowserBridgeService.
// Read-only tools inspect tabs, DOM/interactive refs, screenshots, console/network logs,
// and wait conditions; mutating tools navigate, click, type, press keys, scroll, and evaluate JS.

import { z } from 'zod'
import type { BrowserBridgeService } from '../services/browser-bridge'
import type { ToolExecutionContext, WorkspaceToolDefinition } from './types'

export const BROWSER_READ_TOOL_NAMES = new Set([
  'BrowserListTabs',
  'BrowserReadPage',
  'BrowserScreenshot',
  'BrowserConsoleLogs',
  'BrowserWait'
])

export const BROWSER_ACTION_TOOL_NAMES = new Set([
  'BrowserNavigate',
  'BrowserNewTab',
  'BrowserCloseTab',
  'BrowserClick',
  'BrowserType',
  'BrowserPressKey',
  'BrowserScroll',
  'BrowserEvaluate'
])

export const LOCAL_BROWSER_CORE_TOOLS = new Set([
  'BrowserListTabs',
  'BrowserNavigate',
  'BrowserReadPage',
  'BrowserScreenshot',
  'BrowserClick',
  'BrowserType',
  'BrowserScroll',
  'BrowserConsoleLogs'
])

export function isBrowserToolName(name: string): boolean {
  return BROWSER_READ_TOOL_NAMES.has(name) || BROWSER_ACTION_TOOL_NAMES.has(name)
}

function validateHttpUrl(rawUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Only http:// and https:// URLs are permitted (got ${parsed.protocol}).`)
  }
  return parsed.toString()
}

function formatResultText(result: unknown): string {
  if (typeof result === 'string') return result
  return JSON.stringify(result, null, 2)
}

export function createBrowserTools(bridge: BrowserBridgeService): WorkspaceToolDefinition[] {
  const callBridge = (method: string, params: Record<string, unknown>, ctx: ToolExecutionContext, timeoutMs?: number) =>
    bridge.call<Record<string, unknown>>(method, params, { signal: ctx.signal, timeoutMs })

  return [
    {
      name: 'BrowserListTabs',
      description: 'List open tabs in the connected Chrome browser (tab IDs, active status, titles, URLs).',
      schema: z.object({
        windowId: z.number().int().optional().describe('Optional Chrome window ID to filter tabs.')
      }),
      async execute(input, ctx) {
        const res = await callBridge('list_tabs', input, ctx)
        return { text: formatResultText(res), structured: res }
      }
    },
    {
      name: 'BrowserReadPage',
      description:
        'Read the current page title, URL, visible text, and numbered interactive element refs (e1, e2, ...) from a Chrome tab. Use these refs with BrowserClick and BrowserType.',
      schema: z.object({
        tabId: z.number().int().optional().describe('Target tab ID (defaults to active tab).'),
        selector: z.string().optional().describe('Optional CSS selector to scope reading.'),
        maxChars: z.number().int().min(200).max(50000).optional().describe('Maximum text characters to return.'),
        includeHidden: z.boolean().optional().describe('Include hidden elements if true.')
      }),
      async execute(input, ctx) {
        const res = await callBridge('read_page', input, ctx)
        return { text: formatResultText(res), structured: res }
      }
    },
    {
      name: 'BrowserScreenshot',
      description:
        'Capture a visual screenshot of the active or specified Chrome tab so you can inspect layout, styling, and UI state.',
      schema: z.object({
        tabId: z.number().int().optional().describe('Target tab ID (defaults to active tab).'),
        format: z.enum(['jpeg', 'png']).optional().describe('Image format (default jpeg).'),
        quality: z.number().int().min(10).max(100).optional().describe('JPEG quality (10-100).'),
        maxWidth: z.number().int().min(320).max(2560).optional().describe('Downscale width in pixels (default 1440).')
      }),
      async execute(input, ctx) {
        const res = await callBridge('screenshot', input, ctx)
        const dataBase64 = typeof res.dataBase64 === 'string' ? res.dataBase64 : ''
        const mediaType = res.mediaType === 'image/png' ? 'image/png' : 'image/jpeg'
        const width = typeof res.width === 'number' ? res.width : 0
        const height = typeof res.height === 'number' ? res.height : 0
        const title = typeof res.title === 'string' ? res.title : ''
        const url = typeof res.url === 'string' ? res.url : ''
        const summary = `Captured screenshot (${width}x${height} ${mediaType}) of "${title}" (${url}).`
        if (!dataBase64) {
          return { text: summary, structured: res }
        }
        return {
          text: summary,
          structured: { width, height, mediaType, title, url },
          images: [{ mediaType, dataBase64 }]
        }
      }
    },
    {
      name: 'BrowserConsoleLogs',
      description: 'Read buffered console logs, uncaught errors, and failed network requests from a Chrome tab.',
      schema: z.object({
        tabId: z.number().int().optional().describe('Target tab ID (defaults to active tab).'),
        level: z.enum(['all', 'error', 'warn', 'log', 'network']).optional().describe('Filter log level.'),
        clear: z.boolean().optional().describe('Clear buffered logs after reading.')
      }),
      async execute(input, ctx) {
        const res = await callBridge('console_logs', input, ctx)
        return { text: formatResultText(res), structured: res }
      }
    },
    {
      name: 'BrowserWait',
      description: 'Wait for a CSS selector state, visible text, or a fixed delay in milliseconds in a Chrome tab.',
      schema: z.object({
        tabId: z.number().int().optional().describe('Target tab ID (defaults to active tab).'),
        selector: z.string().optional().describe('CSS selector to wait for.'),
        text: z.string().optional().describe('Visible text substring to wait for.'),
        state: z.enum(['visible', 'attached', 'hidden']).optional().describe('Expected state for selector.'),
        ms: z.number().int().min(50).max(15000).optional().describe('Fixed wait duration in milliseconds.'),
        timeoutMs: z.number().int().min(200).max(20000).optional().describe('Maximum wait timeout in milliseconds.')
      }),
      async execute(input, ctx) {
        const res = await callBridge('wait', input, ctx, 25_000)
        return { text: formatResultText(res), structured: res }
      }
    },
    {
      name: 'BrowserNavigate',
      description: 'Navigate a Chrome tab to an http:// or https:// URL, or go back, forward, or reload.',
      schema: z.object({
        tabId: z.number().int().optional().describe('Target tab ID (defaults to active tab).'),
        url: z.string().optional().describe('Public http:// or https:// URL to navigate to.'),
        action: z.enum(['back', 'forward', 'reload']).optional().describe('Browser history/reload action.'),
        waitUntilLoad: z.boolean().optional().describe('Wait for page load completion (default true).')
      }),
      async execute(input, ctx) {
        const nextInput = { ...input }
        if (typeof nextInput.url === 'string' && nextInput.url.trim()) {
          nextInput.url = validateHttpUrl(nextInput.url)
        } else if (!nextInput.action) {
          throw new Error('Either url or action (back, forward, reload) is required.')
        }
        const res = await callBridge('navigate', nextInput, ctx, 30_000)
        return { text: formatResultText(res), structured: res }
      }
    },
    {
      name: 'BrowserNewTab',
      description: 'Open a new tab in Chrome, optionally navigating to an http:// or https:// URL.',
      schema: z.object({
        url: z.string().optional().describe('Optional http:// or https:// URL to open.'),
        active: z.boolean().optional().describe('Whether to focus the new tab (default true).')
      }),
      async execute(input, ctx) {
        const nextInput = { ...input }
        if (typeof nextInput.url === 'string' && nextInput.url.trim()) {
          nextInput.url = validateHttpUrl(nextInput.url)
        }
        const res = await callBridge('new_tab', nextInput, ctx)
        return { text: formatResultText(res), structured: res }
      }
    },
    {
      name: 'BrowserCloseTab',
      description: 'Close a specific Chrome tab by tabId.',
      schema: z.object({
        tabId: z.number().int().describe('Tab ID to close.')
      }),
      async execute(input, ctx) {
        const res = await callBridge('close_tab', input, ctx)
        return { text: formatResultText(res), structured: res }
      }
    },
    {
      name: 'BrowserClick',
      description:
        'Click an element in a Chrome tab by ref (e.g. "e3" from BrowserReadPage), CSS selector, visible text, or viewport coordinates.',
      schema: z.object({
        tabId: z.number().int().optional().describe('Target tab ID (defaults to active tab).'),
        ref: z.string().optional().describe('Element ref ID from BrowserReadPage (e.g. "e1").'),
        selector: z.string().optional().describe('CSS selector to click.'),
        text: z.string().optional().describe('Visible text of the button/link to click.'),
        x: z.number().optional().describe('Viewport X coordinate.'),
        y: z.number().optional().describe('Viewport Y coordinate.'),
        doubleClick: z.boolean().optional().describe('Perform a double-click if true.')
      }),
      async execute(input, ctx) {
        const res = await callBridge('click', input, ctx)
        return { text: formatResultText(res), structured: res }
      }
    },
    {
      name: 'BrowserType',
      description:
        'Type text into an input, textarea, or contenteditable element (or select an option in <select>) in a Chrome tab.',
      schema: z.object({
        tabId: z.number().int().optional().describe('Target tab ID (defaults to active tab).'),
        ref: z.string().optional().describe('Element ref ID from BrowserReadPage.'),
        selector: z.string().optional().describe('CSS selector of the input.'),
        text: z.string().describe('Text to type or enter.'),
        clear: z.boolean().optional().describe('Clear existing value before typing (default true).'),
        pressEnter: z.boolean().optional().describe('Dispatch Enter key after typing.'),
        selectOption: z.string().optional().describe('Option value or label when targeting a <select>.')
      }),
      async execute(input, ctx) {
        const res = await callBridge('type', input, ctx)
        return { text: formatResultText(res), structured: res }
      }
    },
    {
      name: 'BrowserPressKey',
      description: 'Press a keyboard key (e.g. Enter, Escape, Tab, ArrowDown) with optional modifier keys in a Chrome tab.',
      schema: z.object({
        tabId: z.number().int().optional().describe('Target tab ID (defaults to active tab).'),
        key: z.string().describe('Key name (e.g. Enter, Escape, Tab, ArrowDown, a).'),
        ref: z.string().optional().describe('Optional element ref to focus first.'),
        selector: z.string().optional().describe('Optional CSS selector to focus first.'),
        ctrl: z.boolean().optional(),
        shift: z.boolean().optional(),
        alt: z.boolean().optional(),
        meta: z.boolean().optional()
      }),
      async execute(input, ctx) {
        const res = await callBridge('press_key', input, ctx)
        return { text: formatResultText(res), structured: res }
      }
    },
    {
      name: 'BrowserScroll',
      description: 'Scroll the page or a scrollable container in a Chrome tab.',
      schema: z.object({
        tabId: z.number().int().optional().describe('Target tab ID (defaults to active tab).'),
        direction: z.enum(['up', 'down', 'left', 'right', 'top', 'bottom']).optional().describe('Scroll direction.'),
        amount: z.number().int().min(1).max(20000).optional().describe('Scroll pixels (default 600).'),
        ref: z.string().optional().describe('Optional element ref to scroll into view or scroll inside.'),
        selector: z.string().optional().describe('Optional CSS selector to scroll.')
      }),
      async execute(input, ctx) {
        const res = await callBridge('scroll', input, ctx)
        return { text: formatResultText(res), structured: res }
      }
    },
    {
      name: 'BrowserEvaluate',
      description: 'Evaluate a JavaScript expression inside the live Chrome tab via the Chrome Debugger Runtime.',
      schema: z.object({
        tabId: z.number().int().optional().describe('Target tab ID (defaults to active tab).'),
        expression: z.string().min(1).max(20000).describe('JavaScript expression to evaluate in the page context.')
      }),
      async execute(input, ctx) {
        const res = await callBridge('evaluate', input, ctx)
        return { text: formatResultText(res), structured: res }
      }
    }
  ]
}
