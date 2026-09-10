import { expect, test } from "bun:test"
import { utimes } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { buildWorkerCache } from "../../script/worker-build"
import { cachedWorker } from "../../src/cli/tui/worker-cache"
import { tmpdir } from "../fixture/fixture"

test("worker cache tracks real build inputs while reading configuration at runtime", async () => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "worker.ts")
  const dependency = path.join(dir.path, "value.ts")
  const config = path.join(dir.path, "settings.json")
  const outdir = path.join(dir.path, "dist")
  const manifest = pathToFileURL(path.join(outdir, "cache.json"))
  await Bun.write(dependency, 'export const value = "original"')
  await Bun.write(config, JSON.stringify({ model: "first", effort: "low" }))
  await Bun.write(
    entry,
    `
    import { value } from "./value"
    const config = await Bun.file(process.argv[2]).json()
    console.log(JSON.stringify({ value, ...config }))
  `,
  )
  const built = await buildWorkerCache({ entry, outdir })
  expect(built.files.some((file) => path.resolve(outdir, file.path) === dependency)).toBe(true)
  const worker = await cachedWorker(manifest)
  expect(worker).toBe(path.join(outdir, "worker.js"))
  const run = async () => {
    const child = Bun.spawn([process.execPath, worker!, config], { stdout: "pipe", stderr: "pipe" })
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    return JSON.parse(stdout)
  }
  expect(await run()).toEqual({ value: "original", model: "first", effort: "low" })
  await Bun.write(config, JSON.stringify({ model: "second", effort: "high" }))
  expect(await cachedWorker(manifest)).toBe(worker)
  expect(await run()).toEqual({ value: "original", model: "second", effort: "high" })

  const stamp = built.files.find((file) => path.resolve(outdir, file.path) === dependency)!
  await Bun.write(dependency, 'export const value = "modified"')
  await utimes(dependency, new Date(stamp.mtimeMs), new Date(stamp.mtimeMs))
  expect(await cachedWorker(manifest)).toBeUndefined()
}, 15_000)

test("worker cache preserves a nested worker and invalidates it with the build", async () => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "worker.ts")
  const nested = path.join(dir.path, "engine", "script-worker.ts")
  const outdir = path.join(dir.path, "dist")
  await Bun.write(nested, 'postMessage("NESTED_WORKER_OK")')
  await Bun.write(
    entry,
    `
    const worker = new Worker(new URL("./script-worker.js", import.meta.url))
    worker.onmessage = (event) => { console.log(event.data); worker.terminate() }
    worker.onerror = () => process.exit(1)
  `,
  )
  await buildWorkerCache({ entry, workers: [nested], outdir })
  const manifest = pathToFileURL(path.join(outdir, "cache.json"))
  const worker = await cachedWorker(manifest)
  expect(worker).toBe(path.join(outdir, "worker.js"))
  const child = Bun.spawn([process.execPath, worker!], {
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(10_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "NESTED_WORKER_OK\n", stderr: "" })
  await Bun.write(nested, 'postMessage("NESTED_WORKER_CHANGED")')
  expect(await cachedWorker(manifest)).toBeUndefined()
}, 15_000)

test("worker cache rejects changed dependencies, missing assets and incompatible manifests", async () => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "worker.ts")
  const dependency = path.join(dir.path, "bun.lock")
  const asset = path.join(dir.path, "models.json")
  const outdir = path.join(dir.path, "dist")
  const manifest = pathToFileURL(path.join(outdir, "cache.json"))
  await Bun.write(entry, 'console.log("worker")')
  await Bun.write(dependency, "initial dependencies")
  await Bun.write(asset, "{}")
  const built = await buildWorkerCache({
    entry,
    outdir,
    dependencies: [dependency],
    assets: [{ source: asset, target: "data/models.json" }],
  })
  expect(await cachedWorker(manifest)).toBeDefined()
  for (const value of [null, {}, { ...built, bun: "incompatible" }, { ...built, files: [] }]) {
    await Bun.write(manifest, JSON.stringify(value))
    expect(await cachedWorker(manifest)).toBeUndefined()
  }
  await Bun.write(manifest, "incomplete JSON")
  expect(await cachedWorker(manifest)).toBeUndefined()
  await Bun.write(manifest, JSON.stringify(built))
  await Bun.file(path.join(outdir, "data/models.json")).delete()
  expect(await cachedWorker(manifest)).toBeUndefined()
  await buildWorkerCache({ entry, outdir, dependencies: [dependency] })
  expect(await cachedWorker(manifest)).toBeDefined()
  await Bun.write(dependency, "updated dependencies")
  expect(await cachedWorker(manifest)).toBeUndefined()
}, 15_000)
