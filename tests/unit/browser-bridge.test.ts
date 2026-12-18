import { randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserBridgeService, checkUrlAgainstBrowserPolicy, type BrowserContextPush } from '../../src/main/services/browser-bridge'
import type { SettingsStore } from '../../src/main/settings'
import { DEFAULT_BROWSER_POLICY, DEFAULT_SETTINGS, type BrowserControlPolicy } from '../../src/shared/types'

function createMockSettings(token: string, port = 0, enabled = true, policy: BrowserControlPolicy = DEFAULT_BROWSER_POLICY): SettingsStore {
  let currentPolicy = { ...policy }
  return {
    get: () => ({
      ...DEFAULT_SETTINGS,
      browserBridgeEnabled: enabled,
      browserBridgePort: port,
      browserPolicy: currentPolicy
    }),
    browserBridgeToken: () => token,
    __setPolicy: (next: BrowserControlPolicy) => {
      currentPolicy = { ...next }
    }
  } as unknown as SettingsStore & { __setPolicy: (next: BrowserControlPolicy) => void }
}

describe('BrowserBridgeService', () => {
  const bridges: BrowserBridgeService[] = []

  afterEach(async () => {
    while (bridges.length > 0) {
      const b = bridges.pop()!
      await b.stop()
    }
  })

  it('rejects cross-site WebSocket handshakes from web origins (CSWSH protection)', async () => {
    const token = randomBytes(24).toString('hex')
    const bridge = new BrowserBridgeService(createMockSettings(token, 0), '0.2.0')
    bridges.push(bridge)
    await bridge.sync()
    const port = bridge.status().port!
    expect(port).toBeGreaterThan(0)

    const statusCode = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/ws',
        headers: {
          Upgrade: 'websocket',
          Connection: 'Upgrade',
          'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
          Origin: 'https://evil.example'
        }
      })
      req.on('response', (res) => resolve(res.statusCode ?? 0))
      req.on('upgrade', () => reject(new Error('Should not upgrade disallowed Origin')))
      req.on('error', reject)
      req.end()
    })

    expect(statusCode).toBe(403)
  })

  it('rejects invalid pairing tokens with 4401', async () => {
    const token = randomBytes(24).toString('hex')
    const bridge = new BrowserBridgeService(createMockSettings(token, 0), '0.2.0')
    bridges.push(bridge)
    await bridge.sync()
    const port = bridge.status().port!

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    const closeCode = await new Promise<number>((resolve, reject) => {
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'hello', token: 'wrong-token' }))
      })
      ws.addEventListener('close', (ev) => resolve(ev.code))
      ws.addEventListener('error', () => reject(new Error('Unexpected socket error')))
    })

    expect(closeCode).toBe(4401)
    expect(bridge.isConnected()).toBe(false)
  })

  it('authenticates, handles RPC round-trips including >100KB payloads, and receives context pushes', async () => {
    const token = randomBytes(24).toString('hex')
    const bridge = new BrowserBridgeService(createMockSettings(token, 0), '0.2.0')
    bridges.push(bridge)
    await bridge.sync()
    const port = bridge.status().port!

    const pushes: BrowserContextPush[] = []
    bridge.on('context', (p) => pushes.push(p))

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    const largePayload = 'A'.repeat(110_000)

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => {
        ws.send(
          JSON.stringify({
            type: 'hello',
            token,
            browserName: 'Chrome',
            extensionVersion: '0.2.0',
            paused: false,
            tabs: [{ id: 1, windowId: 1, active: true, title: 'App', url: 'http://localhost:3000' }]
          })
        )
      })
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>
        if (msg.type === 'hello_ack') {
          resolve()
          return
        }
        if (msg.type === 'request') {
          if (msg.method === 'screenshot') {
            ws.send(
              JSON.stringify({
                type: 'response',
                id: msg.id,
                ok: true,
                result: { dataBase64: largePayload, mediaType: 'image/jpeg', width: 1280, height: 720, title: 'App', url: 'http://localhost:3000' }
              })
            )
          } else {
            ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { echo: msg.method } }))
          }
        }
      })
      ws.addEventListener('error', reject)
    })

    expect(bridge.isConnected()).toBe(true)
    expect(bridge.status().tabCount).toBe(1)

    const shot = await bridge.call<{ dataBase64: string }>('screenshot', {})
    expect(shot.dataBase64.length).toBe(110_000)

    // Pause blocks mutating actions AND reads by default (pauseBlocksReads: true)
    ws.send(JSON.stringify({ type: 'state', paused: true }))
    await new Promise((r) => setTimeout(r, 30))
    expect(bridge.isPaused()).toBe(true)
    await expect(bridge.call('click', { ref: 'e1' })).rejects.toThrow(/paused/i)
    await expect(bridge.call('list_tabs', {})).rejects.toThrow(/paused/i)

    ws.send(JSON.stringify({ type: 'state', paused: false }))
    await new Promise((r) => setTimeout(r, 30))
    await expect(bridge.call('list_tabs', {})).resolves.toEqual({ echo: 'list_tabs' })

    // Context push
    ws.send(
      JSON.stringify({
        type: 'context_push',
        kind: 'page',
        payload: { url: 'https://example.com', title: 'Example', text: 'Hello world' }
      })
    )
    await new Promise((r) => setTimeout(r, 30))
    expect(pushes).toHaveLength(1)
    expect(pushes[0].kind).toBe('page')

    // Abort handling
    const ac = new AbortController()
    ac.abort()
    await expect(bridge.call('list_tabs', {}, { signal: ac.signal })).rejects.toThrow(/aborted/i)

    ws.close()
    await new Promise((r) => setTimeout(r, 30))
    expect(bridge.isConnected()).toBe(false)
  })

  it('enforces capability toggles, domain rules, and two-way policy sync', async () => {
    const token = randomBytes(24).toString('hex')
    const settings = createMockSettings(token, 0, true, {
      ...DEFAULT_BROWSER_POLICY,
      pauseBlocksReads: false,
      allowEvaluate: false,
      allowScreenshots: false,
      localhostOnly: true,
      blockedDomains: ['evil.localhost']
    }) as SettingsStore & { __setPolicy: (next: BrowserControlPolicy) => void }
    const bridge = new BrowserBridgeService(settings, '0.2.0')
    bridges.push(bridge)
    await bridge.sync()
    const port = bridge.status().port!

    const policyEvents: BrowserControlPolicy[] = []
    bridge.on('policy', (p) => policyEvents.push(p))

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`)
    const receivedUpdates: unknown[] = []
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'hello', token }))
      })
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>
        if (msg.type === 'hello_ack') {
          resolve()
          return
        }
        if (msg.type === 'policy_update') {
          receivedUpdates.push(msg.policy)
        }
        if (msg.type === 'request') {
          ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { ok: true } }))
        }
      })
      ws.addEventListener('error', reject)
    })

    await expect(bridge.call('evaluate', { expression: '1+1' })).rejects.toThrow(/JavaScript evaluation.*disabled/i)
    await expect(bridge.call('screenshot', {})).rejects.toThrow(/screenshots is disabled/i)
    await expect(bridge.call('navigate', { url: 'https://example.com' })).rejects.toThrow(/Localhost-only/i)
    await expect(bridge.call('navigate', { url: 'http://evil.localhost:3000' })).rejects.toThrow(/blocked/i)
    await expect(bridge.call('navigate', { url: 'http://localhost:3000' })).resolves.toEqual({ ok: true })

    // Extension -> host policy sync
    ws.send(
      JSON.stringify({
        type: 'policy_from_extension',
        policy: { ...DEFAULT_BROWSER_POLICY, allowEvaluate: true, blockedDomains: ['mail.google.com'] }
      })
    )
    await new Promise((r) => setTimeout(r, 30))
    expect(policyEvents).toHaveLength(1)
    expect(policyEvents[0].allowEvaluate).toBe(true)
    expect(policyEvents[0].blockedDomains).toEqual(['mail.google.com'])

    // Host -> extension policy sync
    settings.__setPolicy({ ...DEFAULT_BROWSER_POLICY, allowInteract: false })
    await bridge.sync()
    await new Promise((r) => setTimeout(r, 30))
    expect(receivedUpdates.length).toBeGreaterThanOrEqual(1)

    ws.close()
  })

  it('evaluates domain allow/block/localhost rules accurately', () => {
    expect(
      checkUrlAgainstBrowserPolicy('https://sub.example.com/path', {
        ...DEFAULT_BROWSER_POLICY,
        allowedDomains: ['*.example.com']
      }).allowed
    ).toBe(true)

    expect(
      checkUrlAgainstBrowserPolicy('https://other.com/', {
        ...DEFAULT_BROWSER_POLICY,
        allowedDomains: ['*.example.com']
      }).allowed
    ).toBe(false)

    expect(
      checkUrlAgainstBrowserPolicy('https://mail.google.com/', {
        ...DEFAULT_BROWSER_POLICY,
        blockedDomains: ['mail.google.com']
      }).allowed
    ).toBe(false)

    expect(
      checkUrlAgainstBrowserPolicy('http://127.0.0.1:5173/', {
        ...DEFAULT_BROWSER_POLICY,
        localhostOnly: true
      }).allowed
    ).toBe(true)
  })
})
