import { expect } from "bun:test"
import path from "node:path"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { FileSystemSearch } from "@stodex-ai/core/filesystem/search"
import { FSUtil } from "@stodex-ai/core/fs-util"
import { Location } from "@stodex-ai/core/location"
import { Ripgrep } from "@stodex-ai/core/ripgrep"
import { AbsolutePath, RelativePath } from "@stodex-ai/core/schema"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([FSUtil.node, Ripgrep.node])))

it.live("find starts one complete Location index on demand and cancelling a caller preserves other queries", () =>
  Effect.gen(function* () {
    const temp = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (temp) => Effect.promise(() => temp[Symbol.asyncDispose]()),
    )
    const fs = yield* FSUtil.Service
    const ripgrep = yield* Ripgrep.Service
    const started = yield* Deferred.make<void>()
    const gate = yield* Deferred.make<void>()
    const settled = yield* Deferred.make<void>()
    const calls = { find: 0 }
    yield* fs.makeDirectory(path.join(temp.path, "src/deep"), { recursive: true })
    yield* fs.writeFileString(path.join(temp.path, "src/alpha.ts"), "needle alpha\n")
    yield* Effect.gen(function* () {
      const search = yield* FileSystemSearch.Service
      yield* Effect.yieldNow
      expect(calls.find).toBe(0)
      expect((yield* search.glob({ pattern: "**/*.ts" })).map((entry) => entry.path)).toEqual([
        RelativePath.make(path.join("src", "alpha.ts")),
      ])
      expect((yield* search.grep({ pattern: "needle" })).map((match) => match.entry.path)).toEqual([
        RelativePath.make(path.join("src", "alpha.ts")),
      ])
      expect(calls.find).toBe(0)
      // Files added after service acquisition must enter the first real index.
      yield* fs.writeFileString(path.join(temp.path, "src/deep/beta.ts"), "needle beta\n")
      const first = yield* search.find({ query: "beta", type: "file" }).pipe(Effect.forkScoped)
      yield* Deferred.await(started)
      const queried = yield* Deferred.make<void>()
      const second = yield* search.find({ query: "beta", type: "file" }).pipe(
        Effect.tap(() => Deferred.succeed(queried, undefined)),
        Effect.forkScoped,
      )
      yield* Effect.yieldNow
      expect(calls.find).toBe(1)
      expect(yield* Deferred.isDone(queried)).toBe(false)
      yield* Fiber.interrupt(first)
      expect(yield* Deferred.isDone(settled)).toBe(false)
      yield* Deferred.succeed(gate, undefined)
      expect(yield* Fiber.join(second)).toEqual([{ path: RelativePath.make("src/deep/beta.ts"), type: "file" }])
      expect(yield* search.find({ query: "deep", type: "directory" })).toEqual([
        { path: RelativePath.make(`src/deep${path.sep}`), type: "directory" },
      ])
      expect((yield* search.find({ query: "src", limit: 1 })).length).toBe(1)
      expect(calls.find).toBe(1)
    }).pipe(
      Effect.provide(
        FileSystemSearch.ripgrepLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(temp.path) })),
              Layer.succeed(Ripgrep.Service, {
                ...ripgrep,
                find: (input) =>
                  Effect.gen(function* () {
                    calls.find++
                    const entries = yield* ripgrep.find(input)
                    yield* Deferred.succeed(started, undefined)
                    yield* Deferred.await(gate)
                    return entries
                  }).pipe(Effect.ensuring(Deferred.succeed(settled, undefined))),
              }),
            ),
          ),
        ),
      ),
      Effect.scoped,
    )
    expect(yield* Deferred.isDone(settled)).toBe(true)
  }).pipe(Effect.timeout("10 seconds")),
)

it.live("closing a Location cancels its pending index and a new Location scope builds fresh results", () =>
  Effect.gen(function* () {
    const temp = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (temp) => Effect.promise(() => temp[Symbol.asyncDispose]()),
    )
    const fs = yield* FSUtil.Service
    const ripgrep = yield* Ripgrep.Service
    const started = yield* Deferred.make<void>()
    const gate = yield* Deferred.make<void>()
    const resumed = yield* Deferred.make<void>()
    const settled = yield* Deferred.make<void>()
    const calls = { find: 0 }
    yield* fs.writeFileString(path.join(temp.path, "before.ts"), "before\n")
    const searchLayer = FileSystemSearch.ripgrepLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(Location.Service, location({ directory: AbsolutePath.make(temp.path) })),
          Layer.succeed(Ripgrep.Service, {
            ...ripgrep,
            find: (input) =>
              Effect.gen(function* () {
                calls.find++
                const entries = yield* ripgrep.find(input)
                if (calls.find === 1) {
                  yield* Deferred.succeed(started, undefined)
                  yield* Deferred.await(gate)
                  yield* Deferred.succeed(resumed, undefined)
                }
                return entries
              }).pipe(Effect.ensuring(Deferred.succeed(settled, undefined))),
          }),
        ),
      ),
    )
    yield* Effect.gen(function* () {
      const search = yield* FileSystemSearch.Service
      yield* search.find({ query: "before" }).pipe(Effect.forkScoped)
      yield* Deferred.await(started)
    }).pipe(Effect.provide(searchLayer), Effect.scoped)
    expect(yield* Deferred.isDone(settled)).toBe(true)
    expect(yield* Deferred.isDone(resumed)).toBe(false)
    yield* Deferred.succeed(gate, undefined)
    yield* fs.remove(path.join(temp.path, "before.ts"))
    yield* fs.writeFileString(path.join(temp.path, "after.ts"), "after\n")
    const results = yield* Effect.gen(function* () {
      const search = yield* FileSystemSearch.Service
      return {
        before: yield* search.find({ query: "before", type: "file" }),
        after: yield* search.find({ query: "after", type: "file" }),
      }
    }).pipe(Effect.provide(searchLayer), Effect.scoped)
    expect(results).toEqual({ before: [], after: [{ path: RelativePath.make("after.ts"), type: "file" }] })
    expect(calls.find).toBe(2)
    expect(yield* Deferred.isDone(resumed)).toBe(false)
  }).pipe(Effect.timeout("10 seconds")),
)
