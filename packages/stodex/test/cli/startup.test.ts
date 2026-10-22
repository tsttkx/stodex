import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir } from "../fixture/fixture"

test("compiled entry preserves arguments without relaunching as source", async () => {
  await using temp = await tmpdir()
  const executable = path.join(temp.path, process.platform === "win32" ? "stodex.exe" : "stodex")
  const built = await Bun.build({
    entrypoints: [path.resolve(import.meta.dir, "../../src/index.ts")],
    compile: { outfile: executable, execArgv: ["--smol", "--user-agent=stodex/test", "--use-system-ca", "--"] },
    plugins: [{
      name: "observe-entry-boundary",
      setup(build) {
        build.onLoad({ filter: /[\\/]src[\\/]cli\.ts$/ }, () => ({
          loader: "ts",
          contents: 'console.log(JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }))',
        }))
      },
    }],
  })
  expect(built.success).toBe(true)
  for (const mode of [undefined, "production"]) {
    const child = Bun.spawn([executable, "serve", "--help"], {
      cwd: temp.path,
      env: { ...process.env, NODE_ENV: mode, BUN_RUNTIME_TRANSPILER_CACHE_PATH: undefined },
      stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(10_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(JSON.parse(stdout)).toEqual({ pid: child.pid, args: ["serve", "--help"] })
  }
}, 30_000)

test.each(["--version", "-v"])("%s returns without loading CLI or configuration services", async (flag) => {
  const child = Bun.spawn({
    cmd: [process.execPath, "-e", `
      process.argv = [process.execPath, "./src/index.ts", ${JSON.stringify(flag)}]
      await import("./src/index.ts")
      const loaded = Object.keys(require.cache).map(file => file.replaceAll("\\\\", "/"))
      const unexpected = loaded.filter(file => /packages\\/(?:tui\\/|stodex\\/src\\/(?:cli|config))/.test(file))
      if (unexpected.length) throw new Error(unexpected.join("\\n"))
      process.stdout.write("VERSION_FAST_PATH_OK\\n")
    `],
    cwd: path.resolve(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(10_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(stderr || stdout)
  expect(stdout).toBe("local\nVERSION_FAST_PATH_OK\n")
})

test.each([undefined, "production", "development"])(
  "source entry renders real JSX with %s mode and a missing UI cache",
  async (mode) => {
    await using temp = await tmpdir()
    const preload = path.join(temp.path, "startup-preload.ts")
    const fixture = pathToFileURL(path.resolve(import.meta.dir, "../../../tui/test/fixtures/idle-render-memory.tsx")).href
    const missing = pathToFileURL(path.join(temp.path, "missing-cache.json")).href
    await Bun.write(preload, [
      'import { plugin } from "bun";',
      'await plugin({ name: "startup-render-boundary", setup(build) {',
      'build.onLoad({ filter: /[\\\\/]stodex[\\\\/]src[\\\\/]cli\\.ts$/ }, () => ({',
      'loader: "ts", contents: ' + JSON.stringify("await import(" + JSON.stringify(fixture) + ")"),
      '}));',
      'build.onLoad({ filter: /[\\\\/]cli[\\\\/]tui[\\\\/]layer\\.ts$/ }, async (args) => ({',
      'loader: "ts", contents: (await Bun.file(args.path).text()).replace(',
      JSON.stringify('new URL("../../../../tui/dist/ink/cache.json", import.meta.url)') + ',',
      JSON.stringify("new URL(" + JSON.stringify(missing) + ")") + '),',
      '}));',
      '}});',
    ].join("\n"))
    const child = Bun.spawn([process.execPath, "--preload", preload, "src/index.ts"], {
      cwd: path.resolve(import.meta.dir, "../.."),
      env: {
        ...process.env,
        NODE_ENV: mode,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: undefined,
        STODEX_CONFIG_DIR: temp.path,
        STODEX_MEMORY_PRELOAD: "1",
        STODEX_MEMORY_RENDERS: "5",
        STODEX_MEMORY_SNAPSHOT: undefined,
      },
      stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(30_000),
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    const result = JSON.parse(stdout.slice(stdout.indexOf('{"env":')))
    expect(result.env).toBe(mode ?? "production")
    expect(result.samples).toHaveLength(4)
    if (mode !== "development")
      expect(result.samples.map((sample: { measures: number }) => sample.measures)).toEqual([0, 0, 0, 0])
  }, 45_000,
)
