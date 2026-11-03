import { Context, Effect } from "effect"

export interface Interface {
  readonly run: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@stodex/InstanceBootstrap") {}

/** InstanceStore owns this notification for the current generation only. */
export const ConfigurationReady = Context.Reference<Effect.Effect<void>>("@stodex/InstanceBootstrap/ConfigurationReady", {
  defaultValue: () => Effect.void,
})

export * as InstanceBootstrap from "./bootstrap-service"
