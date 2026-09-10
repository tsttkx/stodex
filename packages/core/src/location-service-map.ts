import { Context, Effect, Equal, Hash, Layer, LayerMap } from "effect"
import path from "node:path"
import { LayerNode } from "./effect/layer-node"
import { Node } from "./effect/app-node"
import { Location } from "./location"
import { AbsolutePath } from "./schema"
import type { LocationError, LocationServices } from "./location-services"

export class Service extends Context.Service<
  Service,
  LayerMap.LayerMap<Location.Ref, LocationServices, LocationError>
>()("@opencode/example/LocationServiceMap") {
  static get(ref: Location.Ref) {
    return Layer.unwrap(Effect.map(Service, (locations) => locations.get(ref)))
  }
}

// RcMap compares ordinary object keys by identity. Every API request creates a
// fresh Ref, so normalize all access paths to a value key before consulting it.
export function make<I, E, R>(lookup: (ref: Location.Ref) => Layer.Layer<I, E, R>) {
  return LayerMap.make(lookup, { idleTimeToLive: "60 minutes" }).pipe(
    Effect.map((map) => ({
      ...map,
      get: (ref: Location.Ref) => map.get(new Key(ref.directory, ref.workspaceID)),
      contextEffect: (ref: Location.Ref) => map.contextEffect(new Key(ref.directory, ref.workspaceID)),
      invalidate: (ref: Location.Ref) => map.invalidate(new Key(ref.directory, ref.workspaceID)),
    })),
  )
}

class Key implements Location.Ref, Equal.Equal {
  constructor(
    readonly directory: Location.Ref["directory"],
    readonly workspaceID?: Location.Ref["workspaceID"],
  ) {
    // HTTP directory headers and local callers use different separators on Windows.
    // Resolve dot segments and trailing separators without folding case or symlinks.
    this.directory = AbsolutePath.make(path.resolve(directory))
  }

  [Equal.symbol](other: Equal.Equal): boolean {
    return other instanceof Key && this.directory === other.directory && this.workspaceID === other.workspaceID
  }

  [Hash.symbol](): number {
    return Hash.string(JSON.stringify([this.directory, this.workspaceID]))
  }
}

export const node = LayerNode.unbound(Service, Node.tags.values.global)

export * as LocationServiceMap from "./location-service-map"
