import { expect, test } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { LayerNode } from "../../../src/effect/layer-node"

class Value extends Context.Service<Value, string>()("test/HoistValue") {}
class Shared extends Context.Service<Shared, string>()("test/HoistShared") {}
class Left extends Context.Service<Left, string>()("test/HoistLeft") {}
class Right extends Context.Service<Right, string>()("test/HoistRight") {}

const tags = LayerNode.tags({ location: ["global"], global: [] })
const global = tags.make("global")
const location = tags.make("location")

test.each([false, true])(
  "hoists a replaced shared dependency once across original and replaced roots: %s",
  async (reverse) => {
    const counts = { acquired: 0, released: 0 }
    const value = global({ service: Value, layer: Layer.succeed(Value, "original"), deps: [] })
    const shared = global({
      service: Shared,
      layer: Layer.effect(
        Shared,
        Effect.gen(function* () {
          counts.acquired++
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              counts.released++
            }),
          )
          return yield* Value
        }),
      ),
      deps: [value],
    })
    const left = location({ service: Left, layer: Layer.effect(Left, Shared), deps: [shared] })
    const right = location({ service: Right, layer: Layer.effect(Right, Shared), deps: [shared] })
    const replacements: LayerNode.Replacement[] = [
      [left, { ...left }],
      [value, Layer.succeed(Value, "replacement")],
    ]
    const result = LayerNode.hoist(
      LayerNode.group([left, right]),
      tags.values.global,
      reverse ? replacements.toReversed() : replacements,
    )
    expect(result.hoisted.dependencies).toHaveLength(1)
    expect(
      await Effect.runPromise(
        Effect.gen(function* () {
          return [yield* Left, yield* Right]
        }).pipe(Effect.provide(LayerNode.compile(result.node).pipe(Layer.provide(LayerNode.compile(result.hoisted))))),
      ),
    ).toEqual(["replacement", "replacement"])
    expect(counts).toEqual({ acquired: 1, released: 1 })
  },
)

test("hoisted roots preserve shared dependencies after replacement", async () => {
  const counts = { shared: 0 }
  const value = global({ service: Value, layer: Layer.succeed(Value, "original"), deps: [] })
  const shared = global({
    service: Shared,
    layer: Layer.effect(
      Shared,
      Effect.map(Value, (value) => {
        counts.shared++
        return value
      }),
    ),
    deps: [value],
  })
  const left = global({ service: Left, layer: Layer.effect(Left, Shared), deps: [shared] })
  const right = global({ service: Right, layer: Layer.effect(Right, Shared), deps: [shared] })
  const result = LayerNode.hoist(LayerNode.group([left, right, shared]), tags.values.global, [
    [value, Layer.succeed(Value, "replacement")],
  ])
  expect(result.hoisted.dependencies[0]?.dependencies[0]).toBe(result.hoisted.dependencies[1]?.dependencies[0])
  expect(result.hoisted.dependencies[0]?.dependencies[0]).toBe(result.hoisted.dependencies[2])
  expect(
    await Effect.runPromise(
      Effect.gen(function* () {
        return [yield* Left, yield* Right, yield* Shared]
      }).pipe(Effect.provide(LayerNode.compile(result.hoisted) as Layer.Layer<Left | Right | Shared>)),
    ),
  ).toEqual(["replacement", "replacement", "replacement"])
  expect(counts.shared).toBe(1)
})

test("replacement does not hide distinct implementations of a hoisted service", () => {
  const value = global({ service: Value, layer: Layer.succeed(Value, "original"), deps: [] })
  const shared = global({ service: Shared, layer: Layer.effect(Shared, Value), deps: [value] })
  expect(() =>
    LayerNode.hoist(LayerNode.group([shared, { ...shared }]), tags.values.global, [
      [value, Layer.succeed(Value, "replacement")],
    ]),
  ).toThrow("Tag global has conflicting implementations for test/HoistShared")
})

test("replacement cycles remain invalid when compiling or hoisting", () => {
  const value = global({ service: Value, layer: Layer.succeed(Value, "original"), deps: [] })
  const shared = global({ service: Shared, layer: Layer.effect(Shared, Value), deps: [value] })
  const replacement = global({ service: Value, layer: Layer.effect(Value, Shared), deps: [shared] })
  expect(() => LayerNode.compile(shared, [[value, replacement]])).toThrow("Cycle detected in layer tree")
  expect(() => LayerNode.hoist(shared, tags.values.global, [[value, replacement]])).toThrow(
    "Cycle detected in layer tree",
  )
})
