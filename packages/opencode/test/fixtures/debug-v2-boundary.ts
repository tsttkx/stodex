import { mock } from "bun:test"
import { Effect, Layer } from "effect"
import { Catalog } from "@opencode-ai/core/catalog"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"

const catalog = Layer.mock(Catalog.Service, {
  provider: {
    get: () => Effect.succeed(undefined),
    available: () => Effect.succeed([]),
    all: () => Effect.succeed([]),
  },
  model: {
    get: () => Effect.succeed(undefined),
    all: () => Effect.succeed([]),
    available: () => Effect.succeed([]),
    default: () => Effect.succeed(ModelV2.Info.empty(ProviderV2.ID.make("test"), ModelV2.ID.make("test-model"))),
    small: () => Effect.succeed(undefined),
  },
})
mock.module("@opencode-ai/core/location-services", () => ({
  LocationServiceMap: { Service: { get: () => catalog } },
  locationServiceMapLayer: Layer.empty,
}))
mock.module("../../src/effect/app-runtime", () => ({
  AppRuntime: { runPromise: <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect) },
}))
const { V2Command } = await import("../../src/cli/cmd/debug/v2")
await V2Command.handler({ _: [], $0: "stodex" })
