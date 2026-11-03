import { expect, test } from "bun:test"
import { chmod, lstat, rename, utimes } from "node:fs/promises"
import { createHash } from "node:crypto"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { buildWorkerCache } from "../../script/worker-build"
import { cachedWorker } from "../../src/cli/tui/worker-cache"
import { launchCommand } from "../../src/cli/session-host-launch"
import { tmpdir } from "../fixture/fixture"

const hostFlags = process.platform === "win32" ? ["--smol"] : []

test("invalid v2 caches stop before unrelated installed files and hits still check every file", async () => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "entry.ts")
  const local = path.join(dir.path, "value.ts")
  const dependency = path.join(dir.path, "node_modules", "fixture", "asset.txt")
  const outdir = path.join(dir.path, "dist")
  await Bun.write(entry, 'import { value } from "./value"; console.log(value)')
  await Bun.write(local, 'export const value = "original"')
  await Bun.write(dependency, "installed asset")
  await buildWorkerCache({ entry, outdir, dependencies: [dependency] })
  const fixture = fileURLToPath(new URL("./fixtures/worker-cache-read-order.ts", import.meta.url))
  const child = Bun.spawn([process.execPath, fixture, path.join(outdir, "cache.json"), local, dependency], {
    stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(10_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  expect({ code, stdout: stdout.trim(), stderr }).toEqual({ code: 0, stdout: "CACHE_READ_ORDER_OK", stderr: "" })
}, 15_000)

test("worker cache verifies the contents of timestamp-drifted inputs, including copied and empty files", async () => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "worker.ts")
  const source = path.join(dir.path, "value.ts")
  const asset = path.join(dir.path, "asset.txt")
  const outdir = path.join(dir.path, "dist")
  const manifest = pathToFileURL(path.join(outdir, "cache.json"))
  const original = 'export const value = "original"'
  await Bun.write(source, original)
  await Bun.write(asset, "")
  await Bun.write(entry, 'import { value } from "./value"; console.log(value)')
  const built = await buildWorkerCache({ entry, outdir, assets: [{ source: asset, target: "asset.txt" }] })
  const expected = path.join(outdir, built.entry)
  const record = (filename: string) => built.files.find(file => path.resolve(outdir, file.path) === filename)
  await utimes(source, 1000, 1000)
  await utimes(asset, 1000, 1000)
  expect(await cachedWorker(manifest)).toBe(expected)
  expect(record(source)).toMatchObject({ role: "input", mode: (await lstat(source)).mode, sha256: createHash("sha256").update(original).digest("hex") })
  expect(record(asset)).toMatchObject({ role: "input", sha256: createHash("sha256").digest("hex") })
  expect(record(expected)?.role).toBe("output")
  expect(record(path.join(outdir, "asset.txt"))?.sha256).toBeUndefined()
  const copy = path.join(dir.path, "new-value.ts")
  await Bun.write(copy, original)
  await chmod(copy, (await lstat(source)).mode & 0o777)
  await rename(copy, source)
  expect(await cachedWorker(manifest)).toBe(expected)
  await Bun.write(source, 'export const value = "modified"')
  await utimes(source, 1000, 1000)
  expect(await cachedWorker(manifest)).toBeUndefined()
  await Bun.write(source, original)
  expect(await cachedWorker(manifest)).toBe(expected)
  await utimes(path.join(outdir, "asset.txt"), 1000, 1000)
  expect(await cachedWorker(manifest)).toBeUndefined()
}, 15_000)

test.each(["replace-input", "touch-output", "read-error"])("worker cache closes real files and rejects %s while checking a drift", async mode => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "worker.ts")
  const outdir = path.join(dir.path, "dist")
  await Bun.write(entry, 'console.log("original")')
  const built = await buildWorkerCache({ entry, outdir })
  await utimes(entry, 1000, 1000)
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixtures/worker-cache-content-race.ts"),
    mode, entry, path.join(outdir, built.entry), path.join(outdir, "cache.json")], {
    stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(10_000),
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "CONTENT_RACE_OK\n", stderr: "" })
}, 15_000)

test("worker cache keeps old manifests and build outputs strict and rejects malformed content evidence", async () => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "worker.ts")
  const outdir = path.join(dir.path, "dist")
  const manifest = pathToFileURL(path.join(outdir, "cache.json"))
  await Bun.write(entry, 'console.log("worker")')
  const built = await buildWorkerCache({ entry, outdir })
  const expected = path.join(outdir, built.entry)
  const legacy = { ...built, version: 1, files: built.files.map(({ path, size, mtimeMs, ctimeMs }) => ({ path, size, mtimeMs, ctimeMs })) }
  await Bun.write(manifest, JSON.stringify(legacy))
  expect(await cachedWorker(manifest)).toBe(expected)
  await utimes(entry, 1000, 1000)
  expect(await cachedWorker(manifest)).toBeUndefined()
  for (const patch of [{ sha256: undefined }, { sha256: "bogus" }, { role: "unknown" }, { mode: 1.5 }]) {
    await Bun.write(manifest, JSON.stringify({ ...built, files: built.files.map(file => file.role === "input" ? { ...file, ...patch } : file) }))
    expect(await cachedWorker(manifest)).toBeUndefined()
  }
  await Bun.write(manifest, JSON.stringify(built))
  const previousMode = (await lstat(entry)).mode & 0o777
  try {
    await chmod(entry, previousMode & ~0o222)
    expect(await cachedWorker(manifest)).toBeUndefined()
  } finally {
    await chmod(entry, previousMode)
  }
  expect(await cachedWorker(manifest)).toBe(expected)
  await utimes(expected, 1000, 1000)
  expect(await cachedWorker(manifest)).toBeUndefined()
  await rename(expected, `${expected}.missing`)
  expect(await cachedWorker(manifest)).toBeUndefined()
}, 15_000)

test("worker cache accepts equivalent entry paths while still rejecting missing records and changed files", async () => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "worker.ts")
  const outdir = path.join(dir.path, "dist")
  const manifest = pathToFileURL(path.join(outdir, "cache.json"))
  await Bun.write(entry, 'console.log("entry-alias")')
  await Bun.sleep(2)
  const built = await buildWorkerCache({ entry, outdir })
  const expected = path.join(outdir, built.entry)
  expect(await cachedWorker(manifest)).toBe(expected)
  await Bun.write(manifest, JSON.stringify({ ...built, entry: `unused/../${built.entry}` }))
  expect(await cachedWorker(manifest)).toBe(expected)
  const aliased = { ...built, files: built.files.map(file => file.path === built.entry ? { ...file, path: `./${file.path}` } : file) }
  await Bun.write(manifest, JSON.stringify(aliased))
  expect(await cachedWorker(manifest)).toBe(expected)
  await Bun.write(manifest, JSON.stringify({ ...built, files: built.files.filter(file => file.path !== built.entry) }))
  expect(await cachedWorker(manifest)).toBeUndefined()
  await Bun.write(manifest, JSON.stringify(aliased))
  await Bun.write(expected, 'console.log("modified entry")')
  expect(await cachedWorker(manifest)).toBeUndefined()
}, 15_000)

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

test("split UI cache preserves external module identity and verifies lazy chunks", async () => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "index.ts")
  const lazy = path.join(dir.path, "lazy.ts")
  const shared = path.join(dir.path, "node_modules", "shared-runtime", "index.js")
  const outdir = path.join(dir.path, "dist", "ink")
  await Bun.write(path.join(dir.path, "node_modules", "shared-runtime", "package.json"), JSON.stringify({ name: "shared-runtime", type: "module", exports: "./index.js" }))
  await Bun.write(shared, "export const identity = {}")
  await Bun.write(lazy, 'export const value = "LAZY_CHUNK"')
  await Bun.write(entry, 'export { identity } from "shared-runtime"; export const load = () => import("./lazy"); export function preservedPublicName() { return process.env.UI_CACHE_RUNTIME_VALUE }')
  const built = await buildWorkerCache({
    entry, outdir, splitting: true,
    external: ["shared-runtime"],
    minify: { syntax: true, whitespace: true, identifiers: false },
  })
  const manifest = pathToFileURL(path.join(outdir, "cache.json"))
  const cached = await cachedWorker(manifest)
  expect(cached).toBe(path.join(outdir, "index.js"))
  expect(built.files.some(file => path.resolve(outdir, file.path) === lazy)).toBe(true)
  expect(built.files.some(file => path.resolve(outdir, file.path) === shared)).toBe(false)
  const chunks = built.files.filter(file => path.dirname(path.resolve(outdir, file.path)) === outdir && file.path.endsWith(".js") && file.path !== built.entry)
  expect(chunks.length).toBeGreaterThan(0)
  const child = Bun.spawn([process.execPath, "-e", `
    const source = await import(${JSON.stringify(pathToFileURL(shared).href)});
    const cached = await import(${JSON.stringify(pathToFileURL(cached!).href)});
    console.log(JSON.stringify({ same: source.identity === cached.identity, lazy: (await cached.load()).value, name: cached.preservedPublicName.name, runtime: cached.preservedPublicName() }));
  `], { env: { ...process.env, UI_CACHE_RUNTIME_VALUE: "runtime-value" }, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(10_000) })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(stdout)).toEqual({ same: true, lazy: "LAZY_CHUNK", name: "preservedPublicName", runtime: "runtime-value" })
  await Bun.file(path.resolve(outdir, chunks[0]!.path)).delete()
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

test("native Session host cache launches without Bun and keeps running builds intact when rebuilt", async () => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "src", "host.ts")
  const source = pathToFileURL(path.join(dir.path, "src", "cli.ts"))
  const outdir = path.join(dir.path, "dist", "session-host")
  const config = path.join(dir.path, "settings.json")
  const nested = path.join(dir.path, "src", "script-worker.ts")
  await Bun.write(config, JSON.stringify({ model: "first" }))
  await Bun.write(path.join(dir.path, ".env"), "STODEX_CACHE_TEST_LOCAL=destination-only\nSTODEX_CACHE_TEST_OVERRIDE=from-file\n")
  await Bun.write(nested, 'postMessage("NESTED_WORKER_OK")')
  await Bun.write(entry, `
    if (process.argv.includes("--child")) {
      console.log("NESTED_HOST_OK")
      process.exit(0)
    }
    const worker = new Worker("./script-worker.ts", { type: "module" })
    const workerResult = await new Promise((resolve, reject) => {
      worker.onmessage = (event) => { worker.terminate(); resolve(event.data) }
      worker.onerror = (error) => reject(new Error(error.message))
    })
    const child = Bun.spawn([process.execPath, "--child"], { stdout: "pipe", stderr: "pipe" })
    const nestedResult = await new Response(child.stdout).text()
    if (await child.exited !== 0) throw new Error(await new Response(child.stderr).text())
    console.log(JSON.stringify({ executable: process.execPath, smol: process.execArgv.includes("--smol"), config: await Bun.file(process.argv[2]).json(), workerResult, nestedResult: nestedResult.trim(), local: process.env.STODEX_CACHE_TEST_LOCAL, override: process.env.STODEX_CACHE_TEST_OVERRIDE }))
    await Bun.stdin.text()
  `)
  const fallback = [process.execPath, "run", ...hostFlags, "--conditions=browser", fileURLToPath(new URL("./cli/session-host-entry.ts", source))]
  const resolve = () => launchCommand({ executable: process.execPath, entrypoint: "test.ts", source })
  const launcher = path.join(dir.path, "launcher.ts")
  const launcherDirectory = path.join(dir.path, "dist", "worker")
  await Bun.write(launcher, `
    import { launchCommand } from ${JSON.stringify(fileURLToPath(new URL("../../src/cli/session-host-launch.ts", import.meta.url)))}
    console.log(JSON.stringify(await launchCommand()))
  `)
  const bundled = await buildWorkerCache({ entry: launcher, outdir: launcherDirectory, define: { STODEX_SOURCE_CLI: JSON.stringify(fileURLToPath(source)) } })
  const bundledCommand = async () => {
    const child = Bun.spawn([process.execPath, path.join(launcherDirectory, bundled.entry)], { stdout: "pipe", stderr: "pipe" })
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    return JSON.parse(stdout)
  }
  expect(await resolve()).toEqual(fallback)
  expect(await bundledCommand()).toEqual(fallback)
  const built = await buildWorkerCache({ entry, workers: [nested], outdir, executable: true })
  const executable = path.resolve(outdir, built.entry)
  expect(await resolve()).toEqual([executable])
  expect(await bundledCommand()).toEqual([executable])
  expect(await launchCommand({ executable, entrypoint: "/$bunfs/root/host.js", source })).toEqual([executable])
  await rename(nested, `${nested}.held`)
  const running = Bun.spawn([executable, config], { cwd: dir.path, env: { ...process.env, STODEX_CACHE_TEST_OVERRIDE: "inherited" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  try {
    const reader = running.stdout.getReader()
    const output = await reader.read()
    if (output.done) throw new Error(await new Response(running.stderr).text())
    expect(output.done).toBe(false)
    expect(JSON.parse(new TextDecoder().decode(output.value))).toEqual({
      executable, smol: process.platform === "win32", config: { model: "first" }, workerResult: "NESTED_WORKER_OK", nestedResult: "NESTED_HOST_OK", local: "destination-only", override: "inherited",
    })
    reader.releaseLock()
    await rename(`${nested}.held`, nested)
    const rebuilt = await buildWorkerCache({ entry, workers: [nested], outdir, executable: true })
    expect(rebuilt.entry).not.toBe(built.entry)
    expect(await Bun.file(executable).exists()).toBe(true)
    expect(running.exitCode).toBeNull()
    expect(await resolve()).toEqual([path.resolve(outdir, rebuilt.entry)])
    await Bun.write(config, JSON.stringify({ model: "second" }))
    expect(await resolve()).toEqual([path.resolve(outdir, rebuilt.entry)])
    await Bun.write(nested, 'postMessage("NESTED_WORKER_CHANGED")')
    expect(await resolve()).toEqual(fallback)
    expect(await bundledCommand()).toEqual(fallback)
  } finally {
    running.stdin.end()
    await running.exited
  }
}, 60_000)

test("a bundled TUI worker falls back to the dedicated host source when the host cache is missing", async () => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "worker.ts")
  const source = path.join(dir.path, "src", "cli.ts")
  const outdir = path.join(dir.path, "dist", "worker")
  await Bun.write(entry, `
    import { launchCommand } from ${JSON.stringify(fileURLToPath(new URL("../../src/cli/session-host-launch.ts", import.meta.url)))}
    console.log(JSON.stringify(await launchCommand()))
  `)
  const built = await buildWorkerCache({ entry, outdir, define: { STODEX_SOURCE_CLI: JSON.stringify(source) } })
  const child = Bun.spawn([process.execPath, path.join(outdir, built.entry)], { stdout: "pipe", stderr: "pipe" })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(stdout)).toEqual([process.execPath, "run", ...hostFlags, "--conditions=browser", path.join(dir.path, "src", "cli", "session-host-entry.ts")])
})

test.each([["JavaScript", false], ["native", true]] as const)("CodeMode %s worker runs outside the source directory", async (_label, executable) => {
  await using dir = await tmpdir()
  const entry = path.join(dir.path, "host.ts")
  const outdir = path.join(dir.path, "dist")
  await Bun.write(entry, `
    import { Effect, Schema } from ${JSON.stringify(fileURLToPath(import.meta.resolve("effect")))}
    import { CodeMode, Tool } from ${JSON.stringify(fileURLToPath(new URL("../../../codemode/src/index.ts", import.meta.url)))}
    const runtime = CodeMode.make({ tools: { echo: Tool.make({
      description: "Echo", input: Schema.Struct({ value: Schema.String }), output: Schema.String,
      run: (input) => Effect.succeed(input.value),
    }) } })
    const result = await Effect.runPromise(runtime.execute('return await tools.echo({ value: "embedded worker" })'))
    const timeout = await Effect.runPromise(CodeMode.execute({
      code: 'return /^(a+)+$/.test("a".repeat(28)+"!")', limits: { timeoutMs: 20 },
    }))
    console.log(JSON.stringify({ result, timeout }))
  `)
  const options = {
    entry,
    workers: [fileURLToPath(new URL("../../../codemode/src/interpreter/program-worker.ts", import.meta.url))],
    outdir,
    executable,
    define: executable ? { STODEX_CODEMODE_WORKER_PATH: JSON.stringify("./program-worker.ts") } : undefined,
  }
  // Bun's compiler caches inputs across builds; a fresh compiler process matches the CLI build boundary.
  const compiler = Bun.spawn([process.execPath, "-e", `
    import { buildWorkerCache } from ${JSON.stringify(fileURLToPath(new URL("../../script/worker-build.ts", import.meta.url)))}
    console.log(JSON.stringify(await buildWorkerCache(${JSON.stringify(options)})))
  `], {
    stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(45_000),
  })
  const [buildCode, buildOutput, buildError] = await Promise.all([
    compiler.exited, new Response(compiler.stdout).text(), new Response(compiler.stderr).text(),
  ])
  expect({ code: buildCode, stderr: buildError }).toEqual({ code: 0, stderr: "" })
  const built = JSON.parse(buildOutput)
  const target = path.join(outdir, built.entry)
  const child = Bun.spawn(executable ? [target] : [process.execPath, target], {
    cwd: dir.path, stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(15_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ])
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
  expect(JSON.parse(stdout)).toEqual({
    result: { ok: true, value: "embedded worker", toolCalls: [{ name: "echo" }] },
    timeout: { ok: false, error: { kind: "TimeoutExceeded", message: "Execution timed out after 20ms." }, toolCalls: [] },
  })
}, 60_000)
