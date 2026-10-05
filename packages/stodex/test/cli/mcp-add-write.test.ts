import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { parse } from "jsonc-parser"
import { cliIt, isolatedEnv } from "../lib/cli-process"

const root = path.resolve(import.meta.dir, "../..")
const filesystem = pathToFileURL(path.join(root, "src/util/filesystem.ts")).href
const flock = pathToFileURL(path.resolve(root, "../core/src/util/flock.ts")).href
const mcp = pathToFileURL(path.join(root, "src/cli/cmd/mcp.ts")).href
const runtime = pathToFileURL(path.join(root, "src/effect/app-runtime.ts")).href

cliIt.live(
  "MCP config writes preserve both concurrent server additions",
  ({ home }) =>
    Effect.gen(function* () {
      const file = path.join(home, ".config/stodex/stodex.jsonc")
      yield* Effect.promise(() =>
        Bun.write(file, '{\n // keep comment\n "mcp": { "untouched": { "enabled": false } }\n}'),
      )
      const script = path.join(home, "mcp-race.ts")
      yield* Effect.promise(() =>
        Bun.write(
          script,
          `
    import { mock } from "bun:test"
    const original = await import(${JSON.stringify(filesystem)})
    const readText = original.readText
    const gate = Promise.withResolvers()
    let reads = 0
    const read = async (file) => {
      const text = await readText(file)
      if (file === ${JSON.stringify(file)}) {
        if (++reads === 2) gate.resolve()
        await gate.promise
      }
      return text
    }
    mock.module(${JSON.stringify(filesystem)}, () => ({ ...original, readText: read, Filesystem: { ...original.Filesystem, readText: read } }))
    const locks = await import(${JSON.stringify(flock)})
    const withLock = locks.Flock.withLock
    mock.module(${JSON.stringify(flock)}, () => ({ ...locks, Flock: { ...locks.Flock, withLock: (key, body, options) => withLock(key, body, { ...options, onWait: async (event) => { gate.resolve(); await options?.onWait?.(event) } }) } }))
    const { McpAddCommand } = await import(${JSON.stringify(mcp)})
    const { AppRuntime } = await import(${JSON.stringify(runtime)})
    try {
      await Promise.all(["first", "second"].map((name) => McpAddCommand.handler({ name, url: "http://127.0.0.1:1/" + name, "--": [] })))
    } finally { gate.resolve(); await AppRuntime.dispose() }
  `,
        ),
      )
      const config = yield* Effect.promise(() => Bun.file(path.join(home, "stodex.json")).text())
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.spawn({
            cmd: [process.execPath, "run", "--conditions=browser", script],
            cwd: home,
            env: { ...process.env, ...isolatedEnv(home, config) },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          }),
        ),
        (child) => Effect.sync(() => child.kill()),
      )
      const output = yield* Effect.promise(() =>
        Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
      ).pipe(Effect.timeout("60 seconds"))
      expect(output[0], output[1] + output[2]).toBe(0)
      const saved = yield* Effect.promise(() => Bun.file(file).text())
      expect(parse(saved).mcp).toEqual({
        untouched: { enabled: false },
        first: { type: "remote", url: "http://127.0.0.1:1/first" },
        second: { type: "remote", url: "http://127.0.0.1:1/second" },
      })
      expect(saved).toContain("// keep comment")
    }),
  90_000,
)
