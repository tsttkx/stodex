import { expect, test } from "bun:test"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { tmpdir } from "../fixture/fixture"

test("starting the Session server leaves legacy execution and optional integrations unloaded", async () => {
  const child = Bun.spawn({
    cmd: [process.execPath, "--conditions=browser", "-e", `
      const { Server } = await import("./src/server/server.ts")
      const server = await Server.listen({ hostname: "127.0.0.1", port: 0, preferDefaultPort: false })
      const loaded = Object.keys(require.cache).map(file => file.replaceAll("\\\\", "/"))
      const optionalIO = loaded.filter(file => /node_modules\\/(?:cross-spawn|mime-types|@parcel\\/watcher)\\//.test(file))
      if (optionalIO.length) throw new Error("Eager optional I/O: " + optionalIO.join("\\n"))
      const utilityIndex = loaded.filter(file => /node_modules\\/remeda\\/dist\\/index\\.(?:c?js)$/.test(file))
      if (utilityIndex.length) throw new Error("Eager full Remeda module: " + utilityIndex.join("\\n"))
      const unexpected = loaded.filter(file => /node_modules\\/(?:gitlab-ai-provider|openai|@anthropic-ai\\/sdk|@npmcli\\/config|npm-package-arg|hosted-git-info|semver|bonjour-service|gray-matter|js-yaml)\\//.test(file) || /@modelcontextprotocol\\/sdk\\/dist\\/[^/]+\\/client\\/(?:index|stdio|sse|streamableHttp|auth)\\.js$/.test(file))
      if (unexpected.length) throw new Error(unexpected.join("\\n"))
      const legacy = loaded.filter(file => /stodex\\/src\\/(?:provider\\/provider|session\\/(?:prompt|processor|llm|compaction)|tool\\/(?:registry|coordinator-reactor))-runtime\\.ts$/.test(file))
      if (legacy.length) throw new Error("Eager legacy execution: " + legacy.join("\\n"))
      const location = loaded.filter(file => /core\\/src\\/(?:location-services|tool\\/builtins)\\.ts$/.test(file))
      if (location.length) throw new Error("Eager project service graph: " + location.join("\\n"))
      await server.stop(true)
      process.stdout.write("SERVER_IMPORT_BOUNDARY_OK\\n")
      process.exit(0)
    `],
    cwd: path.resolve(import.meta.dir, "../.."),
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(30_000),
  })
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  if (code !== 0) throw new Error(stderr || stdout)
  expect(stdout).toContain("SERVER_IMPORT_BOUNDARY_OK")
}, 35_000)

test("compiled entry preserves arguments and uses the dedicated Session host entry", async () => {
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
          contents: 'console.log(JSON.stringify({ entry: "cli", pid: process.pid, args: process.argv.slice(2) }))',
        }))
        build.onLoad({ filter: /[\\/]src[\\/]cli[\\/]session-host\.ts$/ }, () => ({
          loader: "ts",
          contents: `export const SessionHost = { async run(input) {
            console.log(JSON.stringify({ entry: "session-host", pid: process.pid, args: process.argv.slice(2), input,
              environment: { AGENT: process.env.AGENT, STODEX: process.env.STODEX, STODEX_PID: process.env.STODEX_PID } }));
          }};`,
        }))
      },
    }],
  })
  expect(built.success).toBe(true)
  for (const mode of [undefined, "production"]) {
    for (const scenario of [
      { args: ["serve", "--help"], entry: "cli" },
      { args: ["session-host", "--session", "ses_startup", "--directory", temp.path, "--host-id", "host-startup"], entry: "session-host" },
      ...["--pure", "--print-logs=false", "--log-level=DEBUG", "--no-pure", "--no-print-logs", "--logLevel=DEBUG", "-h"].map((flag) => ({
        args: ["session-host", flag], entry: "cli",
      })),
    ]) {
      const child = Bun.spawn([executable, ...scenario.args], {
        cwd: temp.path,
        env: { ...process.env, NODE_ENV: mode, BUN_RUNTIME_TRANSPILER_CACHE_PATH: undefined },
        stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(10_000),
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ])
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
      expect(JSON.parse(stdout)).toEqual(scenario.entry === "session-host" ? {
        entry: "session-host", pid: child.pid, args: scenario.args,
        input: { sessionID: "ses_startup", directory: temp.path, hostID: "host-startup" },
        environment: { AGENT: "1", STODEX: "1", STODEX_PID: String(child.pid) },
      } : { entry: "cli", pid: child.pid, args: scenario.args })
    }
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
      'import { readFileSync } from "node:fs";',
      'await plugin({ name: "startup-render-boundary", setup(build) {',
      'build.onLoad({ filter: /[\\\\/]stodex[\\\\/]src[\\\\/]cli\\.ts$/ }, () => ({',
      'loader: "ts", contents: ' + JSON.stringify("await import(" + JSON.stringify(fixture) + ")"),
      '}));',
      // Async runtime onLoad deadlocks when this replacement dynamically imports the UI.
      'build.onLoad({ filter: /[\\\\/]cli[\\\\/]tui[\\\\/]preload\\.ts$/ }, args => {',
      'const source = readFileSync(args.path, "utf8");',
      'const needle = ' + JSON.stringify('new URL("../../../../tui/dist/ink/cache.json", import.meta.url)') + ';',
      'if (source.split(needle).length !== 2) throw new Error("Missing UI cache probe did not bind");',
      'return { loader: "ts", contents: source.replace(needle, ' + JSON.stringify("new URL(" + JSON.stringify(missing) + ")") + ') };',
      '});',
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
