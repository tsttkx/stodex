import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { BackgroundJob as CoreBackgroundJob } from "@opencode-ai/core/background-job"
import { InstanceState } from "@/effect/instance-state"
import { Context, Effect, Layer, ScopedCache } from "effect"

export {
  Service,
  type ExtendInput,
  type Info,
  type Interface,
  type StartInput,
  type Status,
  type WaitInput,
  type WaitResult,
} from "@opencode-ai/core/background-job"

export class ExistingJobs extends Context.Service<
  ExistingJobs,
  {
    readonly list: () => Effect.Effect<CoreBackgroundJob.Info[]>
  }
>()("@opencode/ExistingBackgroundJobs") {}

class Registry extends Context.Service<
  Registry,
  {
    readonly jobs: CoreBackgroundJob.Interface
    readonly existing: Context.Service.Shape<typeof ExistingJobs>
  }
>()("@opencode/LegacyBackgroundJobRegistry") {}

/** Keeps the legacy service instance-scoped while sharing the core registry engine. */
const registryNode = LayerNode.make({
  service: Registry,
  deps: [],
  layer: Layer.effect(
    Registry,
    Effect.gen(function* () {
      const state = yield* InstanceState.make(() => CoreBackgroundJob.make)
      const jobs = CoreBackgroundJob.Service.of({
        list: () => InstanceState.useEffect(state, (jobs) => jobs.list()),
        get: (id) => InstanceState.useEffect(state, (jobs) => jobs.get(id)),
        updateMetadata: (id, metadata) => InstanceState.useEffect(state, (jobs) => jobs.updateMetadata(id, metadata)),
        start: (input) => InstanceState.useEffect(state, (jobs) => jobs.start(input)),
        extend: (input) => InstanceState.useEffect(state, (jobs) => jobs.extend(input)),
        wait: (input) => InstanceState.useEffect(state, (jobs) => jobs.wait(input)),
        waitForPromotion: (id) => InstanceState.useEffect(state, (jobs) => jobs.waitForPromotion(id)),
        promote: (id) => InstanceState.useEffect(state, (jobs) => jobs.promote(id)),
        cancel: (id, source) => InstanceState.useEffect(state, (jobs) => jobs.cancel(id, source)),
        retrySettlement: (id) => InstanceState.useEffect(state, (jobs) => jobs.retrySettlement(id)),
        forget: (id) => InstanceState.useEffect(state, (jobs) => jobs.forget(id)),
      })
      return Registry.of({
        jobs,
        existing: {
          // Reading Agent View must never initialize an idle Instance's registry.
          list: () =>
            ScopedCache.values(state.cache).pipe(
              Effect.flatMap((registries) => Effect.forEach(registries, (jobs) => jobs.list())),
              Effect.map((values) => values.flat()),
            ),
        },
      })
    }),
  ),
})

export const node = LayerNode.make({
  service: CoreBackgroundJob.Service,
  layer: Layer.effect(
    CoreBackgroundJob.Service,
    Effect.map(Registry, (registry) => registry.jobs),
  ),
  deps: [registryNode],
})

export const existingNode = LayerNode.make({
  service: ExistingJobs,
  layer: Layer.effect(
    ExistingJobs,
    Effect.map(Registry, (registry) => registry.existing),
  ),
  deps: [registryNode],
})

export * as BackgroundJob from "./job"
