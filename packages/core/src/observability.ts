export * as Observability from "./observability"

import { LayerNode } from "./effect/layer-node"
import { Effect, Layer, Logger, References } from "effect"
import { Flag } from "./flag/values"
import { Logging } from "./observability/logging"

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const filesystem = yield* Effect.promise(() => import("@effect/platform-node/NodeFileSystem"))
    const level = Layer.succeed(References.MinimumLogLevel, Logging.minimumLogLevel())
    if (!Flag.OTEL_EXPORTER_OTLP_ENDPOINT)
      return Logger.layer(Logging.loggers(), { mergeWithExisting: false }).pipe(
        Layer.provide(filesystem.layer),
        Layer.orDie,
        Layer.merge(level),
      )

    const [{ FetchHttpClient }, { OtlpSerialization }, { Otlp }] = yield* Effect.promise(() => Promise.all([
      import("effect/unstable/http"),
      import("effect/unstable/observability"),
      import("./observability/otlp"),
    ]))
    const logs = Logger.layer([...Logging.loggers(), ...Otlp.loggers()], { mergeWithExisting: false }).pipe(
      Layer.provide(filesystem.layer),
      Layer.provide(OtlpSerialization.layerJson),
      Layer.provide(FetchHttpClient.layer),
      Layer.orDie,
      Layer.merge(level),
    )
    return Layer.merge(logs, yield* Effect.promise(Otlp.tracingLayer))
  }),
)

export const node = LayerNode.make({ name: "observability", layer, deps: [] })
