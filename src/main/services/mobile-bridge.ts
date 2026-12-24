// Opt-in ECDSA P-256 TLS + RFC 6455 WebSocket Mobile Companion Bridge.
// Enables paired Android & iOS DRE Mobile apps to control sessions, approve
// tool permissions, inspect files/diffs, and use voice over LAN or Tailscale
// with zero cloud relay and SHA-256 leaf-certificate pinning.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server as HttpsServer } from 'node:https'
import { hostname } from 'node:os'
import { dirname, resolve, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import type {
  BackgroundProcessInfo,
  EffortLevel,
  MobileBridgeStatus,
  MobilePairedDevice,
  MobilePairingInfo,
  MobilePairingPayload,
  PermissionDecision,
  PermissionMode,
  RewindMode,
  SessionEvent,
  UserInput
} from '@shared/types'
import { buildMobileEndpoints, generatePairingQrSvg, loadOrCreateMobileTls, type MobileTlsMaterial } from './mobile-tls'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 16 * 1024 * 1024
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024
const AUTH_TIMEOUT_MS = 5_000
const MAX_DEVICES = 32
const PAIR_RATE_WINDOW_MS = 60_000
const PAIR_RATE_LIMIT = 15

const ALLOWED_WS_ORIGINS = new Set([
  'capacitor://localhost',
  'https://localhost',
  'http://localhost',
  'ionic://localhost'
])

interface StoredMobileDevice {
  id: string
  name: string
  platform: 'android' | 'ios' | 'web'
  tokenHash: string
  pairedAt: string
  lastSeenAt: string
}

interface ActiveMobileClient {
  deviceId: string
  socket: Duplex
  alive: boolean
}

export interface MobileBridgeHandlers {
  listSessions: () => unknown
  openSession: (sessionId: string) => Promise<unknown> | unknown
  createSession: (input: Record<string, unknown>) => Promise<unknown> | unknown
  sendToSession: (sessionId: string, input: UserInput) => Promise<unknown> | unknown
  interruptSession: (sessionId: string) => Promise<unknown> | unknown
  setPermissionMode: (sessionId: string, mode: PermissionMode) => Promise<unknown> | unknown
  setModel: (sessionId: string, model: string | null) => Promise<unknown> | unknown
  setEffort: (sessionId: string, effort: EffortLevel | null) => Promise<unknown> | unknown
  respondPermission: (sessionId: string, requestId: string, decision: PermissionDecision) => Promise<unknown> | unknown
  listCheckpoints: (sessionId: string) => Promise<unknown> | unknown
  rewindSession: (sessionId: string, checkpointId: string, mode: RewindMode) => Promise<unknown> | unknown
  listModels: () => Promise<unknown> | unknown
  listDir: (sessionId: string, relPath: string) => Promise<unknown> | unknown
  readFile: (sessionId: string, relPath: string) => Promise<unknown> | unknown
  searchFiles: (sessionId: string, query: string, limit: number) => Promise<unknown> | unknown
  gitStatus: (sessionId: string) => Promise<unknown> | unknown
  gitFileDiff: (sessionId: string, filePath: string, scope?: 'all' | 'staged' | 'unstaged') => Promise<unknown> | unknown
  gitStage: (sessionId: string, paths?: string[]) => Promise<unknown> | unknown
  gitUnstage: (sessionId: string, paths?: string[]) => Promise<unknown> | unknown
  gitCommit: (sessionId: string, message: string) => Promise<unknown> | unknown
  gitSuggestCommitMessage: (sessionId: string) => Promise<unknown> | unknown
  gitPush: (sessionId: string) => Promise<unknown> | unknown
  gitPull: (sessionId: string) => Promise<unknown> | unknown
  gitBranches: (sessionId: string) => Promise<unknown> | unknown
  gitSwitchBranch: (sessionId: string, branch: string, create?: boolean) => Promise<unknown> | unknown
  listProcesses: (sessionId?: string) => unknown
  stopProcess: (processId: string) => unknown
  transcribeVoice: (pcm16Base64: string) => Promise<unknown> | unknown
  synthesizeVoice: (text: string, voiceId?: string) => Promise<unknown> | unknown
  isWorkspaceAllowed: (cwd: string) => boolean
}

export interface MobileBridgeSettings {
  enabled: () => boolean
  port: () => number
  pairToken: () => string
  rotatePairToken: () => Promise<string>
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function derivePairCode(pairToken: string): string {
  const hash = createHash('sha256').update(pairToken, 'utf8').digest()
  const num = hash.readUInt32BE(0) % 1_000_000
  return String(num).padStart(6, '0')
}

function isOriginAllowed(origin: string | undefined): boolean {
  // Native mobile clients (OkHttp / URLSession) omit Origin.
  if (!origin) return true
  const normalized = origin.trim().toLowerCase()
  if (ALLOWED_WS_ORIGINS.has(normalized)) return true
  if (/^https?:\/\/localhost(:\d+)?$/.test(normalized)) return true
  if (/^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(normalized)) return true
  return false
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

function normalizePlatform(raw: unknown): 'android' | 'ios' | 'web' {
  if (raw === 'android' || raw === 'ios') return raw
  return 'web'
}

function requireString(params: Record<string, unknown>, key: string, max = 4096): string {
  const val = params[key]
  if (typeof val !== 'string' || val.length > max) {
    throw new Error(`Invalid parameter: ${key}`)
  }
  return val
}

function sendJsonResponse(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer'
  })
  res.end(payload)
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let bytes = 0
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_HTTP_BODY_BYTES) {
        rejectBody(new Error('Request body too large.'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim()
        if (!text) return resolveBody({})
        const parsed = JSON.parse(text)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return rejectBody(new Error('JSON object body expected.'))
        }
        resolveBody(parsed as Record<string, unknown>)
      } catch {
        rejectBody(new Error('Invalid JSON body.'))
      }
    })
    req.on('error', rejectBody)
  })
}

export function isPathInsideWorkspace(targetPath: string, allowedRoot: string): boolean {
  const resolvedTarget = resolve(targetPath)
  const resolvedRoot = resolve(allowedRoot)
  if (process.platform === 'win32') {
    const t = resolvedTarget.toLowerCase()
    const r = resolvedRoot.toLowerCase()
    return t === r || t.startsWith(r.endsWith(sep) ? r : r + sep)
  }
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot.endsWith(sep) ? resolvedRoot : resolvedRoot + sep)
}

export class MobileBridgeService extends EventEmitter<{
  change: [MobileBridgeStatus]
}> {
  private server: HttpsServer | null = null
  private port: number | null = null
  private tls: MobileTlsMaterial | null = null
  private tlsPromise: Promise<MobileTlsMaterial> | null = null
  private lifecycleChain: Promise<void> = Promise.resolve()
  private lastError: string | null = null
  private devices: StoredMobileDevice[] = []
  private devicesLoaded = false
  private readonly clients = new Set<ActiveMobileClient>()
  private readonly pairAttempts = new Map<string, number[]>()

  constructor(
    private readonly config: MobileBridgeSettings,
    private readonly dataDir: string,
    private readonly appVersion: string,
    private readonly handlers: MobileBridgeHandlers,
    private readonly hubName = hostname() || 'DRE Code Desktop'
  ) {
    super()
  }

  private devicesFilePath(): string {
    return resolve(this.dataDir, 'mobile-devices.json')
  }

  private tlsDirPath(): string {
    return resolve(this.dataDir, 'mobile-tls')
  }

  private async loadDevices(): Promise<void> {
    if (this.devicesLoaded) return
    this.devicesLoaded = true
    try {
      const raw = await readFile(this.devicesFilePath(), 'utf8')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        this.devices = parsed
          .filter(
            (d): d is StoredMobileDevice =>
              Boolean(d) &&
              typeof d.id === 'string' &&
              typeof d.name === 'string' &&
              typeof d.tokenHash === 'string' &&
              d.tokenHash.length === 64
          )
          .slice(0, MAX_DEVICES)
      }
    } catch {
      this.devices = []
    }
  }

  private async saveDevices(): Promise<void> {
    const file = this.devicesFilePath()
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, JSON.stringify(this.devices, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  }

  status(): MobileBridgeStatus {
    const connectedIds = new Set<string>()
    for (const c of this.clients) {
      connectedIds.add(c.deviceId)
    }
    const devices: MobilePairedDevice[] = this.devices.map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      pairedAt: d.pairedAt,
      lastSeenAt: d.lastSeenAt,
      connected: connectedIds.has(d.id)
    }))
    return {
      enabled: this.config.enabled(),
      running: this.server !== null && this.port !== null,
      port: this.port,
      shortFingerprint: this.tls?.shortFingerprint ?? null,
      connectedCount: connectedIds.size,
      endpoints: this.port ? buildMobileEndpoints(this.port) : [],
      devices,
      error: this.lastError
    }
  }

  private async ensureTls(): Promise<MobileTlsMaterial> {
    if (this.tls) return this.tls
    if (!this.tlsPromise) {
      this.tlsPromise = loadOrCreateMobileTls(this.tlsDirPath(), { commonName: 'DRE Code Mobile Bridge' })
        .then((mat) => {
          this.tls = mat
          return mat
        })
        .finally(() => {
          this.tlsPromise = null
        })
    }
    return this.tlsPromise
  }

  sync(): Promise<void> {
    const next = this.lifecycleChain.then(
      () => this.syncInternal(),
      () => this.syncInternal()
    )
    this.lifecycleChain = next
    return next
  }

  private async syncInternal(): Promise<void> {
    await this.loadDevices()
    if (!this.config.enabled()) {
      await this.stop()
      return
    }
    const wantedPort = this.config.port()
    if (this.server && (wantedPort === 0 || wantedPort === this.port)) {
      return
    }
    await this.stop()
    await this.start(wantedPort)
  }

  private async start(requestedPort: number): Promise<void> {
    this.lastError = null
    try {
      await this.loadDevices()
      const tls = await this.ensureTls()
      const server = createServer(
        {
          key: tls.keyPem,
          cert: tls.certPem,
          minVersion: 'TLSv1.2'
        },
        (req, res) => {
          void this.handleHttpRequest(req, res)
        }
      )
      server.on('upgrade', (req, socket, head) => {
        this.handleUpgrade(req, socket, head)
      })
      server.on('clientError', (_err, socket) => {
        if (!socket.destroyed) socket.destroy()
      })

      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(requestedPort, '0.0.0.0', () => {
          server.removeListener('error', rejectListen)
          resolveListen()
        })
      })
      const addr = server.address()
      this.port = typeof addr === 'object' && addr ? addr.port : requestedPort
      this.server = server
      this.emit('change', this.status())
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.server = null
      this.port = null
      this.emit('change', this.status())
    }
  }

  async stop(): Promise<void> {
    for (const client of this.clients) {
      try {
        client.socket.write(encodeCloseFrame(1001, 'Server stopping'))
      } catch {
        // ignore
      }
      client.socket.destroy()
    }
    this.clients.clear()
    const srv = this.server
    this.server = null
    this.port = null
    if (srv) {
      await new Promise<void>((done) => srv.close(() => done()))
    }
    this.tls = null
    this.emit('change', this.status())
  }

  async pairingInfo(preferredHost?: string): Promise<MobilePairingInfo> {
    await this.loadDevices()
    const port = this.port ?? (this.config.port() || 47822)
    const tls = await this.ensureTls()
    const endpoints = buildMobileEndpoints(port)
    const primary =
      (preferredHost ? endpoints.find((e) => e.host === preferredHost) : undefined) ??
      endpoints[0]
    const alternates = endpoints
      .filter((e) => e.host !== primary.host)
      .map((e) => ({ label: e.label, httpUrl: e.httpUrl, wsUrl: e.wsUrl }))

    const pairToken = this.config.pairToken()
    const pairCode = derivePairCode(pairToken)
    const payload: MobilePairingPayload = {
      v: 1,
      service: 'dre-code',
      appVersion: this.appVersion,
      httpUrl: primary.httpUrl,
      wsUrl: primary.wsUrl,
      alternateUrls: alternates.length > 0 ? alternates : undefined,
      pairToken,
      pairCode,
      certSha256: tls.certSha256,
      shortFingerprint: tls.shortFingerprint,
      hubName: this.hubName,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
    }
    const qrSvg = await generatePairingQrSvg(payload)
    return {
      running: this.server !== null,
      port: this.port,
      shortFingerprint: tls.shortFingerprint,
      pairCode,
      primaryHost: primary.host,
      endpoints,
      payload,
      qrSvg
    }
  }

  async rotateToken(): Promise<MobilePairingInfo> {
    await this.config.rotatePairToken()
    this.emit('change', this.status())
    return this.pairingInfo()
  }

  async revokeDevice(deviceId: string): Promise<MobileBridgeStatus> {
    await this.loadDevices()
    this.devices = this.devices.filter((d) => d.id !== deviceId)
    await this.saveDevices()
    for (const client of [...this.clients]) {
      if (client.deviceId === deviceId) {
        this.clients.delete(client)
        try {
          client.socket.write(encodeCloseFrame(4403, 'Device revoked'))
        } catch {
          // ignore
        }
        client.socket.destroy()
      }
    }
    const st = this.status()
    this.emit('change', st)
    return st
  }

  broadcastSessionEvent(event: SessionEvent): void {
    if (this.clients.size === 0) return
    this.broadcast({ type: 'session.event', event })
  }

  broadcastProcesses(processes: BackgroundProcessInfo[]): void {
    if (this.clients.size === 0) return
    this.broadcast({ type: 'processes.changed', processes })
  }

  private broadcast(payload: unknown): void {
    const frame = encodeWsFrame(0x1, Buffer.from(JSON.stringify(payload), 'utf8'))
    for (const client of [...this.clients]) {
      if (client.socket.destroyed) {
        this.clients.delete(client)
        continue
      }
      try {
        client.socket.write(frame)
      } catch {
        this.clients.delete(client)
      }
    }
  }

  private isPairRateLimited(remoteAddr: string): boolean {
    const now = Date.now()
    const recent = (this.pairAttempts.get(remoteAddr) ?? []).filter((ts) => now - ts < PAIR_RATE_WINDOW_MS)
    if (recent.length >= PAIR_RATE_LIMIT) {
      this.pairAttempts.set(remoteAddr, recent)
      return true
    }
    recent.push(now)
    this.pairAttempts.set(remoteAddr, recent)
    return false
  }

  private async issueDevice(nameRaw: unknown, platformRaw: unknown): Promise<{ device: StoredMobileDevice; sessionToken: string }> {
    const id = `mob_${randomBytes(8).toString('hex')}`
    const sessionToken = randomBytes(32).toString('hex')
    const now = new Date().toISOString()
    const name = typeof nameRaw === 'string' && nameRaw.trim() ? nameRaw.trim().slice(0, 64) : 'Mobile Device'
    const platform = normalizePlatform(platformRaw)
    const device: StoredMobileDevice = {
      id,
      name,
      platform,
      tokenHash: sha256Hex(sessionToken),
      pairedAt: now,
      lastSeenAt: now
    }
    this.devices = [device, ...this.devices.slice(0, MAX_DEVICES - 1)]
    await this.saveDevices()
    return { device, sessionToken }
  }

  private findDeviceBySessionToken(token: string): StoredMobileDevice | null {
    if (!token || token.length < 16) return null
    const hash = sha256Hex(token)
    for (const d of this.devices) {
      if (safeEqual(d.tokenHash, hash)) return d
    }
    return null
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url ?? '/', 'https://127.0.0.1')
    const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/'
    const origin = req.headers.origin
    if (origin && isOriginAllowed(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method === 'GET' && pathname === '/health') {
      sendJsonResponse(res, 200, {
        status: 'ok',
        service: 'dre-code',
        version: this.appVersion,
        shortFingerprint: this.tls?.shortFingerprint ?? null,
        connectedDevices: this.status().connectedCount
      })
      return
    }

    if (req.method === 'POST' && pathname === '/api/v1/pair') {
      const addr = req.socket.remoteAddress ?? 'unknown'
      if (this.isPairRateLimited(addr)) {
        sendJsonResponse(res, 429, { ok: false, error: 'Too many pairing attempts. Try again shortly.' })
        return
      }
      try {
        const body = await readJsonBody(req)
        const providedToken = typeof body.pairToken === 'string' ? body.pairToken.trim() : ''
        const expectedToken = this.config.pairToken()
        if (!providedToken || !safeEqual(expectedToken, providedToken)) {
          sendJsonResponse(res, 401, { ok: false, error: 'Invalid pairing token.' })
          return
        }
        const { device, sessionToken } = await this.issueDevice(body.deviceName, body.platform)
        this.emit('change', this.status())
        sendJsonResponse(res, 200, {
          ok: true,
          deviceId: device.id,
          sessionToken,
          hubName: this.hubName,
          version: this.appVersion
        })
      } catch (err) {
        sendJsonResponse(res, 400, { ok: false, error: err instanceof Error ? err.message : 'Bad request' })
      }
      return
    }

    sendJsonResponse(res, 404, { ok: false, error: 'Not found' })
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, _head: Buffer): void {
    // Node drops its default socket error listener on `upgrade`.
    socket.on('error', () => {
      if (!socket.destroyed) socket.destroy()
    })

    const origin = req.headers.origin
    if (!isOriginAllowed(origin)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }

    const parsedUrl = new URL(req.url ?? '/', 'https://127.0.0.1')
    if (parsedUrl.pathname !== '/ws') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }

    const wsKey = req.headers['sec-websocket-key']
    if (typeof wsKey !== 'string' || !wsKey.trim()) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }

    const accept = createHash('sha1').update(wsKey.trim() + WS_GUID).digest('base64')
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n'
      ].join('\r\n')
    )

    this.attachWebSocket(socket)
  }

  private sendWsJson(socket: Duplex, payload: unknown): void {
    if (socket.destroyed) return
    try {
      socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(payload), 'utf8')))
    } catch {
      // ignore closed socket writes
    }
  }

  private attachWebSocket(socket: Duplex): void {
    let buffer: Buffer = Buffer.alloc(0)
    let fragments: Buffer[] = []
    let activeClient: ActiveMobileClient | null = null
    let isAuthed = false

    const authTimer = setTimeout(() => {
      if (!isAuthed && !socket.destroyed) {
        try {
          socket.write(encodeCloseFrame(4401, 'Authentication timeout'))
        } catch {
          // ignore
        }
        socket.destroy()
      }
    }, AUTH_TIMEOUT_MS)

    const cleanup = () => {
      clearTimeout(authTimer)
      if (activeClient) {
        this.clients.delete(activeClient)
        activeClient = null
        this.emit('change', this.status())
      }
    }

    socket.on('close', cleanup)

    const handleText = async (text: string) => {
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
        if (msg.type !== 'hello') {
          this.sendWsJson(socket, { type: 'auth_error', error: 'Expected hello handshake.' })
          socket.write(encodeCloseFrame(4401, 'Invalid handshake'))
          socket.destroy()
          return
        }

        const sessionToken = typeof msg.sessionToken === 'string' ? msg.sessionToken.trim() : ''
        const pairToken = typeof msg.pairToken === 'string' ? msg.pairToken.trim() : ''

        let device: StoredMobileDevice | null = null
        let issuedToken: string | undefined

        if (sessionToken) {
          device = this.findDeviceBySessionToken(sessionToken)
        }
        if (!device && pairToken) {
          if (safeEqual(this.config.pairToken(), pairToken)) {
            const issued = await this.issueDevice(msg.deviceName, msg.platform)
            device = issued.device
            issuedToken = issued.sessionToken
          }
        }

        if (!device) {
          this.sendWsJson(socket, { type: 'auth_error', error: 'Invalid or revoked credentials.' })
          socket.write(encodeCloseFrame(4401, 'Unauthorized'))
          socket.destroy()
          return
        }

        device.lastSeenAt = new Date().toISOString()
        await this.saveDevices().catch(() => {})

        isAuthed = true
        activeClient = { deviceId: device.id, socket, alive: true }
        this.clients.add(activeClient)

        if (issuedToken) {
          this.sendWsJson(socket, {
            type: 'pair_ack',
            deviceId: device.id,
            sessionToken: issuedToken,
            hubName: this.hubName,
            version: this.appVersion
          })
        } else {
          this.sendWsJson(socket, {
            type: 'auth_ok',
            deviceId: device.id,
            hubName: this.hubName,
            version: this.appVersion
          })
        }
        this.emit('change', this.status())
        return
      }

      if (msg.type === 'ping') {
        this.sendWsJson(socket, { type: 'pong', ts: Date.now() })
        return
      }

      if (msg.type === 'rpc' && typeof msg.id === 'string' && typeof msg.method === 'string') {
        const params =
          msg.params && typeof msg.params === 'object' && !Array.isArray(msg.params)
            ? (msg.params as Record<string, unknown>)
            : {}
        try {
          const result = await this.dispatchRpc(msg.method, params)
          this.sendWsJson(socket, { type: 'rpc_result', id: msg.id, ok: true, result })
        } catch (err) {
          this.sendWsJson(socket, {
            type: 'rpc_result',
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : 'Operation failed.'
          })
        }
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
          try {
            socket.write(encodeCloseFrame(1000))
          } catch {
            // ignore
          }
          socket.destroy()
          return
        }
        if (opcode === 0x9) {
          try {
            socket.write(encodeWsFrame(0xa, payload))
          } catch {
            // ignore
          }
          continue
        }
        if (opcode === 0xa) {
          if (activeClient) activeClient.alive = true
          continue
        }
        if (opcode === 0x1 || opcode === 0x0) {
          fragments.push(payload)
          if (fin) {
            const full = Buffer.concat(fragments).toString('utf8')
            fragments = []
            void handleText(full)
          }
        }
      }
    }

    socket.on('data', (chunk: Buffer) => {
      if (buffer.length + chunk.length > MAX_FRAME_BYTES * 2) {
        socket.destroy()
        return
      }
      buffer = Buffer.concat([buffer, chunk])
      drainFrames()
    })
  }

  private async dispatchRpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    const h = this.handlers
    switch (method) {
      case 'sessions.list':
        return h.listSessions()
      case 'sessions.open':
        return h.openSession(requireString(params, 'sessionId', 64))
      case 'sessions.create': {
        const cwd = requireString(params, 'cwd', 2048)
        if (!h.isWorkspaceAllowed(cwd)) {
          throw new Error('Workspace path is outside known DRE Code projects.')
        }
        return h.createSession({
          cwd,
          ...(typeof params.title === 'string' ? { title: params.title.slice(0, 120) } : {}),
          ...(typeof params.model === 'string' ? { model: params.model.slice(0, 200) } : {})
        })
      }
      case 'sessions.send':
        return h.sendToSession(requireString(params, 'sessionId', 64), params.input as UserInput)
      case 'sessions.interrupt':
        return h.interruptSession(requireString(params, 'sessionId', 64))
      case 'sessions.setPermissionMode':
        return h.setPermissionMode(
          requireString(params, 'sessionId', 64),
          requireString(params, 'mode', 32) as PermissionMode
        )
      case 'sessions.setModel':
        return h.setModel(
          requireString(params, 'sessionId', 64),
          params.model === null ? null : requireString(params, 'model', 200)
        )
      case 'sessions.setEffort':
        return h.setEffort(
          requireString(params, 'sessionId', 64),
          params.effort === null ? null : (requireString(params, 'effort', 16) as EffortLevel)
        )
      case 'sessions.respondPermission':
        return h.respondPermission(
          requireString(params, 'sessionId', 64),
          requireString(params, 'requestId', 128),
          params.decision as PermissionDecision
        )
      case 'sessions.checkpoints':
        return h.listCheckpoints(requireString(params, 'sessionId', 64))
      case 'sessions.rewind':
        return h.rewindSession(
          requireString(params, 'sessionId', 64),
          requireString(params, 'checkpointId', 128),
          requireString(params, 'mode', 16) as RewindMode
        )
      case 'providers.models':
        return h.listModels()
      case 'files.listDir':
        return h.listDir(requireString(params, 'sessionId', 64), typeof params.relPath === 'string' ? params.relPath.slice(0, 1024) : '')
      case 'files.readFile':
        return h.readFile(requireString(params, 'sessionId', 64), requireString(params, 'relPath', 1024))
      case 'files.searchFiles':
        return h.searchFiles(
          requireString(params, 'sessionId', 64),
          typeof params.query === 'string' ? params.query.slice(0, 256) : '',
          typeof params.limit === 'number' && Number.isInteger(params.limit) ? Math.min(200, Math.max(1, params.limit)) : 50
        )
      case 'git.status':
        return h.gitStatus(requireString(params, 'sessionId', 64))
      case 'git.fileDiff':
        return h.gitFileDiff(
          requireString(params, 'sessionId', 64),
          requireString(params, 'path', 1024),
          params.scope === 'staged' || params.scope === 'unstaged' ? params.scope : 'all'
        )
      case 'git.stage':
        return h.gitStage(
          requireString(params, 'sessionId', 64),
          Array.isArray(params.paths) ? params.paths.filter((p): p is string => typeof p === 'string').slice(0, 200) : undefined
        )
      case 'git.unstage':
        return h.gitUnstage(
          requireString(params, 'sessionId', 64),
          Array.isArray(params.paths) ? params.paths.filter((p): p is string => typeof p === 'string').slice(0, 200) : undefined
        )
      case 'git.commit':
        return h.gitCommit(requireString(params, 'sessionId', 64), requireString(params, 'message', 4000))
      case 'git.suggestCommitMessage':
        return h.gitSuggestCommitMessage(requireString(params, 'sessionId', 64))
      case 'git.push':
        return h.gitPush(requireString(params, 'sessionId', 64))
      case 'git.pull':
        return h.gitPull(requireString(params, 'sessionId', 64))
      case 'git.branches':
        return h.gitBranches(requireString(params, 'sessionId', 64))
      case 'git.switchBranch':
        return h.gitSwitchBranch(
          requireString(params, 'sessionId', 64),
          requireString(params, 'branch', 256),
          params.create === true
        )
      case 'processes.list':
        return h.listProcesses(typeof params.sessionId === 'string' ? params.sessionId.slice(0, 64) : undefined)
      case 'processes.stop':
        return h.stopProcess(requireString(params, 'processId', 64))
      case 'voice.transcribe':
        return h.transcribeVoice(requireString(params, 'pcm16Base64', 16_000_000))
      case 'voice.synthesize':
        return h.synthesizeVoice(
          requireString(params, 'text', 4000),
          typeof params.voiceId === 'string' ? params.voiceId.slice(0, 64) : undefined
        )
      default:
        throw new Error(`Unknown mobile RPC method: ${method}`)
    }
  }
}
