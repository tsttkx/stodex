import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { BackgroundJob } from "@/background/job"
import { runCoordinatorTick, type CoordinatorTickInput } from "./coordinator"
import { coordinatorReactorLeaseOwner, type CoordinatorExecution } from "./coordinator-state"

export interface Interface {
  readonly run: (execution: CoordinatorExecution, input?: CoordinatorTickInput) => ReturnType<typeof runCoordinatorTick>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/CoordinatorTickEngine") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const background = yield* BackgroundJob.Service
    return Service.of({
      run: (execution, input = {}) =>
        runCoordinatorTick(execution, input, background, coordinatorReactorLeaseOwner(execution.id)),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [BackgroundJob.node] })

export * as CoordinatorTickEngine from "./coordinator-tick-engine"
