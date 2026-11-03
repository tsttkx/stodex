import { expect, test } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { LayerNode } from "../../../src/effect/layer-node"

class Resource extends Context.Service<Resource, { name: string }>()("test/deferred/resource") {}
class Consumer extends Context.Service<Consumer, { read: Effect.Effect<{ name: string }> }>()(
  "test/deferred/consumer",
) {}

test("deferred dependencies share the owner's resources and replacements after caller cancellation", async () => {
  const counts = { loaded: 0, acquired: 0, released: 0 }
  const resource = LayerNode.make({ service: Resource, deps: [], layer: Layer.succeed(Resource, { name: "original" }) })
  const replacement = Layer.effect(
    Resource,
    Effect.gen(function* () {
      counts.acquired++
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          counts.released++
        }),
      )
      return { name: "replacement" }
    }),
  )
  await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const ready = yield* Deferred.make<void>()
      const lazy = LayerNode.deferred({
        service: Consumer,
        deps: [],
        load: async () => {
          counts.loaded++
          return LayerNode.make({
            service: Consumer,
            deps: [resource],
            layer: Layer.effect(
              Consumer,
              Effect.gen(function* () {
                const value = yield* Resource
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(ready)
                return { read: Effect.succeed(value) }
              }),
            ),
          })
        },
        proxy: (service) => ({ read: service.pipe(Effect.flatMap((value) => value.read)) }),
      })
      yield* Effect.gen(function* () {
        const shared = yield* Resource
        const consumer = yield* Consumer
        expect(counts.loaded).toBe(0)
        const first = yield* consumer.read.pipe(Effect.forkChild)
        yield* Deferred.await(started)
        yield* Fiber.interrupt(first)
        yield* Deferred.succeed(ready, undefined)
        expect(yield* consumer.read).toBe(shared)
        expect(yield* consumer.read).toBe(shared)
        expect(counts).toEqual({ loaded: 1, acquired: 1, released: 0 })
      }).pipe(Effect.provide(LayerNode.compile(LayerNode.group([resource, lazy]), [[resource, replacement]])))
    }),
  )
  expect(counts).toEqual({ loaded: 1, acquired: 1, released: 1 })
})

test("deferred graph closes pending initialization with its owner", async () => {
  const counts = { released: 0 }
  await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      const lazy = LayerNode.deferred({
        service: Consumer,
        deps: [],
        load: async () =>
          LayerNode.make({
            service: Consumer,
            deps: [],
            layer: Layer.effect(
              Consumer,
              Effect.gen(function* () {
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    counts.released++
                  }),
                )
                yield* Deferred.succeed(started, undefined)
                return yield* Effect.never
              }),
            ),
          }),
        proxy: (service) => ({ read: service.pipe(Effect.flatMap((value) => value.read)) }),
      })
      const context = yield* Layer.buildWithScope(LayerNode.compile(lazy), scope)
      const caller = yield* Context.get(context, Consumer).read.pipe(Effect.exit, Effect.forkChild)
      yield* Deferred.await(started)
      yield* Scope.close(scope, Exit.void)
      expect(Exit.isFailure(yield* Fiber.join(caller))).toBe(true)
    }),
  )
  expect(counts.released).toBe(1)
})

test("replacing the deferred service never loads the original graph", async () => {
  const lazy = LayerNode.deferred({
    service: Consumer,
    deps: [],
    load: async (): Promise<LayerNode.Node<Consumer>> => {
      throw new Error("unselected graph loaded")
    },
    proxy: (service) => ({ read: service.pipe(Effect.flatMap((value) => value.read)) }),
  })
  expect(
    await Effect.runPromise(
      Consumer.use((value) => value.read).pipe(
        Effect.provide(
          LayerNode.compile(lazy, [[lazy, Layer.succeed(Consumer, { read: Effect.succeed({ name: "replacement" }) })]]),
        ),
      ),
    ),
  ).toEqual({ name: "replacement" })
})

for (const replaced of [false, true]) test(`a deferred Location graph reuses hoisted globals with replacements=${replaced}`, async () => {
  const tags = LayerNode.tags({ global: [], location: ["global"] })
  const counts = { acquired: 0, released: 0 }
  const resource = tags.make("global")({
    service: Resource,
    deps: [],
    layer: Layer.effect(
      Resource,
      Effect.gen(function* () {
        counts.acquired++
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            counts.released++
          }),
        )
        return { name: "shared owner" }
      }),
    ),
  })
  const lazy = LayerNode.deferred({
    service: Consumer,
    tag: tags.values.location,
    deps: [resource],
    load: async () =>
      tags.make("location")({
        service: Consumer,
        deps: [resource],
        layer: Layer.effect(
          Consumer,
          Effect.map(Resource, (value) => ({ read: Effect.succeed(value) })),
        ),
      }),
    proxy: (service) => ({ read: service.pipe(Effect.flatMap((value) => value.read)) }),
  })
  const split = LayerNode.hoist(lazy, tags.values.global, replaced ? [[resource, resource]] : [])
  await Effect.runPromise(
    Effect.gen(function* () {
      const owner = yield* Resource
      const value = yield* Consumer.use((value) => value.read).pipe(
        Effect.provide(Layer.fresh(LayerNode.compile(split.node))),
      )
      expect(value).toBe(owner)
      expect(counts).toEqual({ acquired: 1, released: 0 })
    }).pipe(Effect.provide(LayerNode.compile(split.hoisted))),
  )
  expect(counts).toEqual({ acquired: 1, released: 1 })
})

test("a failed deferred initialization is shared within its owner and retried by a new owner", async () => {
  const counts = { acquired: 0, released: 0 }
  const lazy = LayerNode.deferred({
    service: Consumer,
    deps: [],
    load: async () =>
      LayerNode.make({
        service: Consumer,
        deps: [],
        layer: Layer.effect(
          Consumer,
          Effect.gen(function* () {
            counts.acquired++
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                counts.released++
              }),
            )
            if (counts.acquired === 1) return yield* Effect.die("initialization failed")
            return { read: Effect.succeed({ name: "recovered" }) }
          }),
        ),
      }),
    proxy: (service) => ({ read: service.pipe(Effect.flatMap((value) => value.read)) }),
  })
  await Effect.runPromise(
    Effect.gen(function* () {
      const consumer = yield* Consumer
      expect(Exit.isFailure(yield* Effect.exit(consumer.read))).toBe(true)
      expect(Exit.isFailure(yield* Effect.exit(consumer.read))).toBe(true)
      expect(counts.acquired).toBe(1)
    }).pipe(Effect.provide(LayerNode.compile(lazy))),
  )
  expect(counts).toEqual({ acquired: 1, released: 1 })
  expect(
    await Effect.runPromise(Consumer.use((value) => value.read).pipe(Effect.provide(LayerNode.compile(lazy)))),
  ).toEqual({ name: "recovered" })
  expect(counts).toEqual({ acquired: 2, released: 2 })
})

test("hoisting retains replacements introduced only by a deferred dependency graph", async () => {
  const tags = LayerNode.tags({ global: [], location: ["global"] })
  const resource = tags.make("global")({
    service: Resource,
    deps: [],
    layer: Layer.succeed(Resource, { name: "original" }),
  })
  const lazy = LayerNode.deferred({
    service: Consumer,
    tag: tags.values.location,
    deps: [],
    load: async () =>
      tags.make("location")({
        service: Consumer,
        deps: [resource],
        layer: Layer.effect(
          Consumer,
          Effect.map(Resource, (value) => ({ read: Effect.succeed(value) })),
        ),
      }),
    proxy: (service) => ({ read: service.pipe(Effect.flatMap((value) => value.read)) }),
  })
  const split = LayerNode.hoist(lazy, tags.values.global, [
    [resource, Layer.succeed(Resource, { name: "replacement" })],
  ])
  expect(
    await Effect.runPromise(
      Consumer.use((value) => value.read).pipe(
        Effect.provide(LayerNode.compile(split.node).pipe(Layer.provide(LayerNode.compile(split.hoisted)))),
      ),
    ),
  ).toEqual({ name: "replacement" })
})
