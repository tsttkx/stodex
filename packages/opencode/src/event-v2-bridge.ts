// Opencode publish boundary for core events. Attach routed instance location
// so direct EventV2 consumers can isolate directory/workspace streams.
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { GlobalBus } from "@/bus/global"
import { EventV2 } from "@opencode-ai/core/event"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { EventManifest } from "@opencode-ai/schema/event-manifest"
import { Context, Effect, Layer, Option, Schema } from "effect"

export class Service extends Context.Service<Service, EventV2.Interface>()("@opencode/EventV2Bridge") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const sessions = yield* SessionStore.Service

    const routed = (options?: EventV2.PublishOptions) =>
      Effect.gen(function* () {
        if (options?.location) return options
        const ctx = yield* InstanceRef
        if (!ctx) return options
        const workspaceID = yield* WorkspaceRef
        return {
          ...options,
          location: new Location.Info({
            directory: AbsolutePath.make(ctx.directory),
            ...(workspaceID ? { workspaceID } : {}),
            project: { id: Project.ID.make(ctx.project.id), directory: AbsolutePath.make(ctx.worktree) },
          }),
        }
      })

    const publish: EventV2.Interface["publish"] = (definition, data, options) =>
      routed(options).pipe(Effect.flatMap((options) => events.publish(definition, data, options)))

    const publishComputed: EventV2.Interface["publishComputed"] = (definition, compute, options) =>
      routed(options).pipe(Effect.flatMap((options) => events.publishComputed(definition, compute, options)))

    const unsubscribe = yield* events.listen((event) =>
      Effect.gen(function* () {
        const ctx = yield* InstanceRef
        // SessionRunner is Location-scoped, but a few maintenance/replay paths
        // publish through a process-global EventV2 service. In those paths the
        // event can legitimately have no Location metadata. Recover the
        // session's durable placement before crossing into GlobalBus so the
        // TUI's directory isolation does not discard the event.
        const data =
          typeof event.data === "object" && event.data !== null ? (event.data as Record<string, unknown>) : undefined
        const sessionID = typeof data?.sessionID === "string" ? data.sessionID : undefined
        const session =
          event.location === undefined && typeof sessionID === "string"
            ? yield* sessions.get(SessionSchema.ID.make(sessionID))
            : undefined
        const location = event.location ?? session?.location
        const placed = Schema.decodeUnknownOption(Schema.toType(Location.Info))(location)
        const projectID = Option.isSome(placed) ? placed.value.project.id : location ? undefined : ctx?.project.id
        const workspaceID = location ? location.workspaceID : yield* WorkspaceRef
        // GlobalBus crosses JSON/worker boundaries. Encode domain values (notably
        // DateTime) with the event codec so SDK consumers receive epoch millis.
        const definition = EventManifest.Latest.get(event.type)
        const properties = definition ? Schema.encodeUnknownSync(definition.data)(event.data) : event.data
        GlobalBus.emit("event", {
          directory: location?.directory ?? ctx?.directory,
          project: projectID,
          workspace: workspaceID,
          payload: { id: event.id, type: event.type, properties },
        })
        if (event.durable === undefined) return
        GlobalBus.emit("event", {
          directory: location?.directory ?? ctx?.directory,
          project: projectID,
          workspace: workspaceID,
          payload: {
            type: "sync",
            syncEvent: {
              id: event.id,
              type: EventV2.versionedType(event.type, event.durable.version),
              seq: event.durable.seq,
              aggregateID: event.durable.aggregateID,
              data: properties,
            },
          },
        })
      }),
    )
    yield* Effect.addFinalizer(() => unsubscribe)

    return Service.of({ ...events, publish, publishComputed })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [EventV2.node, SessionStore.node] })

export * as EventV2Bridge from "./event-v2-bridge"
