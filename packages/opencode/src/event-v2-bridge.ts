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
import { Context, Effect, Layer, Schema } from "effect"

export class Service extends Context.Service<Service, EventV2.Interface>()("@opencode/EventV2Bridge") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2.Service
    const sessions = yield* SessionStore.Service

    const publish: EventV2.Interface["publish"] = (definition, data, options) =>
      Effect.gen(function* () {
        if (options?.location) return yield* events.publish(definition, data, options)
        const ctx = yield* InstanceRef
        if (!ctx) return yield* events.publish(definition, data, options)
        const workspaceID = yield* WorkspaceRef
        return yield* events.publish(definition, data, {
          ...options,
          location: new Location.Info({
            directory: AbsolutePath.make(ctx.directory),
            ...(workspaceID ? { workspaceID } : {}),
            project: { id: Project.ID.make(ctx.project.id), directory: AbsolutePath.make(ctx.worktree) },
          }),
        })
      })

    const unsubscribe = yield* events.listen((event) =>
      Effect.gen(function* () {
        const ctx = yield* InstanceRef
        const workspaceID = (yield* WorkspaceRef) ?? event.location?.workspaceID
        // SessionRunner is Location-scoped, but a few maintenance/replay paths
        // publish through a process-global EventV2 service. In those paths the
        // event can legitimately have no Location metadata. Recover the
        // session's durable placement before crossing into GlobalBus so the
        // TUI's directory isolation does not discard the event.
        const data = typeof event.data === "object" && event.data !== null ? (event.data as Record<string, unknown>) : undefined
        const sessionID =
          typeof data?.sessionID === "string"
            ? data.sessionID
            : undefined
        const session =
          event.location === undefined && typeof sessionID === "string"
            ? yield* sessions.get(SessionSchema.ID.make(sessionID))
            : undefined
        const location = event.location ?? session?.location
        // GlobalBus crosses JSON/worker boundaries. Encode domain values (notably
        // DateTime) with the event codec so SDK consumers receive epoch millis.
        const definition = EventManifest.Latest.get(event.type)
        const properties = definition ? Schema.encodeUnknownSync(definition.data)(event.data) : event.data
        GlobalBus.emit("event", {
          directory: location?.directory ?? ctx?.directory,
          project: ctx?.project.id,
          workspace: workspaceID ?? location?.workspaceID,
          payload: { id: event.id, type: event.type, properties },
        })
        if (event.durable === undefined) return
        GlobalBus.emit("event", {
          directory: location?.directory ?? ctx?.directory,
          project: ctx?.project.id,
          workspace: workspaceID ?? location?.workspaceID,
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

    return Service.of({ ...events, publish })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [EventV2.node, SessionStore.node] })

export * as EventV2Bridge from "./event-v2-bridge"
