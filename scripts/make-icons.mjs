// Rasterises resources/icon.svg into the PNG sizes and the .ico the app and installer use.
// Usage: npm run icons
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Resvg } from '@resvg/resvg-js'
import pngToIco from 'png-to-ico'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const svg = await readFile(join(root, 'resources', 'icon.svg'))
const sizes = [16, 24, 32, 48, 64, 128, 256, 512]

await mkdir(join(root, 'resources', 'icons'), { recursive: true })
await mkdir(join(root, 'chrome-extension', 'icons'), { recursive: true })

const pngs = new Map()
for (const size of sizes) {
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render().asPng()
  pngs.set(size, png)
  await writeFile(join(root, 'resources', 'icons', `${size}.png`), png)
  if (size === 16 || size === 32 || size === 48 || size === 128) {
    await writeFile(join(root, 'chrome-extension', 'icons', `icon-${size}.png`), png)
  }
}

await writeFile(join(root, 'resources', 'icon.png'), pngs.get(512))
const ico = await pngToIco([16, 24, 32, 48, 64, 128, 256].map((size) => pngs.get(size)))
await writeFile(join(root, 'resources', 'icon.ico'), ico)

console.log(`icons written: ${sizes.join(', ')} px PNG + icon.ico`)
