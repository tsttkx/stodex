import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Env } from "../../src/env"
import { provideTmpdirInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.merge(LayerNode.compile(Env.node), LayerNode.compile(CrossSpawnSpawner.node)))

it.instance("missing environment names do not resolve to object properties", () =>
  Effect.gen(function* () {
    const env = yield* Env.Service
    for (const name of ["constructor", "toString", "__proto__"]) {
      yield* env.remove(name)
      expect(yield* env.get(name)).toBeUndefined()
    }
  }),
)

it.instance("every environment name supports set, list and remove", () =>
  Effect.gen(function* () {
    const env = yield* Env.Service
    for (const name of ["STODEX_ENV_REVIEW", "constructor", "toString", "__proto__"]) {
      yield* env.set(name, "local value")
      expect(yield* env.get(name)).toBe("local value")
      expect(Object.hasOwn(yield* env.all(), name)).toBe(true)
      yield* env.remove(name)
      expect(yield* env.get(name)).toBeUndefined()
    }
  }),
)

it.instance("environment overrides remain isolated between directories and the process", () =>
  Effect.gen(function* () {
    const env = yield* Env.Service
    const prior = process.env.STODEX_ENV_REVIEW
    yield* env.set("STODEX_ENV_REVIEW", "first directory")
    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        expect(yield* env.get("STODEX_ENV_REVIEW")).toBe(prior)
        yield* env.set("STODEX_ENV_REVIEW", "second directory")
        expect(yield* env.get("STODEX_ENV_REVIEW")).toBe("second directory")
      }),
    )
    expect(yield* env.get("STODEX_ENV_REVIEW")).toBe("first directory")
    expect(process.env.STODEX_ENV_REVIEW).toBe(prior)
  }),
)
