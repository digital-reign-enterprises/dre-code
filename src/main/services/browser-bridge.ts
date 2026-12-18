// Zero-dependency RFC 6455 localhost (127.0.0.1) WebSocket bridge for the
// DRE Code Chrome Extension. Handles token-authenticated pairing, CSWSH origin
// checks, multiplexed RPC calls, live tab/pause state, and context pushes.

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BrowserBridgeStatus, BrowserControlPolicy, BrowserPairingInfo, BrowserTabInfo } from '@shared/types'
import { sanitizeBrowserPolicy, type SettingsStore } from '../settings'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 16 * 1024 * 1024
const AUTH_TIMEOUT_MS = 5_000
const DEFAULT_CALL_TIMEOUT_MS = 30_000
const ALLOWED_EXTENSION_ORIGINS = ['chrome-extension://', 'edge-extension://', 'moz-extension://']

const READ_METHODS = new Set(['list_tabs', 'read_page', 'console_logs', 'wait'])
const INTERACT_METHODS = new Set([
  'navigate',
  'new_tab',
  'close_tab',
  'click',
  'type',
  'press_key',
  'scroll'
])

const MUTATING_METHODS = new Set([...INTERACT_METHODS, 'evaluate'])

function isLocalhostHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.localhost')
  )
}

function hostMatchesPattern(host: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase()
  if (!p) return false
  if (p.startsWith('*.')) {
    const base = p.slice(2)
    return host === base || host.endsWith(`.${base}`)
  }
  return host === p || host.endsWith(`.${p}`)
}

export function checkUrlAgainstBrowserPolicy(
  rawUrl: string,
  policy: BrowserControlPolicy
): { allowed: boolean; reason?: string } {
  let host = ''
  try {
    const parsed = new URL(rawUrl)
    host = parsed.hostname.toLowerCase()
  } catch {
    return { allowed: false, reason: `Invalid URL: ${rawUrl}` }
  }
  if (!host) {
    return { allowed: false, reason: 'URL has no hostname.' }
  }
  if (policy.blockedDomains.some((pat) => hostMatchesPattern(host, pat))) {
    return { allowed: false, reason: `Domain "${host}" is blocked by browser privacy rules.` }
  }
  if (policy.localhostOnly) {
    const explicitlyAllowed = policy.allowedDomains.some((pat) => hostMatchesPattern(host, pat))
    if (!isLocalhostHost(host) && !explicitlyAllowed) {
      return {
        allowed: false,
        reason: `Localhost-only mode is enabled; "${host}" is outside allowed domains.`
      }
    }
    return { allowed: true }
  }
  if (policy.allowedDomains.length > 0) {
    if (!policy.allowedDomains.some((pat) => hostMatchesPattern(host, pat))) {
      return {
        allowed: false,
        reason: `Domain "${host}" is not in the allowed domains list.`
      }
    }
  }
  return { allowed: true }
}

export type BrowserContextPush =
  | {
      kind: 'page'
      url: string
      title: string
      text: string
      selection?: string
    }
  | {
      kind: 'element'
      url: string
      title: string
      selector: string
      tag: string
      text: string
      html: string
      rect?: { x: number; y: number; width: number; height: number }
      styles?: Record<string, string>
    }
  | {
      kind: 'screenshot'
      url: string
      title: string
      dataBase64: string
      mediaType: 'image/png' | 'image/jpeg'
      width: number
      height: number
    }
  | {
      kind: 'console_errors'
      url: string
      title: string
      entries: { level: string; message: string; source?: string; ts?: number }[]
    }

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: NodeJS.Timeout
  abortCleanup?: () => void
}

function safeTokenEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function resolveExtensionDir(): string {
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (resPath) {
    const packaged = join(resPath, 'chrome-extension')
    if (existsSync(packaged)) return packaged
  }
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    resolve(here, '..', '..', 'chrome-extension'),
    resolve(here, '..', '..', '..', 'chrome-extension'),
    resolve(process.cwd(), 'chrome-extension')
  ]
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  return candidates[candidates.length - 1]
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function encodeCloseFrame(code: number, reason = ''): Buffer {
  const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123)
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length)
  payload.writeUInt16BE(code, 0)
  reasonBuf.copy(payload, 2)
  return encodeWsFrame(0x8, payload)
}

function sanitizeTab(raw: unknown): BrowserTabInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'number' || !Number.isFinite(obj.id)) return null
  return {
    id: obj.id,
    windowId: typeof obj.windowId === 'number' && Number.isFinite(obj.windowId) ? obj.windowId : 0,
    active: Boolean(obj.active),
    title: typeof obj.title === 'string' ? obj.title.slice(0, 300) : '',
    url: typeof obj.url === 'string' ? obj.url.slice(0, 2048) : '',
    ...(typeof obj.status === 'string' ? { status: obj.status.slice(0, 32) } : {})
  }
}

export class BrowserBridgeService extends EventEmitter<{
  change: [BrowserBridgeStatus]
  context: [BrowserContextPush]
  policy: [BrowserControlPolicy]
}> {
  private httpServer: Server | null = null
  private port: number | null = null
  private lastError: string | null = null

  private clientSocket: Duplex | null = null
  private authenticated = false
  private paused = false
  private browserName: string | null = null
  private extensionVersion: string | null = null
  private activeTab: BrowserTabInfo | null = null
  private tabCount = 0

  private readonly pending = new Map<string, PendingRpc>()
  private readonly extensionDir = resolveExtensionDir()

  constructor(
    private readonly settings: SettingsStore,
    private readonly appVersion: string
  ) {
    super()
  }

  isConnected(): boolean {
    return this.clientSocket !== null && this.authenticated && !this.clientSocket.destroyed
  }

  isPaused(): boolean {
    return this.paused
  }

  status(): BrowserBridgeStatus {
    const enabled = this.settings.get().browserBridgeEnabled
    const running = this.httpServer !== null && this.port !== null
    return {
      enabled,
      running,
      port: this.port,
      connected: this.isConnected(),
      paused: this.paused,
      browserName: this.isConnected() ? this.browserName : null,
      extensionVersion: this.isConnected() ? this.extensionVersion : null,
      activeTab: this.isConnected() ? this.activeTab : null,
      tabCount: this.isConnected() ? this.tabCount : 0,
      policy: this.settings.get().browserPolicy,
      error: this.lastError
    }
  }

  pairingInfo(): BrowserPairingInfo {
    const token = this.settings.browserBridgeToken()
    const port = this.port ?? this.settings.get().browserBridgePort
    return {
      port: this.port,
      token,
      pairingCode: `dre-browser://${port}/${token}`,
      extensionDir: this.extensionDir
    }
  }

  async sync(): Promise<void> {
    const cfg = this.settings.get()
    if (!cfg.browserBridgeEnabled) {
      await this.stop()
      return
    }
    const wantedPort = cfg.browserBridgePort
    if (this.httpServer && (wantedPort === 0 || wantedPort === this.port)) {
      this.pushPolicy()
      this.emit('change', this.status())
      return
    }
    await this.stop()
    await this.start(wantedPort)
  }

  pushPolicy(): void {
    if (!this.isConnected() || !this.clientSocket) return
    this.sendJson(this.clientSocket, {
      type: 'policy_update',
      policy: this.settings.get().browserPolicy
    })
  }

  private async start(requestedPort: number): Promise<void> {
    this.lastError = null
    const server = createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Upgrade to WebSocket at /ws required.' }))
    })

    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head)
    })

    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(requestedPort, '127.0.0.1', () => {
          server.removeListener('error', rejectListen)
          resolveListen()
        })
      })
      const addr = server.address()
      this.port = typeof addr === 'object' && addr ? addr.port : requestedPort
      this.httpServer = server
      this.emit('change', this.status())
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.httpServer = null
      this.port = null
      try {
        server.close()
      } catch {
        // ignore
      }
      this.emit('change', this.status())
    }
  }

  async stop(): Promise<void> {
    this.disconnectClient('Server shutting down')
    const srv = this.httpServer
    this.httpServer = null
    this.port = null
    if (srv) {
      await new Promise<void>((done) => srv.close(() => done()))
    }
    this.emit('change', this.status())
  }

  disconnectClient(reason = 'Disconnected'): void {
    const sock = this.clientSocket
    this.clientSocket = null
    this.authenticated = false
    this.paused = false
    this.browserName = null
    this.extensionVersion = null
    this.activeTab = null
    this.tabCount = 0
    this.rejectAllPending(reason)
    if (sock && !sock.destroyed) {
      try {
        sock.write(encodeCloseFrame(1000, reason))
      } catch {
        // ignore
      }
      sock.destroy()
    }
    this.emit('change', this.status())
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    opts?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T> {
    if (!this.isConnected() || !this.clientSocket) {
      throw new Error(
        'Chrome extension is not connected. Open Settings → Browser in DRE Code to pair and connect Chrome.'
      )
    }
    const policy = this.settings.get().browserPolicy
    if (this.paused && (policy.pauseBlocksReads || MUTATING_METHODS.has(method))) {
      throw new Error('Browser control is currently paused in the DRE Code Chrome extension.')
    }
    if (READ_METHODS.has(method) && !policy.allowRead) {
      throw new Error('Reading Chrome pages and tabs is disabled in browser settings.')
    }
    if (method === 'screenshot' && !policy.allowScreenshots) {
      throw new Error('Capturing Chrome screenshots is disabled in browser settings.')
    }
    if (INTERACT_METHODS.has(method) && !policy.allowInteract) {
      throw new Error('Interactive Chrome control (click/type/navigate) is disabled in browser settings.')
    }
    if (method === 'evaluate' && !policy.allowEvaluate) {
      throw new Error(
        'JavaScript evaluation (BrowserEvaluate) is disabled. Enable "Allow JavaScript evaluation" in Settings → Browser or the Chrome side panel.'
      )
    }
    if ((method === 'navigate' || method === 'new_tab') && typeof params.url === 'string' && params.url.trim()) {
      const check = checkUrlAgainstBrowserPolicy(params.url, policy)
      if (!check.allowed) {
        throw new Error(check.reason || 'Navigation blocked by browser domain policy.')
      }
    }
    if (opts?.signal?.aborted) {
      throw new Error('Browser operation aborted.')
    }

    const id = randomUUID()
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    const payload = JSON.stringify({ type: 'request', id, method, params })

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id)
        if (!entry) return
        this.pending.delete(id)
        entry.abortCleanup?.()
        reject(new Error(`Browser operation "${method}" timed out after ${Math.round(timeoutMs / 1000)}s.`))
      }, timeoutMs)

      let abortCleanup: (() => void) | undefined
      if (opts?.signal) {
        const onAbort = () => {
          const entry = this.pending.get(id)
          if (!entry) return
          this.pending.delete(id)
          clearTimeout(entry.timer)
          reject(new Error(`Browser operation "${method}" aborted.`))
        }
        opts.signal.addEventListener('abort', onAbort, { once: true })
        abortCleanup = () => opts.signal?.removeEventListener('abort', onAbort)
      }

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        abortCleanup
      })

      try {
        this.clientSocket!.write(encodeWsFrame(0x1, Buffer.from(payload, 'utf8')))
      } catch (err) {
        const entry = this.pending.get(id)
        if (entry) {
          this.pending.delete(id)
          clearTimeout(entry.timer)
          entry.abortCleanup?.()
        }
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private rejectAllPending(reason: string): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      entry.abortCleanup?.()
      entry.reject(new Error(reason))
      this.pending.delete(id)
    }
  }

  private sendJson(socket: Duplex, msg: Record<string, unknown>): void {
    if (socket.destroyed) return
    try {
      socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(msg), 'utf8')))
    } catch {
      // ignore
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const rawUrl = req.url ?? '/'
    const url = new URL(rawUrl, `http://127.0.0.1:${this.port ?? 0}`)
    const upgrade = String(req.headers.upgrade ?? '').toLowerCase()
    const key = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : ''

    if (url.pathname !== '/ws' || upgrade !== 'websocket' || !key) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
      return
    }

    // CSWSH protection: reject web page origins; allow browser extension origins or non-browser local clients.
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''
    if (origin && !ALLOWED_EXTENSION_ORIGINS.some((prefix) => origin.toLowerCase().startsWith(prefix))) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      return
    }

    const accept = createHash('sha1')
      .update(key + WS_GUID)
      .digest('base64')

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n'
      ].join('\r\n')
    )

    this.attachSocket(socket, head)
  }

  private attachSocket(socket: Duplex, initialHead: Buffer): void {
    let buffer: Buffer = initialHead.length > 0 ? Buffer.from(initialHead) : Buffer.alloc(0)
    let isAuthed = false
    let fragOpcode: number | null = null
    let fragChunks: Buffer[] = []
    let fragBytes = 0

    const authTimer = setTimeout(() => {
      if (!isAuthed && !socket.destroyed) {
        this.sendJson(socket, { type: 'hello_error', error: 'Authentication timeout.' })
        try {
          socket.write(encodeCloseFrame(4401, 'Auth timeout'))
        } catch {
          // ignore
        }
        socket.destroy()
      }
    }, AUTH_TIMEOUT_MS)

    const cleanup = () => {
      clearTimeout(authTimer)
      if (this.clientSocket === socket) {
        this.clientSocket = null
        this.authenticated = false
        this.paused = false
        this.browserName = null
        this.extensionVersion = null
        this.activeTab = null
        this.tabCount = 0
        this.rejectAllPending('Chrome extension disconnected.')
        this.emit('change', this.status())
      }
    }

    socket.on('close', cleanup)
    socket.on('error', () => {
      if (!socket.destroyed) socket.destroy()
    })

    const handleTextMessage = (text: string) => {
      let msg: Record<string, unknown>
      try {
        const parsed = JSON.parse(text)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
        msg = parsed as Record<string, unknown>
      } catch {
        return
      }

      if (!isAuthed) {
        clearTimeout(authTimer)
        if (msg.type !== 'hello' || typeof msg.token !== 'string') {
          this.sendJson(socket, { type: 'hello_error', error: 'Expected hello handshake with pairing token.' })
          try {
            socket.write(encodeCloseFrame(4401, 'Invalid handshake'))
          } catch {
            // ignore
          }
          socket.destroy()
          return
        }

        const expected = this.settings.browserBridgeToken()
        if (!safeTokenEquals(expected, msg.token.trim())) {
          this.sendJson(socket, { type: 'hello_error', error: 'Invalid pairing token.' })
          try {
            socket.write(encodeCloseFrame(4401, 'Invalid token'))
          } catch {
            // ignore
          }
          socket.destroy()
          return
        }

        // Replace any previous active client cleanly
        if (this.clientSocket && this.clientSocket !== socket && !this.clientSocket.destroyed) {
          const prev = this.clientSocket
          this.clientSocket = null
          this.rejectAllPending('Replaced by newer extension connection.')
          try {
            prev.write(encodeCloseFrame(4000, 'Replaced'))
          } catch {
            // ignore
          }
          prev.destroy()
        }

        isAuthed = true
        this.clientSocket = socket
        this.authenticated = true
        this.paused = Boolean(msg.paused)
        this.browserName = typeof msg.browserName === 'string' ? msg.browserName.slice(0, 64) : 'Chrome'
        this.extensionVersion = typeof msg.extensionVersion === 'string' ? msg.extensionVersion.slice(0, 32) : null
        this.applyTabState(msg)

        this.sendJson(socket, {
          type: 'hello_ack',
          appVersion: this.appVersion,
          port: this.port,
          policy: this.settings.get().browserPolicy
        })
        this.emit('change', this.status())
        return
      }

      // Authenticated messages
      if (msg.type === 'ping') {
        this.sendJson(socket, { type: 'pong', ts: Date.now() })
        return
      }

      if (msg.type === 'policy_from_extension' && msg.policy) {
        const nextPolicy = sanitizeBrowserPolicy(msg.policy, this.settings.get().browserPolicy)
        this.emit('policy', nextPolicy)
        return
      }

      if (msg.type === 'state') {
        if (typeof msg.paused === 'boolean') this.paused = msg.paused
        if (msg.policy) {
          const nextPolicy = sanitizeBrowserPolicy(msg.policy, this.settings.get().browserPolicy)
          this.emit('policy', nextPolicy)
        }
        this.applyTabState(msg)
        this.emit('change', this.status())
        return
      }

      if (msg.type === 'response' && typeof msg.id === 'string') {
        const entry = this.pending.get(msg.id)
        if (!entry) return
        this.pending.delete(msg.id)
        clearTimeout(entry.timer)
        entry.abortCleanup?.()
        if (msg.ok) {
          entry.resolve(msg.result)
        } else {
          const errMsg = typeof msg.error === 'string' && msg.error ? msg.error : 'Browser operation failed.'
          entry.reject(new Error(errMsg))
        }
        return
      }

      if (msg.type === 'context_push' && typeof msg.kind === 'string' && msg.payload && typeof msg.payload === 'object') {
        const push = this.parseContextPush(msg.kind, msg.payload as Record<string, unknown>)
        if (push) this.emit('context', push)
      }
    }

    const drainFrames = () => {
      while (buffer.length >= 2) {
        const b0 = buffer[0]
        const b1 = buffer[1]
        const fin = (b0 & 0x80) !== 0
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        let payloadLen = b1 & 0x7f
        let offset = 2

        if (payloadLen === 126) {
          if (buffer.length < 4) return
          payloadLen = buffer.readUInt16BE(2)
          offset = 4
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return
          const bigLen = buffer.readBigUInt64BE(2)
          if (bigLen > BigInt(MAX_FRAME_BYTES)) {
            socket.destroy()
            return
          }
          payloadLen = Number(bigLen)
          offset = 10
        }

        if (payloadLen > MAX_FRAME_BYTES) {
          socket.destroy()
          return
        }

        const maskBytes = masked ? 4 : 0
        if (buffer.length < offset + maskBytes + payloadLen) return

        let payload = buffer.subarray(offset + maskBytes, offset + maskBytes + payloadLen)
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4)
          const unmasked = Buffer.allocUnsafe(payloadLen)
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ mask[i & 3]
          }
          payload = unmasked
        }

        buffer = buffer.subarray(offset + maskBytes + payloadLen)

        if (opcode === 0x8) {
          // Close frame
          try {
            socket.write(encodeCloseFrame(1000))
          } catch {
            // ignore
          }
          socket.destroy()
          return
        }
        if (opcode === 0x9) {
          // Ping -> Pong
          try {
            socket.write(encodeWsFrame(0xa, payload))
          } catch {
            // ignore
          }
          continue
        }
        if (opcode === 0xa) {
          // Pong
          continue
        }

        if (opcode === 0x0) {
          // Continuation frame
          if (fragOpcode === null) {
            socket.destroy()
            return
          }
          fragBytes += payload.length
          if (fragBytes > MAX_FRAME_BYTES) {
            socket.destroy()
            return
          }
          fragChunks.push(payload)
          if (fin) {
            const full = Buffer.concat(fragChunks)
            const completedOpcode = fragOpcode
            fragOpcode = null
            fragChunks = []
            fragBytes = 0
            if (completedOpcode === 0x1) handleTextMessage(full.toString('utf8'))
          }
          continue
        }

        if (opcode === 0x1 || opcode === 0x2) {
          if (!fin) {
            fragOpcode = opcode
            fragChunks = [payload]
            fragBytes = payload.length
          } else if (opcode === 0x1) {
            handleTextMessage(payload.toString('utf8'))
          }
        }
      }
    }

    socket.on('data', (chunk: Buffer) => {
      if (buffer.length + chunk.length > MAX_FRAME_BYTES * 2) {
        socket.destroy()
        return
      }
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      drainFrames()
    })

    if (buffer.length > 0) drainFrames()
  }

  private applyTabState(msg: Record<string, unknown>): void {
    if (Array.isArray(msg.tabs)) {
      const tabs = msg.tabs.map(sanitizeTab).filter((t): t is BrowserTabInfo => t !== null)
      this.tabCount = tabs.length
      this.activeTab = tabs.find((t) => t.active) ?? tabs[0] ?? null
    } else {
      if (typeof msg.tabCount === 'number' && Number.isFinite(msg.tabCount)) {
        this.tabCount = Math.max(0, Math.floor(msg.tabCount))
      }
      if ('activeTab' in msg) {
        this.activeTab = sanitizeTab(msg.activeTab)
      }
    }
  }

  private parseContextPush(kind: string, payload: Record<string, unknown>): BrowserContextPush | null {
    const url = typeof payload.url === 'string' ? payload.url.slice(0, 2048) : ''
    const title = typeof payload.title === 'string' ? payload.title.slice(0, 300) : ''

    if (kind === 'page') {
      const text = typeof payload.text === 'string' ? payload.text.slice(0, 120_000) : ''
      const selection = typeof payload.selection === 'string' ? payload.selection.slice(0, 24_000) : undefined
      return { kind: 'page', url, title, text, ...(selection ? { selection } : {}) }
    }

    if (kind === 'element') {
      const selector = typeof payload.selector === 'string' ? payload.selector.slice(0, 512) : ''
      const tag = typeof payload.tag === 'string' ? payload.tag.slice(0, 64) : 'element'
      const text = typeof payload.text === 'string' ? payload.text.slice(0, 4_000) : ''
      const html = typeof payload.html === 'string' ? payload.html.slice(0, 16_000) : ''
      const rectRaw = payload.rect as Record<string, unknown> | undefined
      const rect =
        rectRaw && typeof rectRaw === 'object'
          ? {
              x: Number(rectRaw.x) || 0,
              y: Number(rectRaw.y) || 0,
              width: Number(rectRaw.width) || 0,
              height: Number(rectRaw.height) || 0
            }
          : undefined
      const styles =
        payload.styles && typeof payload.styles === 'object' && !Array.isArray(payload.styles)
          ? (payload.styles as Record<string, string>)
          : undefined
      return { kind: 'element', url, title, selector, tag, text, html, rect, styles }
    }

    if (kind === 'screenshot') {
      const dataBase64 = typeof payload.dataBase64 === 'string' ? payload.dataBase64 : ''
      if (!dataBase64 || dataBase64.length > 10 * 1024 * 1024) return null
      const mediaType = payload.mediaType === 'image/jpeg' ? 'image/jpeg' : 'image/png'
      return {
        kind: 'screenshot',
        url,
        title,
        dataBase64,
        mediaType,
        width: Number(payload.width) || 0,
        height: Number(payload.height) || 0
      }
    }

    if (kind === 'console_errors') {
      const rawEntries = Array.isArray(payload.entries) ? payload.entries.slice(0, 60) : []
      const entries = rawEntries
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object'))
        .map((e) => ({
          level: typeof e.level === 'string' ? e.level.slice(0, 32) : 'error',
          message: typeof e.message === 'string' ? e.message.slice(0, 2000) : '',
          ...(typeof e.source === 'string' ? { source: e.source.slice(0, 512) } : {}),
          ...(typeof e.ts === 'number' ? { ts: e.ts } : {})
        }))
      return { kind: 'console_errors', url, title, entries }
    }

    return null
  }
}
