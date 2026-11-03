import { Effect } from "effect"
import { readFile } from "node:fs/promises"
import path from "node:path"

const network = process.argv.at(-1) === "export"
if (!network) {
  Bun.plugin({
    name: "local logging must not load the OTLP runtime",
    setup(build) {
      build.onLoad({ filter: /[\\/]src[\\/]observability[\\/]otlp\.ts$/ }, () => {
        throw new Error("Loaded OTLP with no exporter configured")
      })
    },
  })
}
const { Observability } = await import("../../src/observability")
const { GlobalPaths } = await import("../../src/global-paths")
await Effect.gen(function* () {
  yield* Effect.logInfo("startup-info-filter")
  yield* Effect.logWarning("startup-observability-marker", { nested: { actual: "enabled" } })
}).pipe(Effect.withSpan("startup-observability-span"), Effect.provide(Observability.layer), Effect.runPromise)
console.log(await readFile(path.join(GlobalPaths.Path.log, "stodex.log"), "utf8"))
