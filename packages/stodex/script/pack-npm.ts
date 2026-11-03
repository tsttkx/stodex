import { mkdir } from "node:fs/promises"
import path from "node:path"
import { prepareNpmPackage } from "./prepare-npm"

const prepared = await prepareNpmPackage()
const dist = path.dirname(prepared.directory)
const destination = path.join(dist, "npm")
await mkdir(destination, { recursive: true })
for (const name of [...Object.keys(prepared.binaries), path.basename(prepared.directory)]) {
  const child = Bun.spawn([process.execPath, "pm", "pack", "--destination", destination], {
    cwd: path.join(dist, name),
    stdout: "inherit",
    stderr: "inherit",
  })
  if ((await child.exited) !== 0) throw new Error(`npm package creation failed: ${name}`)
}
console.log(`Prepared local npm tarballs in ${destination}`)
