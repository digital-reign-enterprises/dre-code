// Pure-Node ECDSA P-256 (prime256v1) self-signed X.509v3 certificate generator
// with SubjectAltName entries for localhost, LAN, and Tailscale/VPN IPv4 addresses,
// plus QR SVG generation for mobile companion pairing.

import { generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import QRCode from 'qrcode'
import type { MobileNetworkEndpoint, MobilePairingPayload } from '@shared/types'

export interface MobileTlsMaterial {
  certPem: string
  keyPem: string
  certSha256: string
  shortFingerprint: string
  ips: string[]
  expiresAt: string
}

interface StoredTlsMeta {
  ips: string[]
  expiresAt: string
  certSha256: string
}

const VIRTUAL_IFACE_PATTERN = /(vEthernet|WSL|Hyper-V|VMware|VirtualBox|vboxnet|docker|br-|Loopback)/i
const VPN_IFACE_PATTERN = /(tailscale|wireguard|wg\d*|zt\w*|utun|tun|tap)/i

export interface DetectedIpv4 {
  address: string
  label: string
  kind: 'lan' | 'tailscale' | 'vpn' | 'other'
  interfaceName: string
}

function isTailscaleCgnat(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4) return false
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

export function detectNetworkIpv4Addresses(): DetectedIpv4[] {
  const ifaces = networkInterfaces()
  const lan: DetectedIpv4[] = []
  const tailscale: DetectedIpv4[] = []
  const vpn: DetectedIpv4[] = []
  const other: DetectedIpv4[] = []
  const seen = new Set<string>()

  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs) continue
    for (const addr of addrs) {
      if (addr.family !== 'IPv4' || addr.internal) continue
      if (addr.address.startsWith('169.254.')) continue
      if (seen.has(addr.address)) continue
      seen.add(addr.address)

      if (isTailscaleCgnat(addr.address) || /tailscale/i.test(name)) {
        tailscale.push({ address: addr.address, label: `Tailscale (${addr.address})`, kind: 'tailscale', interfaceName: name })
      } else if (VPN_IFACE_PATTERN.test(name)) {
        vpn.push({ address: addr.address, label: `VPN (${addr.address})`, kind: 'vpn', interfaceName: name })
      } else if (VIRTUAL_IFACE_PATTERN.test(name)) {
        other.push({ address: addr.address, label: `Virtual (${addr.address})`, kind: 'other', interfaceName: name })
      } else {
        lan.push({ address: addr.address, label: `LAN (${addr.address})`, kind: 'lan', interfaceName: name })
      }
    }
  }

  return [...lan, ...tailscale, ...vpn, ...other]
}

export function buildMobileEndpoints(port: number): MobileNetworkEndpoint[] {
  const detected = detectNetworkIpv4Addresses()
  if (detected.length === 0) {
    return [
      {
        label: `Localhost (127.0.0.1)`,
        host: '127.0.0.1',
        kind: 'lan',
        httpUrl: `https://127.0.0.1:${port}`,
        wsUrl: `wss://127.0.0.1:${port}/ws`
      }
    ]
  }
  return detected.map((item) => ({
    label: item.label,
    host: item.address,
    kind: item.kind,
    httpUrl: `https://${item.address}:${port}`,
    wsUrl: `wss://${item.address}:${port}/ws`
  }))
}

function encodeLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let n = len
  while (n > 0) {
    bytes.unshift(n & 0xff)
    n >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content])
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items))
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items))
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number)
  if (parts.length < 2) throw new Error(`Invalid OID: ${oid}`)
  const out: number[] = [parts[0] * 40 + parts[1]]
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i]
    const sub: number[] = []
    do {
      sub.unshift(val & 0x7f)
      val >>>= 7
    } while (val > 0)
    for (let j = 0; j < sub.length - 1; j++) {
      sub[j] |= 0x80
    }
    out.push(...sub)
  }
  return derTag(0x06, Buffer.from(out))
}

function derIntegerBytes(raw: Buffer): Buffer {
  let buf = raw
  while (buf.length > 1 && buf[0] === 0 && (buf[1] & 0x80) === 0) {
    buf = buf.subarray(1)
  }
  if (buf.length === 0 || (buf[0] & 0x80) !== 0) {
    buf = Buffer.concat([Buffer.from([0x00]), buf])
  }
  return derTag(0x02, buf)
}

function derIntegerSmall(n: number): Buffer {
  return derIntegerBytes(Buffer.from([n]))
}

function derUtf8String(value: string): Buffer {
  return derTag(0x0c, Buffer.from(value, 'utf8'))
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]))
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes)
}

function derUtcTime(date: Date): Buffer {
  const yy = String(date.getUTCFullYear() % 100).padStart(2, '0')
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(date.getUTCDate()).padStart(2, '0')
  const hh = String(date.getUTCHours()).padStart(2, '0')
  const mi = String(date.getUTCMinutes()).padStart(2, '0')
  const ss = String(date.getUTCSeconds()).padStart(2, '0')
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'))
}

function derExplicit(ctxTagNum: number, inner: Buffer): Buffer {
  return derTag(0xa0 | ctxTagNum, inner)
}

function derName(cn: string, org: string): Buffer {
  const attrO = derSet([derSequence([derOid('2.5.4.10'), derUtf8String(org)])])
  const attrCn = derSet([derSequence([derOid('2.5.4.3'), derUtf8String(cn)])])
  return derSequence([attrO, attrCn])
}

function ipv4ToBytes(ip: string): Buffer {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`Invalid IPv4 address for SAN: ${ip}`)
  }
  return Buffer.from(parts)
}

function derExtension(oid: string, critical: boolean, valueDer: Buffer): Buffer {
  const parts: Buffer[] = [derOid(oid)]
  if (critical) parts.push(derTag(0x01, Buffer.from([0xff])))
  parts.push(derOctetString(valueDer))
  return derSequence(parts)
}

function pemWrap(label: string, der: Buffer): string {
  const b64 = der.toString('base64')
  const lines: string[] = []
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64))
  }
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

export function generateMobileTlsCert(options?: {
  commonName?: string
  organization?: string
  ips?: string[]
  validityDays?: number
}): MobileTlsMaterial {
  const cn = options?.commonName ?? 'DRE Code Mobile Bridge'
  const org = options?.organization ?? 'Digital Reign Enterprises'
  const ips = [...new Set(options?.ips ?? detectNetworkIpv4Addresses().map((d) => d.address))].sort()
  const validityDays = options?.validityDays ?? 180

  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

  const serial = randomBytes(16)
  serial[0] = (serial[0] & 0x7f) | 0x01

  const now = new Date()
  const notBefore = new Date(now.getTime() - 60_000)
  const notAfter = new Date(now.getTime() + validityDays * 86_400_000)

  const sigAlg = derSequence([derOid('1.2.840.10045.4.3.2')])
  const issuer = derName(cn, org)

  const sanEntries: Buffer[] = [
    derTag(0x82, Buffer.from('localhost', 'ascii')),
    derTag(0x87, ipv4ToBytes('127.0.0.1')),
    derTag(0x87, Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])),
    ...ips.map((ip) => derTag(0x87, ipv4ToBytes(ip)))
  ]

  const basicConstraints = derExtension('2.5.29.19', true, derSequence([]))
  const keyUsage = derExtension('2.5.29.15', true, derBitString(Buffer.from([0xa0]), 5))
  const extKeyUsage = derExtension('2.5.29.37', false, derSequence([derOid('1.3.6.1.5.5.7.3.1')]))
  const sanExt = derExtension('2.5.29.17', false, derSequence(sanEntries))

  const tbsCert = derSequence([
    derExplicit(0, derIntegerSmall(2)),
    derIntegerBytes(serial),
    sigAlg,
    issuer,
    derSequence([derUtcTime(notBefore), derUtcTime(notAfter)]),
    issuer,
    spkiDer,
    derExplicit(3, derSequence([basicConstraints, keyUsage, extKeyUsage, sanExt]))
  ])

  const signature = sign('sha256', tbsCert, privateKey)
  const certPem = pemWrap('CERTIFICATE', derSequence([tbsCert, sigAlg, derBitString(signature, 0)]))
  const parsed = new X509Certificate(certPem)
  const certSha256 = parsed.fingerprint256.replace(/:/g, '').toLowerCase()

  return {
    certPem,
    keyPem,
    certSha256,
    shortFingerprint: certSha256.slice(0, 8).toUpperCase(),
    ips,
    expiresAt: notAfter.toISOString()
  }
}

const inflightTlsLoads = new Map<string, Promise<MobileTlsMaterial>>()

export function loadOrCreateMobileTls(
  tlsDir: string,
  options?: { commonName?: string; ips?: string[] }
): Promise<MobileTlsMaterial> {
  const key = resolve(tlsDir)
  const existing = inflightTlsLoads.get(key)
  if (existing) return existing

  const promise = loadOrCreateMobileTlsInternal(tlsDir, options).finally(() => {
    if (inflightTlsLoads.get(key) === promise) {
      inflightTlsLoads.delete(key)
    }
  })
  inflightTlsLoads.set(key, promise)
  return promise
}

async function loadOrCreateMobileTlsInternal(
  tlsDir: string,
  options?: { commonName?: string; ips?: string[] }
): Promise<MobileTlsMaterial> {
  const currentIps = [...new Set(options?.ips ?? detectNetworkIpv4Addresses().map((d) => d.address))].sort()
  await mkdir(tlsDir, { recursive: true, mode: 0o700 })

  const certPath = join(tlsDir, 'mobile-cert.pem')
  const keyPath = join(tlsDir, 'mobile-key.pem')
  const metaPath = join(tlsDir, 'mobile-meta.json')

  try {
    const [certPem, keyPem, metaRaw] = await Promise.all([
      readFile(certPath, 'utf8'),
      readFile(keyPath, 'utf8'),
      readFile(metaPath, 'utf8')
    ])
    const meta = JSON.parse(metaRaw) as StoredTlsMeta
    const expiresMs = Date.parse(meta.expiresAt)
    const ipsMatch =
      Array.isArray(meta.ips) &&
      meta.ips.length === currentIps.length &&
      meta.ips.every((ip, idx) => ip === currentIps[idx])
    const hasValidityLeft = Number.isFinite(expiresMs) && expiresMs - Date.now() > 7 * 86_400_000
    if (ipsMatch && hasValidityLeft) {
      const parsed = new X509Certificate(certPem)
      const certSha256 = parsed.fingerprint256.replace(/:/g, '').toLowerCase()
      if (meta.certSha256 === certSha256) {
        return {
          certPem,
          keyPem,
          certSha256,
          shortFingerprint: certSha256.slice(0, 8).toUpperCase(),
          ips: currentIps,
          expiresAt: meta.expiresAt
        }
      }
    }
  } catch {
    // Missing or unreadable cert material; generate fresh.
  }

  const fresh = generateMobileTlsCert({ commonName: options?.commonName, ips: currentIps })
  await Promise.all([
    writeFile(certPath, fresh.certPem, { encoding: 'utf8', mode: 0o600 }),
    writeFile(keyPath, fresh.keyPem, { encoding: 'utf8', mode: 0o600 }),
    writeFile(
      metaPath,
      JSON.stringify({ ips: fresh.ips, expiresAt: fresh.expiresAt, certSha256: fresh.certSha256 }, null, 2),
      { encoding: 'utf8', mode: 0o600 }
    )
  ])
  return fresh
}

export async function generatePairingQrSvg(payload: MobilePairingPayload): Promise<string> {
  return QRCode.toString(JSON.stringify(payload), {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 240,
    color: {
      dark: '#080d1a',
      light: '#ffffff'
    }
  })
}
