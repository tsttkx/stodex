import assert from "node:assert/strict"
import { rename, utimes } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { WorkerCacheManifest } from "../../../src/cli/tui/worker-cache"

const [manifest, local, installed] = process.argv.slice(2)
const url = pathToFileURL(manifest!)
const root = path.dirname(manifest!)
const data: WorkerCacheManifest = await Bun.file(url).json()
const entry = path.resolve(root, data.entry)
const files = data.files.map((file) => path.resolve(root, file.path)).sort()
const shim = pathToFileURL(path.join(root, "observe-fs.ts"))
await Bun.write(shim, `
  import fs from "node:fs/promises"
  export const calls = []
  export const open = fs.open
  export function lstat(filename) { calls.push(filename); return fs.lstat(filename) }
`)
Bun.plugin({ name: "observe-worker-cache-reads", setup(build) {
  build.onLoad({ filter: /[\\/]src[\\/]cli[\\/]tui[\\/]worker-cache\.ts$/ }, async (args) => {
    const source = await Bun.file(args.path).text()
    assert.equal(source.split('"node:fs/promises"').length, 2)
    return { loader: "ts", contents: source.replace('"node:fs/promises"', JSON.stringify(shim.href)) }
  })
} })
const { calls }: { calls: string[] } = await import(shim.href)
const { cachedWorker } = await import("../../../src/cli/tui/worker-cache")
assert.equal(await cachedWorker(url), entry)
assert.deepEqual([...calls].sort(), files)
calls.length = 0
await Bun.write(local!, 'export const value = "modified"')
await utimes(local!, 1000, 1000)
assert.equal(await cachedWorker(url), undefined)
assert(calls.includes(local!) && !calls.includes(installed!))
calls.length = 0
await Bun.write(local!, 'export const value = "original"')
await utimes(local!, 1000, 1000)
assert.equal(await cachedWorker(url), entry)
assert(files.every((file) => calls.filter((name) => name === file).length >= 2))
calls.length = 0
await Bun.write(installed!, "different asset")
await utimes(installed!, 1000, 1000)
assert.equal(await cachedWorker(url), undefined)
assert(calls.includes(installed!))
calls.length = 0
await rename(entry, entry + ".removed")
assert.equal(await cachedWorker(url), undefined)
assert.deepEqual(calls, [entry])
console.log("CACHE_READ_ORDER_OK")
