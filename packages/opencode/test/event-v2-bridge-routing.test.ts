import { expect } from "bun:test"
import { eq } from "drizzle-orm"
import { DateTime, Effect, Exit } from "effect"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { EventTable } from "@opencode-ai/core/event/sql"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionStore } from "@opencode-ai/core/session/store"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { SessionEvent } from "@opencode-ai/schema/session-event"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { EventV2Bridge } from "@/event-v2-bridge"
import { requireInstance, tmpdirScoped } from "./fixture/fixture"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([EventV2Bridge.node, Database.node, SessionStore.node, CrossSpawnSpawner.node]),
    [[Database.node, Database.layerFromPath(":memory:")]],
  ),
)
const timestamp = DateTime.makeUnsafe(1_800_000_000_000)
const ambientWorkspace = WorkspaceV2.ID.make("wrk_bridge_ambient")
const targetWorkspace = WorkspaceV2.ID.make("wrk_bridge_target")

for (const mode of ["publish", "computed"] as const) {
  it.instance(`${mode} inherits the routed instance location when no explicit target is supplied`, () =>
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const ambient = yield* requireInstance
      const session = yield* seed(targetWorkspace)
      const received = yield* collect()
      const published = yield* publish(events, mode, session.id).pipe(
        Effect.provideService(WorkspaceRef, ambientWorkspace),
      )
      expect(published.location).toEqual(
        new Location.Info({
          directory: AbsolutePath.make(ambient.directory),
          workspaceID: ambientWorkspace,
          project: { id: Project.ID.make(ambient.project.id), directory: AbsolutePath.make(ambient.worktree) },
        }),
      )
      expect(received).toHaveLength(2)
      for (const event of received) {
        expect(event.directory).toBe(ambient.directory)
        expect(event.workspace).toBe(ambientWorkspace)
        expect(event.project).toBe(ambient.project.id)
      }
    }),
  )

  for (const workspaceID of [targetWorkspace, undefined]) {
    it.instance(
      `${mode} honors an explicit ${workspaceID ? "workspace" : "implicit-local"} target over ambient routing`,
      () =>
        Effect.gen(function* () {
          const events = yield* EventV2Bridge.Service
          const ambient = yield* requireInstance
          const session = yield* seed(workspaceID)
          const received = yield* collect()
          const location = new Location.Info({
            directory: session.directory,
            workspaceID,
            project: { id: session.projectID, directory: session.directory },
          })
          const published = yield* publish(events, mode, session.id, { location }).pipe(
            Effect.provideService(WorkspaceRef, ambientWorkspace),
          )
          expect(session.directory).not.toBe(ambient.directory)
          expect(published.location).toBe(location)
          expect(received).toHaveLength(2)
          for (const event of received) {
            expect(event.directory).toBe(session.directory)
            expect(event.workspace).toBe(workspaceID)
            expect(event.project).toBe(session.projectID)
          }
        }),
    )
  }

  it.instance(`${mode} does not invent an ambient project or workspace for a bare Location.Ref`, () =>
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const session = yield* seed(targetWorkspace)
      const received = yield* collect()
      const location = Location.Ref.make({ directory: session.directory, workspaceID: undefined })
      const published = yield* publish(events, mode, session.id, { location }).pipe(
        Effect.provideService(WorkspaceRef, ambientWorkspace),
      )
      expect(published.location).toBe(location)
      expect(received).toHaveLength(2)
      for (const event of received) {
        expect(event.directory).toBe(session.directory)
        expect(event.workspace).toBeUndefined()
        expect(event.project).toBeUndefined()
      }
    }),
  )

  it.live(`${mode} uses Core Location.Service without requiring an InstanceRef`, () =>
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const session = yield* seed(targetWorkspace)
      const received = yield* collect()
      expect(yield* InstanceRef).toBeUndefined()
      const published = yield* publish(events, mode, session.id).pipe(
        Effect.provideService(Location.Service, {
          directory: session.directory,
          workspaceID: targetWorkspace,
          project: { id: session.projectID, directory: session.directory },
        }),
        Effect.provideService(WorkspaceRef, ambientWorkspace),
      )
      expect(published.location).toEqual({ directory: session.directory, workspaceID: targetWorkspace })
      expect(received).toHaveLength(2)
      for (const event of received) {
        expect(event.directory).toBe(session.directory)
        expect(event.workspace).toBe(targetWorkspace)
        // Core publishes a Ref, not the optional domain project information.
        expect(event.project).toBeUndefined()
      }
    }),
  )

  it.live(`${mode} falls back to persisted session placement without instance or event location`, () =>
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const sessions = yield* SessionStore.Service
      const session = yield* seed()
      const received = yield* collect()
      expect(yield* InstanceRef).toBeUndefined()
      expect((yield* sessions.get(session.id))?.location).toEqual({
        directory: session.directory,
        workspaceID: undefined,
      })
      const published = yield* publish(events, mode, session.id).pipe(
        Effect.provideService(WorkspaceRef, ambientWorkspace),
      )
      expect(published.location).toBeUndefined()
      expect(received).toHaveLength(2)
      for (const event of received) {
        expect(event.directory).toBe(session.directory)
        expect(event.workspace).toBeUndefined()
        expect(event.project).toBeUndefined()
      }
    }),
  )
}

it.instance(
  "computed routing preserves event identity, metadata and the atomic compute/projector/commit boundary",
  () =>
    Effect.gen(function* () {
      const events = yield* EventV2Bridge.Service
      const database = yield* Database.Service
      const session = yield* seed()
      const received = yield* collect()
      const order: string[] = []
      const id = EventV2.ID.create()
      const metadata = { source: "bridge-routing-test" }
      yield* events.project(SessionEvent.Text.Ended, () =>
        Effect.gen(function* () {
          const row = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, session.id)).get()
          expect(row?.title).toBe("computed")
          order.push("projector")
        }).pipe(Effect.orDie),
      )
      const published = yield* events.publishComputed(
        SessionEvent.Text.Ended,
        Effect.gen(function* () {
          yield* database.db
            .update(SessionTable)
            .set({ title: "computed" })
            .where(eq(SessionTable.id, session.id))
            .run()
          order.push("compute")
          return data(session.id)
        }).pipe(Effect.orDie),
        {
          id,
          metadata,
          commit: (seq) =>
            Effect.gen(function* () {
              expect(seq).toBe(0)
              expect(received).toEqual([])
              order.push("commit")
              yield* database.db
                .update(SessionTable)
                .set({ title: "committed" })
                .where(eq(SessionTable.id, session.id))
                .run()
            }).pipe(Effect.orDie),
        },
      )
      const stored = yield* database.db.select().from(EventTable).where(eq(EventTable.id, id)).get()
      expect(order).toEqual(["compute", "projector", "commit"])
      expect(published?.id).toBe(id)
      expect(published?.metadata).toEqual(metadata)
      expect(published?.location).toBeDefined()
      expect(stored).toMatchObject({ id, aggregate_id: session.id, seq: 0 })
      expect((yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, session.id)).get())?.title).toBe(
        "committed",
      )
      expect(received).toHaveLength(2)
      expect(received[1]?.payload.syncEvent).toMatchObject({
        id,
        aggregateID: session.id,
        seq: 0,
        data: { text: "complete", timestamp: DateTime.toEpochMillis(timestamp) },
      })
    }),
)

it.instance("a computed commit failure rolls back its private mutation and sends no GlobalBus event", () =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const database = yield* Database.Service
    const session = yield* seed()
    const received = yield* collect()
    const result = yield* events
      .publishComputed(
        SessionEvent.Text.Ended,
        Effect.gen(function* () {
          yield* database.db
            .update(SessionTable)
            .set({ title: "uncommitted" })
            .where(eq(SessionTable.id, session.id))
            .run()
          return data(session.id)
        }).pipe(Effect.orDie),
        { commit: () => Effect.die(new Error("controlled commit failure")) },
      )
      .pipe(Effect.exit)
    expect(Exit.isFailure(result)).toBe(true)
    expect((yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, session.id)).get())?.title).toBe(
      "original",
    )
    expect(yield* database.db.select().from(EventTable).all()).toEqual([])
    expect(received).toEqual([])
    expect(yield* events.publishComputed(SessionEvent.Text.Ended, Effect.succeed(undefined))).toBeUndefined()
    expect(received).toEqual([])
  }),
)

function data(sessionID: SessionSchema.ID) {
  return {
    sessionID,
    assistantMessageID: SessionMessage.ID.make("msg_bridge_routing"),
    timestamp,
    textID: "text_bridge_routing",
    text: "complete",
  }
}

function publish(
  events: EventV2.Interface,
  mode: "publish" | "computed",
  sessionID: SessionSchema.ID,
  options?: EventV2.PublishOptions,
) {
  return Effect.gen(function* () {
    const event =
      mode === "publish"
        ? yield* events.publish(SessionEvent.Text.Ended, data(sessionID), options)
        : yield* events.publishComputed(SessionEvent.Text.Ended, Effect.succeed(data(sessionID)), options)
    if (!event) return yield* Effect.die(new Error("expected a durable event"))
    return event
  })
}

function seed(workspaceID?: WorkspaceV2.ID) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const directory = AbsolutePath.make(yield* tmpdirScoped())
    const projectID = Project.ID.make("prj_bridge_routing_target")
    const id = SessionSchema.ID.make("ses_bridge_routing_target")
    yield* database.db.insert(ProjectTable).values({ id: projectID, worktree: directory, sandboxes: [] }).run()
    yield* database.db
      .insert(SessionTable)
      .values({
        id,
        project_id: projectID,
        workspace_id: workspaceID,
        directory,
        slug: "bridge-routing",
        title: "original",
        version: "test",
      })
      .run()
    return { id, directory, workspaceID, projectID }
  })
}

function collect() {
  return Effect.gen(function* () {
    const received: GlobalEvent[] = []
    const listener = (event: GlobalEvent) => {
      received.push(event)
    }
    // EventV2.listen/GlobalBus registration is synchronous and publication
    // awaits its listeners, so no readiness sleep or unbounded promise is needed.
    GlobalBus.on("event", listener)
    yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", listener)))
    return received
  })
}
