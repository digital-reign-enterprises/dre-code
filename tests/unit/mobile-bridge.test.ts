import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateMobileTlsCert, loadOrCreateMobileTls } from '../../src/main/services/mobile-tls'
import { isPathInsideWorkspace, MobileBridgeService, type MobileBridgeHandlers } from '../../src/main/services/mobile-bridge'

const cleanupDirs: string[] = []
const cleanupBridges: MobileBridgeService[] = []

afterEach(async () => {
  for (const b of cleanupBridges.splice(0)) {
    await b.stop()
  }
  for (const dir of cleanupDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function createStubHandlers(): MobileBridgeHandlers {
  return {
    listSessions: vi.fn(() => [{ id: 's1', title: 'Demo Session' }]),
    openSession: vi.fn(async (id: string) => ({ session: { id }, log: [], pendingPermissions: [], checkpoints: [] })),
    createSession: vi.fn((input) => ({ id: 's2', ...input })),
    sendToSession: vi.fn(),
    interruptSession: vi.fn(),
    setPermissionMode: vi.fn(),
    setModel: vi.fn(),
    setEffort: vi.fn(),
    respondPermission: vi.fn(),
    listCheckpoints: vi.fn(() => []),
    rewindSession: vi.fn(),
    listModels: vi.fn(() => []),
    listDir: vi.fn(() => []),
    readFile: vi.fn(() => ({ path: 'a.ts', kind: 'text', size: 1, text: 'x' })),
    searchFiles: vi.fn(() => []),
    gitStatus: vi.fn(),
    gitFileDiff: vi.fn(),
    gitStage: vi.fn(),
    gitUnstage: vi.fn(),
    gitCommit: vi.fn(),
    gitSuggestCommitMessage: vi.fn(() => 'chore: update'),
    gitPush: vi.fn(),
    gitPull: vi.fn(),
    gitBranches: vi.fn(),
    gitSwitchBranch: vi.fn(),
    listProcesses: vi.fn(() => []),
    stopProcess: vi.fn(() => true),
    transcribeVoice: vi.fn(() => ({ text: 'hello', engine: 'mock' })),
    synthesizeVoice: vi.fn(() => ({ audioBase64: '', mimeType: 'audio/wav', engine: 'mock' })),
    isWorkspaceAllowed: vi.fn((cwd: string) => cwd.startsWith('/allowed') || cwd.includes('allowed-ws'))
  }
}

function httpsJson(
  url: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {}
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url)
    const bodyBuf = options.body ? Buffer.from(JSON.stringify(options.body), 'utf8') : null
    const req = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method: options.method ?? 'GET',
        rejectUnauthorized: false,
        headers: {
          ...(bodyBuf ? { 'Content-Type': 'application/json', 'Content-Length': String(bodyBuf.length) } : {}),
          ...(options.headers ?? {})
        }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : {} })
        })
      }
    )
    req.on('error', reject)
    if (bodyBuf) req.write(bodyBuf)
    req.end()
  })
}

function encodeClientTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const mask = randomBytes(4)
  const masked = Buffer.allocUnsafe(payload.length)
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i & 3]
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked])
  }
  const header = Buffer.allocUnsafe(4)
  header[0] = 0x81
  header[1] = 0x80 | 126
  header.writeUInt16BE(payload.length, 2)
  return Buffer.concat([header, mask, masked])
}

function decodeServerTextFrame(buf: Buffer): string {
  let len = buf[1] & 0x7f
  let offset = 2
  if (len === 126) {
    len = buf.readUInt16BE(2)
    offset = 4
  }
  return buf.subarray(offset, offset + len).toString('utf8')
}

async function openWssRaw(port: number, origin?: string): Promise<{ socket: tls.TLSSocket; head: string }> {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64')
    const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
      const headers = [
        'GET /ws HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13'
      ]
      if (origin) headers.push(`Origin: ${origin}`)
      socket.write(headers.join('\r\n') + '\r\n\r\n')
    })
    let acc = ''
    const onData = (chunk: Buffer) => {
      acc += chunk.toString('utf8')
      const idx = acc.indexOf('\r\n\r\n')
      if (idx !== -1) {
        socket.removeListener('data', onData)
        resolve({ socket, head: acc.slice(0, idx) })
      }
    }
    socket.on('data', onData)
    socket.on('error', reject)
  })
}

describe('mobile-tls', () => {
  it('generates and caches ECDSA P-256 X.509v3 cert with stable SHA-256 fingerprint', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dre-mob-tls-'))
    cleanupDirs.push(dir)

    const cert = generateMobileTlsCert({ ips: ['192.0.2.10'] })
    expect(cert.certSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(cert.shortFingerprint).toBe(cert.certSha256.slice(0, 8).toUpperCase())
    expect(cert.certPem).toContain('BEGIN CERTIFICATE')

    const first = await loadOrCreateMobileTls(dir, { ips: ['192.0.2.10'] })
    const second = await loadOrCreateMobileTls(dir, { ips: ['192.0.2.10'] })
    expect(second.certSha256).toBe(first.certSha256)
  })

  it('returns the exact same cert when concurrent first-time calls race', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dre-mob-tls-race-'))
    cleanupDirs.push(dir)

    const [a, b] = await Promise.all([
      loadOrCreateMobileTls(dir, { ips: ['192.0.2.20'] }),
      loadOrCreateMobileTls(dir, { ips: ['192.0.2.20'] })
    ])
    expect(a.certSha256).toBe(b.certSha256)
    expect(a.certPem).toBe(b.certPem)
  })
})

describe('MobileBridgeService', () => {
  it('serves the exact TLS certificate SHA-256 advertised by pairingInfo on concurrent first enable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dre-mob-bridge-race-'))
    cleanupDirs.push(dir)

    const bridge = new MobileBridgeService(
      {
        enabled: () => true,
        port: () => 0,
        pairToken: () => 'c'.repeat(48),
        rotatePairToken: async () => 'd'.repeat(48)
      },
      dir,
      '0.2.6',
      createStubHandlers(),
      'Race Test'
    )
    cleanupBridges.push(bridge)

    const [, info] = await Promise.all([bridge.sync(), bridge.pairingInfo('127.0.0.1')])
    const port = bridge.status().port!
    expect(port).toBeGreaterThan(0)

    const presentedSha256 = await new Promise<string>((resolve, reject) => {
      const sock = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
        const peer = sock.getPeerCertificate()
        sock.end()
        resolve(createHash('sha256').update(peer.raw).digest('hex'))
      })
      sock.on('error', reject)
    })

    expect(presentedSha256).toBe(info.payload.certSha256)
    expect(presentedSha256.slice(0, 8).toUpperCase()).toBe(info.shortFingerprint)
  })
  it('checks workspace containment safely', () => {
    const root = join(tmpdir(), 'workspace-root')
    expect(isPathInsideWorkspace(join(root, 'sub', 'a.ts'), root)).toBe(true)
    expect(isPathInsideWorkspace(join(root, '..', 'outside'), root)).toBe(false)
  })

  it('pairs over HTTPS, authenticates WSS hello, dispatches RPC, blocks CSWSH, and revokes devices', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dre-mob-bridge-'))
    cleanupDirs.push(dir)

    let token = 'a'.repeat(48)
    const handlers = createStubHandlers()
    const bridge = new MobileBridgeService(
      {
        enabled: () => true,
        port: () => 0,
        pairToken: () => token,
        rotatePairToken: async () => {
          token = 'b'.repeat(48)
          return token
        }
      },
      dir,
      '0.2.5',
      handlers,
      'Test Desktop'
    )
    cleanupBridges.push(bridge)
    await bridge.sync()

    const status = bridge.status()
    expect(status.running).toBe(true)
    expect(status.port).toBeGreaterThan(0)
    const port = status.port!

    const pairing = await bridge.pairingInfo('127.0.0.1')
    expect(pairing.qrSvg).toContain('<svg')
    expect(pairing.payload.service).toBe('dre-code')
    expect(pairing.payload.certSha256).toMatch(/^[0-9a-f]{64}$/)

    // /health
    const health = await httpsJson(`https://127.0.0.1:${port}/health`)
    expect(health.status).toBe(200)
    expect(health.json.service).toBe('dre-code')

    // Wrong token rejected
    const badPair = await httpsJson(`https://127.0.0.1:${port}/api/v1/pair`, {
      method: 'POST',
      body: { pairToken: 'wrong', deviceName: 'Test Phone', platform: 'android' }
    })
    expect(badPair.status).toBe(401)

    // Valid pair token issues session token
    const goodPair = await httpsJson(`https://127.0.0.1:${port}/api/v1/pair`, {
      method: 'POST',
      body: { pairToken: token, deviceName: 'Pixel Test', platform: 'android' }
    })
    expect(goodPair.status).toBe(200)
    expect(goodPair.json.ok).toBe(true)
    const deviceId = String(goodPair.json.deviceId)
    const sessionToken = String(goodPair.json.sessionToken)

    // CSWSH untrusted origin rejected with 403
    const evil = await openWssRaw(port, 'https://evil.example')
    expect(evil.head).toContain('403 Forbidden')
    evil.socket.destroy()

    // Authenticated WSS handshake + RPC sessions.list + respondPermission
    const conn = await openWssRaw(port, 'capacitor://localhost')
    expect(conn.head).toContain('101 Switching Protocols')

    const receiveMsg = () =>
      new Promise<Record<string, unknown>>((resolve) => {
        conn.socket.once('data', (buf: Buffer) => {
          resolve(JSON.parse(decodeServerTextFrame(buf)))
        })
      })

    const authPromise = receiveMsg()
    conn.socket.write(encodeClientTextFrame(JSON.stringify({ type: 'hello', sessionToken })))
    const authAck = await authPromise
    expect(authAck.type).toBe('auth_ok')
    expect(authAck.deviceId).toBe(deviceId)

    const listPromise = receiveMsg()
    conn.socket.write(encodeClientTextFrame(JSON.stringify({ type: 'rpc', id: 'r1', method: 'sessions.list', params: {} })))
    const listRes = await listPromise
    expect(listRes.ok).toBe(true)
    expect(listRes.id).toBe('r1')
    expect(Array.isArray(listRes.result)).toBe(true)

    const openPromise = receiveMsg()
    conn.socket.write(encodeClientTextFrame(JSON.stringify({ type: 'rpc', id: 'r_open', method: 'sessions.open', params: { sessionId: 's1' } })))
    const openRes = await openPromise
    expect(openRes.ok).toBe(true)
    expect(openRes.id).toBe('r_open')
    const snap = openRes.result as Record<string, unknown>
    expect(Array.isArray(snap.log)).toBe(true)
    expect(Array.isArray(snap.pendingPermissions)).toBe(true)
    expect(Array.isArray(snap.checkpoints)).toBe(true)

    const permPromise = receiveMsg()
    conn.socket.write(
      encodeClientTextFrame(
        JSON.stringify({
          type: 'rpc',
          id: 'r2',
          method: 'sessions.respondPermission',
          params: { sessionId: 's1', requestId: 'p1', decision: { behavior: 'allow', scope: 'once' } }
        })
      )
    )
    const permRes = await permPromise
    expect(permRes.ok).toBe(true)
    expect(handlers.respondPermission).toHaveBeenCalledWith('s1', 'p1', { behavior: 'allow', scope: 'once' })

    // Revoking device disconnects it cleanly
    const revokedStatus = await bridge.revokeDevice(deviceId)
    expect(revokedStatus.devices).toHaveLength(0)
    expect(revokedStatus.connectedCount).toBe(0)
    conn.socket.destroy()
  })
})
