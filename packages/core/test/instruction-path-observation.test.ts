import { expect } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { Config } from "@stodex-ai/core/config"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Global } from "@stodex-ai/core/global"
import { InstructionContext } from "@stodex-ai/core/instruction-context"
import { AbsolutePath } from "@stodex-ai/core/schema"
import { location } from "./fixture/location"
import { tmpdir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(FSUtil.node))

it.live("overlaps instruction readers within one observation and still waits for every real read", () =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(Effect.flatMap((tmp) => Effect.gen(function* () {
    const filesystem = yield* FSUtil.Service
    const project = path.join(tmp.path, "project")
    const directory = path.join(project, "nested")
    const global = path.join(tmp.path, "global")
    const memory = path.join(tmp.path, "memory")
    const state = { reads: 0, instructions: ["configured.md"] }
    yield* Effect.promise(async () => {
      await fs.mkdir(directory, { recursive: true })
      await Bun.write(path.join(global, "STODEX.md"), "global")
      await Bun.write(path.join(project, "STODEX.md"), "project")
      await Bun.write(path.join(directory, "STODEX.md"), "nested")
      await Bun.write(path.join(project, "CLAUDE.md"), "Root @nested/included.md")
      await Bun.write(path.join(directory, "included.md"), "Included")
      await Bun.write(path.join(directory, "CLAUDE.md"), "Nested")
      await Bun.write(path.join(project, "configured.md"), "Configured")
      await Bun.write(path.join(memory, "MEMORY.md"), "Memory")
    })
    const gates = yield* Effect.all(["ambient", "claude", "configured", "memory"].map((name) =>
      Effect.gen(function* () {
        return { name, entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      })))
    const gate = (name: string) => Effect.gen(function* () {
      const current = gates.find((entry) => entry.name === name)!
      yield* Deferred.succeed(current.entered, undefined)
      yield* Deferred.await(current.release)
    })
    const completed = yield* Deferred.make<void>()
    const counts = new Map<string, number>()
    const input = {
      fs: {
        ...filesystem,
        up: (options: Parameters<FSUtil.Interface["up"]>[0]) =>
          gate("ambient").pipe(Effect.andThen(filesystem.up(options))),
        exists: (filename: string) => filename === path.join(project, "CLAUDE.md")
          ? gate("claude").pipe(Effect.andThen(filesystem.exists(filename)))
          : filesystem.exists(filename),
        globUp: (pattern: string, start: string, stop?: string) =>
          gate("configured").pipe(Effect.andThen(filesystem.globUp(pattern, start, stop))),
        resolve: (filename: string) => Effect.gen(function* () {
          counts.set(filename, (counts.get(filename) ?? 0) + 1)
          if (filename === path.join(memory, "MEMORY.md")) yield* gate("memory")
          return yield* filesystem.resolve(filename)
        }),
      },
      global: Global.make({ home: global, config: global }),
      config: Config.Service.of({ entries: () => Effect.sync(() => {
        state.reads++
        return [new Config.Document({
          type: "document",
          path: AbsolutePath.make(path.join(global, "stodex.json")),
          info: new Config.Info({ instructions: state.instructions, autoMemoryDirectory: memory }),
        })]
      }) }),
      location: location({ directory: AbsolutePath.make(directory) }, { projectDirectory: AbsolutePath.make(project) }),
    }
    const running = yield* InstructionContext.resolvePaths(input).pipe(
      Effect.tap(() => Deferred.succeed(completed, undefined)),
      Effect.forkScoped,
    )
    yield* Effect.all(gates.map((entry) => Deferred.await(entry.entered)), { concurrency: "unbounded" }).pipe(
      Effect.timeout("3 seconds"),
    )
    expect(yield* Deferred.isDone(completed)).toBe(false)
    yield* Effect.forEach(gates.slice(1).toReversed(), (entry) => Deferred.succeed(entry.release, undefined))
    expect(yield* Deferred.isDone(completed)).toBe(false)
    yield* Deferred.succeed(gates[0].release, undefined)
    const result = yield* Fiber.join(running)
    expect(result.paths).toEqual([
      path.join(global, "STODEX.md"),
      path.join(directory, "STODEX.md"),
      path.join(project, "STODEX.md"),
      path.join(memory, "MEMORY.md"),
    ])
    expect(Array.isArray(result.claude) ? result.claude.map((file) => file.content) : result.claude)
      .toEqual(["Root @nested/included.md", "Included", "Nested"])
    expect(result.configuredPaths).toEqual([path.join(project, "configured.md")])
    expect(counts.get(directory)).toBe(1)
    expect(counts.get(project)).toBe(1)
    expect(state.reads).toBe(1)

    yield* Effect.promise(async () => {
      await fs.rm(path.join(directory, "STODEX.md"))
      await Bun.write(path.join(directory, "CLAUDE.local.md"), "New local")
      await Bun.write(path.join(project, "changed.md"), "New configured")
    })
    state.instructions = ["changed.md"]
    const changed = yield* InstructionContext.resolvePaths(input)
    expect(changed.paths).not.toContain(path.join(directory, "STODEX.md"))
    expect(Array.isArray(changed.claude) ? changed.claude.map((file) => file.content) : changed.claude)
      .toEqual(["Root @nested/included.md", "Included", "Nested", "New local"])
    expect(changed.configuredPaths).toEqual([path.join(project, "changed.md")])
    expect(counts.get(directory)).toBe(2)
    expect(counts.get(project)).toBe(2)
    expect(state.reads).toBe(2)
  }))),
)

it.live("resolves a shared project and current directory once per observation", () =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(Effect.flatMap((tmp) => Effect.gen(function* () {
    const filesystem = yield* FSUtil.Service
    const counts = new Map<string, number>()
    const input = {
      fs: { ...filesystem, resolve: (filename: string) => Effect.gen(function* () {
        counts.set(filename, (counts.get(filename) ?? 0) + 1)
        return yield* filesystem.resolve(filename)
      }) },
      global: Global.make({ home: path.join(tmp.path, "home"), config: path.join(tmp.path, "global") }),
      config: Config.Service.of({ entries: () => Effect.succeed([]) }),
      location: location({ directory: AbsolutePath.make(tmp.path) }),
    }
    yield* InstructionContext.resolvePaths(input)
    expect(counts.get(tmp.path)).toBe(1)
    yield* InstructionContext.resolvePaths(input)
    expect(counts.get(tmp.path)).toBe(2)
  }))),
)
