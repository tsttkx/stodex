import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "./effect/app-node"
import { GlobalPaths } from "./global-paths"

export const Path = GlobalPaths.Path
export const make = GlobalPaths.make
export type Interface = GlobalPaths.Interface

export class Service extends Context.Service<Service, Interface>()("@stodex/Global") {}

const layer = Layer.effect(
  Service,
  Effect.sync(() => Service.of(make())),
)

export const node = makeGlobalNode({ service: Service, layer: layer, deps: [] })

export const layerWith = (input: Partial<Interface>) =>
  Layer.effect(
    Service,
    Effect.sync(() => Service.of(make(input))),
  )

export * as Global from "./global"
