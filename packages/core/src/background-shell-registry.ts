import { Context, Effect, Layer } from "effect"
import { BackgroundJob } from "./background-job"
import { makeLocationNode } from "./effect/app-node"

/** Task UI access to the runner's registry, isolated from the legacy host's same-key service. */
export class Service extends Context.Service<Service, Pick<BackgroundJob.Interface, "list" | "get" | "cancel" | "promote">>()("@opencode/BackgroundShellRegistry") {}

export const layer = Layer.effect(Service, Effect.gen(function* () {
  const jobs = yield* BackgroundJob.Service
  return { list: jobs.list, get: jobs.get, cancel: jobs.cancel, promote: jobs.promote }
}))

export const node = makeLocationNode({ service: Service, layer, deps: [BackgroundJob.node] })

export * as BackgroundShellRegistry from "./background-shell-registry"
