// Zero-dependency ZIP packer for chrome-extension/ -> release/dre-code-chrome-extension.zip
// Excludes documentation files (README.md, CHROMEWEBSTORE.md) per Chrome Web Store guidelines.

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateRawSync } from 'node:zlib'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const extDir = join(root, 'chrome-extension')
const outZip = join(root, 'release', 'dre-code-chrome-extension.zip')
const EXCLUDE = new Set(['README.md', 'CHROMEWEBSTORE.md'])

async function collectFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await collectFiles(full)))
    } else if (entry.isFile()) {
      const rel = relative(extDir, full).replace(/\\/g, '/')
      if (!EXCLUDE.has(rel)) out.push({ rel, full })
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel))
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear()) - 1980
  const month = date.getMonth() + 1
  const day = date.getDate()
  const hours = date.getHours()
  const mins = date.getMinutes()
  const secs = Math.floor(date.getSeconds() / 2)
  return {
    dosTime: (hours << 11) | (mins << 5) | secs,
    dosDate: (year << 9) | (month << 5) | day
  }
}

const files = await collectFiles(extDir)
const localParts = []
const centralParts = []
let offset = 0

for (const file of files) {
  const raw = await readFile(file.full)
  const st = await stat(file.full)
  const { dosTime, dosDate } = dosDateTime(st.mtime)
  const nameBuf = Buffer.from(file.rel, 'utf8')
  const crc = crc32(raw) >>> 0
  const compressed = deflateRawSync(raw)
  const useDeflate = compressed.length < raw.length
  const data = useDeflate ? compressed : raw
  const method = useDeflate ? 8 : 0

  const localHeader = Buffer.allocUnsafe(30)
  localHeader.writeUInt32LE(0x04034b50, 0)
  localHeader.writeUInt16LE(20, 4)
  localHeader.writeUInt16LE(0, 6)
  localHeader.writeUInt16LE(method, 8)
  localHeader.writeUInt16LE(dosTime, 10)
  localHeader.writeUInt16LE(dosDate, 12)
  localHeader.writeUInt32LE(crc, 14)
  localHeader.writeUInt32LE(data.length, 18)
  localHeader.writeUInt32LE(raw.length, 22)
  localHeader.writeUInt16LE(nameBuf.length, 26)
  localHeader.writeUInt16LE(0, 28)

  localParts.push(localHeader, nameBuf, data)

  const centralHeader = Buffer.allocUnsafe(46)
  centralHeader.writeUInt32LE(0x02014b50, 0)
  centralHeader.writeUInt16LE(20, 4)
  centralHeader.writeUInt16LE(20, 6)
  centralHeader.writeUInt16LE(0, 8)
  centralHeader.writeUInt16LE(method, 10)
  centralHeader.writeUInt16LE(dosTime, 12)
  centralHeader.writeUInt16LE(dosDate, 14)
  centralHeader.writeUInt32LE(crc, 16)
  centralHeader.writeUInt32LE(data.length, 20)
  centralHeader.writeUInt32LE(raw.length, 24)
  centralHeader.writeUInt16LE(nameBuf.length, 28)
  centralHeader.writeUInt16LE(0, 30)
  centralHeader.writeUInt16LE(0, 32)
  centralHeader.writeUInt16LE(0, 34)
  centralHeader.writeUInt16LE(0, 36)
  centralHeader.writeUInt32LE(0, 38)
  centralHeader.writeUInt32LE(offset, 42)

  centralParts.push(centralHeader, nameBuf)
  offset += localHeader.length + nameBuf.length + data.length
}

const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0)
const eocd = Buffer.allocUnsafe(22)
eocd.writeUInt32LE(0x06054b50, 0)
eocd.writeUInt16LE(0, 4)
eocd.writeUInt16LE(0, 6)
eocd.writeUInt16LE(files.length, 8)
eocd.writeUInt16LE(files.length, 10)
eocd.writeUInt32LE(centralSize, 12)
eocd.writeUInt32LE(offset, 16)
eocd.writeUInt16LE(0, 20)

await mkdir(dirname(outZip), { recursive: true })
await writeFile(outZip, Buffer.concat([...localParts, ...centralParts, eocd]))
console.log(`Packed ${files.length} files into ${relative(root, outZip)}`)
