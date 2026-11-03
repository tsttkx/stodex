import { Context, Effect } from "effect"
import { LayerNode } from "@stodex-ai/core/effect/layer-node"
import { Node } from "@stodex-ai/core/effect/app-node"
import { LocationServiceMap } from "@stodex-ai/core/location-service-map"
import { EffectBridge } from "@/effect/bridge"
import { knownCoordinatorProjects, signalCoordinatorProject, subscribeCoordinatorProjects } from "./coordinator-signal"

export interface Interface {
  readonly wake: (projectDirectory: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/CoordinatorReactor") {}

export type DispatchFailure = { fingerprint: string; count: number; recorded_at: number }

export function trackDispatchFailure(previous: DispatchFailure | undefined, fingerprint: string, now: number) {
  const count = previous?.fingerprint === fingerprint ? previous.count + 1 : 1
  const recordedAt = previous?.fingerprint === fingerprint ? previous.recorded_at : 0
  const shouldRecord = count === 1 || count === 3 || now - recordedAt >= 30_000
  return {
    state: { fingerprint, count, recorded_at: shouldRecord ? now : recordedAt },
    should_record: shouldRecord,
  }
}

export const node = LayerNode.deferred({
  service: Service,
  tag: Node.tags.values.global,
  deps: [LocationServiceMap.node],
  load: async () => {
    const { node } = await import("./coordinator-reactor-runtime")
    return node
  },
  proxy: (service) =>
    Effect.gen(function* () {
      const bridge = yield* EffectBridge.make()
      const activate = service.pipe(
        Effect.catchCause((cause) => Effect.logError("coordinator initialization failed", { cause })),
      )
      const off = subscribeCoordinatorProjects(() => {
        bridge.fork(activate)
      })
      yield* Effect.addFinalizer(() => Effect.sync(off))
      // Bootstrap and tool writes publish project signals before and after this
      // service is installed. The runtime takes its own snapshot when acquired.
      if (knownCoordinatorProjects().length) bridge.fork(activate)
      return Service.of({ wake: (directory) => Effect.sync(() => signalCoordinatorProject(directory)) })
    }),
})

export * as CoordinatorReactor from "./coordinator-reactor"
