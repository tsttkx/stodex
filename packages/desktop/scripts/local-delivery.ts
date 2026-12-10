import path from "node:path"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { lstat, readFile, realpath, rename, writeFile } from "node:fs/promises"

const required = ["Stodex Dev.exe", "resources/stodex-cli.exe", "resources/app.asar"]
type Manifest = { version: 1; created: string; sourceRevision: string; files: { path: string; bytes: number; sha256: string }[] }
const inspect = (file: string) => lstat(file).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error })
async function hashes(directory: string) {
  return Promise.all(required.map(async file => {
    const target = path.join(directory, file)
    const info = await lstat(target)
    if (!info.isFile() || info.isSymbolicLink() || path.relative(await realpath(target), target)) throw new Error(`Invalid delivery file: ${file}`)
    const hash = createHash("sha256")
    for await (const bytes of createReadStream(target)) hash.update(bytes)
    return { path: file, bytes: info.size, sha256: hash.digest("hex") }
  }))
}
export async function stampDelivery(directory: string, sourceRevision: string) {
  const root = await realpath(directory)
  const manifest: Manifest = { version: 1, created: new Date().toISOString(), sourceRevision, files: await hashes(root) }
  await writeFile(path.join(root, "stodex-delivery.json"), JSON.stringify(manifest, null, 2))
  return manifest
}
export async function verifyDelivery(directory: string) {
  const root = await realpath(directory)
  const manifest = JSON.parse(await readFile(path.join(root, "stodex-delivery.json"), "utf8")) as Manifest
  if (manifest.version !== 1 || JSON.stringify(await hashes(root)) !== JSON.stringify(manifest.files)) throw new Error("Delivery hashes do not match; do not install this package")
  return manifest
}
export async function installDelivery(candidate: string, destination: string) {
  await verifyDelivery(candidate)
  const root = path.resolve(destination)
  const source = await realpath(candidate)
  if (root === source || path.dirname(root) !== path.dirname(source)) throw new Error("Use sibling delivery directories on the same volume")
  const previous = root + ".previous"
  if (await inspect(previous)) throw new Error(`A rollback copy already exists: ${previous}. Verify or remove it explicitly before another update.`)
  if ((await inspect(root))?.isSymbolicLink()) throw new Error("Delivery destination must not be a link")
  const hadCurrent = !!await inspect(root)
  if (hadCurrent) await rename(root, previous)
  try { await rename(source, root); await verifyDelivery(root) }
  catch (error) {
    if (await inspect(root)) await rename(root, source)
    if (hadCurrent) await rename(previous, root)
    throw error
  }
  return { current: root, previous: hadCurrent ? previous : undefined }
}
export async function rollbackDelivery(destination: string) {
  const root = path.resolve(destination)
  const previous = root + ".previous"
  await verifyDelivery(previous)
  const rejected = root + ".rejected"
  if (await inspect(rejected)) throw new Error(`A rejected package already exists: ${rejected}`)
  await rename(root, rejected)
  try { await rename(previous, root) }
  catch (error) { await rename(rejected, root); throw error }
  return { current: root, rejected }
}
if (import.meta.main) {
  const [action, directory, target] = Bun.argv.slice(2)
  if (!directory) throw new Error("Usage: local-delivery.ts stamp|verify|install|rollback <directory> [target-or-revision]")
  const result = action === "stamp" ? await stampDelivery(directory, target ?? "working-tree")
    : action === "verify" ? await verifyDelivery(directory)
    : action === "install" && target ? await installDelivery(directory, target)
    : action === "rollback" ? await rollbackDelivery(directory) : undefined
  if (!result) throw new Error("Unknown operation")
  console.log(JSON.stringify(result, null, 2))
}
