import { expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { parse } from "jsonc-parser"
import { cliIt, isolatedEnv } from "../lib/cli-process"

const root = path.resolve(import.meta.dir, "../..")
const flock = pathToFileURL(path.resolve(root, "../core/src/util/flock.ts")).href
const effectFlock = pathToFileURL(path.resolve(root, "../core/src/util/effect-flock.ts")).href
const layerNode = pathToFileURL(path.resolve(root, "../core/src/effect/layer-node.ts")).href
const mcp = pathToFileURL(path.join(root, "src/cli/cmd/mcp.ts")).href
const runtime = pathToFileURL(path.join(root, "src/effect/app-runtime.ts")).href
const effect = pathToFileURL(Bun.resolveSync("effect", root)).href
const jsonc = pathToFileURL(Bun.resolveSync("jsonc-parser", root)).href

cliIt.live(
  "MCP additions coordinate with Effect config-file locks",
  ({ home }) =>
    Effect.gen(function* () {
      const file = path.join(home, ".config/stodex/stodex.jsonc")
      const key = `config-file:${process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file)}`
      yield* Effect.promise(() =>
        Bun.write(file, '{\n // keep comment\n "mcp": { "untouched": { "enabled": false } }\n}'),
      )
      const script = path.join(home, "mcp-lock-interop.ts")
      yield* Effect.promise(() =>
        Bun.write(
          script,
          `
    import { mock } from "bun:test"
    const ready = Promise.withResolvers()
    const release = Promise.withResolvers()
    const locks = await import(${JSON.stringify(flock)})
    const withLock = locks.Flock.withLock
    mock.module(${JSON.stringify(flock)}, () => ({ ...locks, Flock: { ...locks.Flock, withLock: (key, body, options) => withLock(key, body, { ...options, onWait: async (event) => { release.resolve(); await options?.onWait?.(event) } }) } }))
    const { Effect } = await import(${JSON.stringify(effect)})
    const { EffectFlock } = await import(${JSON.stringify(effectFlock)})
    const { LayerNode } = await import(${JSON.stringify(layerNode)})
    const { modify, applyEdits } = await import(${JSON.stringify(jsonc)})
    const { McpAddCommand } = await import(${JSON.stringify(mcp)})
    const { AppRuntime } = await import(${JSON.stringify(runtime)})
    const writing = Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const flock = yield* EffectFlock.Service
      yield* flock.acquire(${JSON.stringify(key)}, ${JSON.stringify(path.join(home, ".local/state/stodex/locks"))})
      const before = yield* Effect.promise(() => Bun.file(${JSON.stringify(file)}).text())
      ready.resolve()
      yield* Effect.promise(() => release.promise)
      yield* Effect.promise(() => Bun.write(${JSON.stringify(file)}, applyEdits(before, modify(before, ["username"], "concurrent-update", {}))))
    })).pipe(Effect.provide(LayerNode.compile(EffectFlock.node))))
    void writing.catch((error) => ready.reject(error))
    try {
      await ready.promise
      await McpAddCommand.handler({ name: "fixture", url: "http://127.0.0.1:1/fixture", "--": [] }).finally(() => release.resolve())
      await writing
    } finally { release.resolve(); await writing; await AppRuntime.dispose() }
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
        fixture: { type: "remote", url: "http://127.0.0.1:1/fixture" },
      })
      expect(parse(saved).username).toBe("concurrent-update")
      expect(saved).toContain("// keep comment")
    }),
  90_000,
)
