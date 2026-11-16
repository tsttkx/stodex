import sharp from "sharp"
import { mkdir } from "node:fs/promises"
import { resolve } from "node:path"

// One outlined S source supplies Web, Windows and macOS, without font loading
// or a separate legacy/channel logo. electron-builder converts PNG to ICO/ICNS.
const source = resolve(import.meta.dir, "../../app/public/favicon-v3.svg")
const output = resolve(import.meta.dir, "../resources/icons")
await mkdir(output, { recursive: true })
const icon = await sharp(await Bun.file(source).arrayBuffer())
  .resize(1024, 1024)
  .png()
  .toBuffer()
await Bun.write(resolve(output, "icon.png"), icon)
await Bun.write(resolve(output, "dock.png"), await sharp(icon).resize(512, 512).png().toBuffer())
console.log(`Generated S icons from ${source}`)
