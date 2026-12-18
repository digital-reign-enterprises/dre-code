import { describe, expect, it, vi } from 'vitest'
import { PermissionRuleEngine } from '../../src/main/permissions/rule-engine'
import type { BrowserBridgeService } from '../../src/main/services/browser-bridge'
import {
  BROWSER_ACTION_TOOL_NAMES,
  BROWSER_READ_TOOL_NAMES,
  createBrowserTools
} from '../../src/main/tools/browser-tools'
import type { ToolExecutionContext } from '../../src/main/tools/types'
import type { PermissionRule } from '../../src/shared/types'

function dummyCtx(mode: 'default' | 'plan' | 'auto' = 'default'): ToolExecutionContext {
  return {
    sessionId: 'sess-1',
    cwd: '/tmp/proj',
    projectRoot: '/tmp/proj',
    signal: new AbortController().signal,
    extraEnv: {},
    getPermissionMode: () => mode,
    setPermissionMode: async () => {}
  }
}

describe('browser-tools', () => {
  it('registers all 13 browser tools and rejects non-http(s) URLs', async () => {
    const call = vi.fn(async () => ({ ok: true }))
    const bridge = { call } as unknown as BrowserBridgeService
    const tools = createBrowserTools(bridge)

    expect(tools).toHaveLength(13)
    const names = new Set(tools.map((t) => t.name))
    for (const n of BROWSER_READ_TOOL_NAMES) expect(names.has(n)).toBe(true)
    for (const n of BROWSER_ACTION_TOOL_NAMES) expect(names.has(n)).toBe(true)

    const nav = tools.find((t) => t.name === 'BrowserNavigate')!
    await expect(nav.execute({ url: 'javascript:alert(1)' }, dummyCtx())).rejects.toThrow(/http:\/\/ and https:\/\//i)
    await expect(nav.execute({ url: 'file:///etc/passwd' }, dummyCtx())).rejects.toThrow(/http:\/\/ and https:\/\//i)

    await nav.execute({ url: 'https://example.com' }, dummyCtx())
    expect(call).toHaveBeenCalledWith('navigate', { url: 'https://example.com/' }, expect.any(Object))
  })
})

describe('PermissionRuleEngine browser rules', () => {
  const createEngine = (initial: PermissionRule[] = []) => {
    let saved = [...initial]
    return new PermissionRuleEngine(
      () => saved,
      async (next) => {
        saved = next
      }
    )
  }

  it('allows read-only browser tools in default and plan modes, but blocks mutating actions in plan mode', () => {
    const engine = createEngine()

    for (const toolName of BROWSER_READ_TOOL_NAMES) {
      expect(
        engine.evaluate({
          sessionId: 's1',
          cwd: '/proj',
          projectRoot: '/proj',
          permissionMode: 'plan',
          allowBypassMode: false,
          toolName,
          input: {}
        }).action
      ).toBe('allow')
    }

    expect(
      engine.evaluate({
        sessionId: 's1',
        cwd: '/proj',
        projectRoot: '/proj',
        permissionMode: 'plan',
        allowBypassMode: false,
        toolName: 'BrowserClick',
        input: { ref: 'e1' }
      }).action
    ).toBe('deny')
  })

  it('auto-allows safe browser actions in auto mode while still gating BrowserEvaluate', () => {
    const engine = createEngine()

    expect(
      engine.evaluate({
        sessionId: 's1',
        cwd: '/proj',
        projectRoot: '/proj',
        permissionMode: 'auto',
        allowBypassMode: false,
        toolName: 'BrowserClick',
        input: { ref: 'e1' }
      }).action
    ).toBe('allow')

    const evalRes = engine.evaluate({
      sessionId: 's1',
      cwd: '/proj',
      projectRoot: '/proj',
      permissionMode: 'auto',
      allowBypassMode: false,
      toolName: 'BrowserEvaluate',
      input: { expression: 'document.title' }
    })
    expect(evalRes.action).toBe('ask')
    if (evalRes.action === 'ask') {
      expect(evalRes.defaultToNo).toBe(true)
    }
  })

  it('supports domain-scoped BrowserNavigate suggestions and standing rules', async () => {
    const engine = createEngine()
    const ask = engine.evaluate({
      sessionId: 's1',
      cwd: '/proj',
      projectRoot: '/proj',
      permissionMode: 'default',
      allowBypassMode: false,
      toolName: 'BrowserNavigate',
      input: { url: 'https://localhost:3000/dashboard' }
    })
    expect(ask.action).toBe('ask')
    if (ask.action === 'ask') {
      expect(ask.suggestions.some((s) => s.pattern === 'localhost')).toBe(true)
      await engine.addFromSuggestions('session', 's1', '/proj', ask.suggestions)
    }

    expect(
      engine.evaluate({
        sessionId: 's1',
        cwd: '/proj',
        projectRoot: '/proj',
        permissionMode: 'default',
        allowBypassMode: false,
        toolName: 'BrowserNavigate',
        input: { url: 'https://localhost:3000/settings' }
      }).action
    ).toBe('allow')

    expect(
      engine.evaluate({
        sessionId: 's1',
        cwd: '/proj',
        projectRoot: '/proj',
        permissionMode: 'default',
        allowBypassMode: false,
        toolName: 'BrowserNavigate',
        input: { url: 'https://other.example/' }
      }).action
    ).toBe('ask')
  })
})
