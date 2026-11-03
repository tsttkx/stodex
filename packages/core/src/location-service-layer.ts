import { Context, Deferred, Effect, Layer } from "effect"
import { Node, makeGlobalNode } from "./effect/app-node"
import { LayerNode } from "./effect/layer-node"
import { Location } from "./location"
import { LocationServiceMap } from "./location-service-map"
import type { Project } from "./project"
import { SessionExecution } from "./session/execution"

export { LocationServiceMap } from "./location-service-map"

export type HostServices = {
  replacements: LayerNode.Replacements
  extras: ReadonlyArray<LayerNode.Node<unknown, unknown, LayerNode.Tag | undefined>>
  /** Share an in-flight host placement without coupling Core to host instance ownership. */
  resolveLocation?: (ref: Location.Ref) => Effect.Effect<Project.Resolved | undefined>
}

export function buildLocationServiceMap(
  replacements: LayerNode.Replacements = [],
  /** Host adapters may add Location-scoped services without coupling Core to the host package. */
  extras: ReadonlyArray<LayerNode.Node<unknown, unknown, LayerNode.Tag | undefined>> = [],
  /** Bind host adapters after their global owners exist, before the first Location is opened. */
  hostServices?: Effect.Effect<HostServices>,
): Layer.Layer<LocationServiceMap.Service> {
  return Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const owners = replacements.some(([source]) => source.name === SessionExecution.node.name)
        ? replacements
        : replacements.concat([
            [
              SessionExecution.node,
              yield* Effect.promise(async () => {
                const { SessionExecutionLocal } = await import("./session/execution/local")
                return SessionExecutionLocal.node
              }),
            ],
          ])
      const ready = yield* Deferred.make<Context.Service.Shape<typeof LocationServiceMap.Service>>()
      // Location globals can themselves route Sessions. They must share this map, not build an unbound owner.
      const globals = owners.some(([source]) => source.name === LocationServiceMap.node.name)
        ? owners
        : owners.concat([
            [
              LocationServiceMap.node,
              makeGlobalNode({
                service: LocationServiceMap.Service,
                layer: Layer.effect(LocationServiceMap.Service, Deferred.await(ready)),
                deps: [],
              }),
            ],
          ])
      const map = yield* LocationServiceMap.make((ref: Location.Ref) =>
        Layer.unwrap(
          Effect.gen(function* () {
            // Opening a listener or checking its health needs no project tools or plugins.
            // The first lookup imports the real registry and builds it in this Location's scope.
            const { locationServices } = yield* Effect.promise(() => import("./location-services"))
            const host = hostServices ? yield* hostServices : undefined
            const allReplacements = globals.concat(host?.replacements ?? [], [
              [Location.node, Location.boundNode(ref, host?.resolveLocation?.(ref))],
            ])
            // Apply replacements during hoist, not afterward: replacements can
            // introduce new tagged dependencies (Location.boundNode depends on
            // Project), and the hoist walk is the only pass that can still slice
            // those back out.
            const root = LayerNode.group([
              locationServices,
              ...extras,
              ...(host?.extras ?? []),
            ]) as unknown as typeof locationServices
            const location = LayerNode.hoist(root, Node.tags.values.global, allReplacements)

            return LayerNode.compile(location.node).pipe(
              Layer.fresh,
              Layer.tap(() =>
                Effect.logInfo("booting location services", {
                  directory: ref.directory,
                  workspaceID: ref.workspaceID,
                }),
              ),
              Layer.provide(LayerNode.compile(location.hoisted, undefined, { allowUnbound: true })),
            )
          }),
        ),
      )
      yield* Deferred.succeed(ready, map)
      return map
    }),
  )
}

// This is temporary for backwards compatibility
export const locationServiceMapLayer = buildLocationServiceMap()
