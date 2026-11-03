import { expect, test } from "bun:test"
import { Context, Deferred, Effect, Fiber, Layer } from "effect"
import path from "node:path"
import { LocationServiceMap } from "../src/location-service-map"
import { Location } from "../src/location"
import { AbsolutePath } from "../src/schema"
import { WorkspaceV2 } from "../src/workspace"
import { SessionExecution } from "../src/session/execution"
import { Database } from "../src/database/database"
import { Global } from "../src/global"
import { makeLocationNode } from "../src/effect/app-node"
import { tmpdir } from "./fixture/tmpdir"
import type { HostServices } from "../src/location-services"

class Value extends Context.Service<Value, { id: number; location: Location.Ref }>()("test/LocationMapValue") {}
class ExecutionOwner extends Context.Service<ExecutionOwner, SessionExecution.Interface>()(
  "test/LocationExecutionOwner",
) {}

const directory = AbsolutePath.make(process.platform === "win32" ? "D:\\startup-project" : "/startup-project")

test("host adapters bind before the first location and share its initialization and invalidation", async () => {
  await using first = await tmpdir()
  await using second = await tmpdir()
  const { buildLocationServiceMap } = await import("../src/location-services")
  let initialized = 0
  await Effect.runPromise(
    Effect.gen(function* () {
      const binding = yield* Deferred.make<HostServices>()
      const layer = buildLocationServiceMap(
        [
          [Database.node, Database.layerFromPath(":memory:")],
          [
            Global.node,
            Global.layerWith({ data: first.path, state: first.path, config: path.join(first.path, "config") }),
          ],
        ],
        [],
        Deferred.await(binding),
      )
      yield* Effect.gen(function* () {
        const locations = yield* LocationServiceMap.Service
        const get = (directory: string) =>
          Effect.serviceOption(Value).pipe(
            Effect.provide(locations.get({ directory: AbsolutePath.make(directory) })),
            Effect.scoped,
          )
        const opening = yield* Effect.all([get(first.path), get(first.path)], { concurrency: "unbounded" }).pipe(
          Effect.forkChild,
        )
        expect(initialized).toBe(0)
        yield* Deferred.succeed(binding, {
          replacements: [],
          extras: [
            makeLocationNode({
              service: Value,
              layer: Layer.effect(
                Value,
                Effect.gen(function* () {
                  const location = yield* Location.Service
                  return { id: ++initialized, location }
                }),
              ),
              deps: [Location.node],
            }),
          ],
        })
        const values = yield* Fiber.join(opening)
        expect(values[0]._tag).toBe("Some")
        expect(values[0]).toEqual(values[1])
        expect(initialized).toBe(1)
        const other = yield* get(second.path)
        expect(initialized).toBe(2)
        yield* locations.invalidate({ directory: AbsolutePath.make(first.path) })
        expect(yield* get(first.path)).not.toEqual(values[0])
        expect(yield* get(second.path)).toEqual(other)
        expect(initialized).toBe(3)
      }).pipe(Effect.provide(layer))
    }).pipe(Effect.scoped),
  )
}, 30_000)

test("standalone location maps bind one execution owner shared by different directories", async () => {
  await using first = await tmpdir()
  await using second = await tmpdir()
  const { buildLocationServiceMap } = await import("../src/location-services")
  const layer = buildLocationServiceMap(
    [
      [Database.node, Database.layerFromPath(":memory:")],
      [Global.node, Global.layerWith({ data: first.path, state: first.path, config: path.join(first.path, "config") })],
    ],
    [
      makeLocationNode({
        service: ExecutionOwner,
        layer: Layer.effect(ExecutionOwner, SessionExecution.Service),
        deps: [SessionExecution.node],
      }),
    ],
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const locations = yield* LocationServiceMap.Service
      const owners = yield* Effect.forEach([first.path, second.path], (directory) =>
        Effect.serviceOption(ExecutionOwner).pipe(
          Effect.provide(locations.get({ directory: AbsolutePath.make(directory) })),
        ),
      )
      expect(owners[0]._tag).toBe("Some")
      expect(owners[1]._tag).toBe("Some")
      if (owners[0]._tag === "Some" && owners[1]._tag === "Some") expect(owners[0].value).toBe(owners[1].value)
    }).pipe(Effect.scoped, Effect.provide(layer)),
  )
}, 30_000)

test("fresh location refs share initialization across concurrent layer and context lookups", async () => {
  let initialized = 0
  let released = 0
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const locations = yield* LocationServiceMap.make((location) =>
          Layer.effect(
            Value,
            Effect.acquireRelease(
              Effect.sync(() => ({ id: ++initialized, location })),
              () =>
                Effect.sync(() => {
                  released++
                }),
            ),
          ),
        )
        const values = yield* Effect.all(
          [
            Value.pipe(Effect.provide(locations.get(Location.Ref.make({ directory })))),
            Value.pipe(Effect.provide(locations.get({ directory, workspaceID: undefined }))),
            locations.contextEffect({ directory }).pipe(Effect.map((context) => Context.get(context, Value))),
          ],
          { concurrency: "unbounded" },
        )
        expect(initialized).toBe(1)
        expect(values[0]).toBe(values[1])
        expect(values[0]).toBe(values[2])
      }),
    ),
  )
  expect(released).toBe(1)
})

test("location caching keeps directories and explicit workspaces isolated", async () => {
  let initialized = 0
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const locations = yield* LocationServiceMap.make((location) =>
          Layer.effect(
            Value,
            Effect.sync(() => ({ id: ++initialized, location })),
          ),
        )
        const refs = [
          { directory },
          { directory: AbsolutePath.make(`${directory}-other`) },
          { directory, workspaceID: WorkspaceV2.ID.make("wrk_first") },
          { directory, workspaceID: WorkspaceV2.ID.make("wrk_second") },
        ]
        const values = yield* Effect.forEach(refs, (ref) => Value.pipe(Effect.provide(locations.get(ref))))
        expect(new Set(values.map((value) => value.id)).size).toBe(4)
        for (const [index, ref] of refs.entries()) {
          const value = yield* Value.pipe(Effect.provide(locations.get({ ...ref })))
          expect(value).toBe(values[index])
        }
        expect(initialized).toBe(4)
      }),
    ),
  )
})

test("equivalent native and HTTP directory paths initialize once and invalidate together", async () => {
  let initialized = 0
  let released = 0
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const locations = yield* LocationServiceMap.make((location) =>
          Layer.effect(
            Value,
            Effect.acquireRelease(
              Effect.sync(() => ({ id: ++initialized, location })),
              () =>
                Effect.sync(() => {
                  released++
                }),
            ),
          ),
        )
        const http = { directory: AbsolutePath.make(directory.replaceAll("\\", "/")) }
        const dotted = { directory: AbsolutePath.make(`${directory}${path.sep}.${path.sep}`) }
        const values = yield* Effect.scoped(
          Effect.all(
            [
              Value.pipe(Effect.provide(locations.get(http))),
              Value.pipe(Effect.provide(locations.get(dotted))),
              locations.contextEffect({ directory }).pipe(Effect.map((context) => Context.get(context, Value))),
            ],
            { concurrency: "unbounded" },
          ),
        )
        expect(initialized).toBe(1)
        expect(values[0]).toBe(values[1])
        expect(values[0]).toBe(values[2])
        expect(values[0].location.directory).toBe(directory)
        yield* locations.invalidate(dotted)
        const next = yield* Value.pipe(Effect.provide(locations.get(http)))
        expect(next.id).toBe(2)
      }),
    ),
  )
  expect(released).toBe(2)
})

test("invalidation with a fresh ref rebuilds only that location and releases resources", async () => {
  let initialized = 0
  let released = 0
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const locations = yield* LocationServiceMap.make((location) =>
          Layer.effect(
            Value,
            Effect.acquireRelease(
              Effect.sync(() => ({ id: ++initialized, location })),
              () =>
                Effect.sync(() => {
                  released++
                }),
            ),
          ),
        )
        const first = yield* locations.contextEffect({ directory }).pipe(
          Effect.map((context) => Context.get(context, Value)),
          Effect.scoped,
        )
        const otherRef = { directory, workspaceID: WorkspaceV2.ID.make("wrk_other") }
        const other = yield* Value.pipe(Effect.provide(locations.get(otherRef)))
        yield* locations.invalidate(Location.Ref.make({ directory }))
        const next = yield* Value.pipe(Effect.provide(locations.get({ directory })))
        expect(next).not.toBe(first)
        expect(next.id).toBe(3)
        const unchanged = yield* Value.pipe(Effect.provide(locations.get({ ...otherRef })))
        expect(unchanged).toBe(other)
        expect(initialized).toBe(3)
      }),
    ),
  )
  expect(released).toBe(3)
})
