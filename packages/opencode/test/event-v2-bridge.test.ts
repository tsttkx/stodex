import { expect } from "bun:test"
import path from "node:path"
import { sql } from "drizzle-orm"
import { DateTime, Effect, Exit } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Location } from "@opencode-ai/core/location"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionStore } from "@opencode-ai/core/session/store"
import { WorkspaceV2 } from "@opencode-ai/core/workspace"
import { ServerEvent } from "@opencode-ai/schema/server-event"
import { SessionEvent } from "@opencode-ai/schema/session-event"
import { SessionMessage } from "@opencode-ai/schema/session-message"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { EventV2Bridge } from "@/event-v2-bridge"
import { tmpdirScoped } from "./fixture/fixture"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([EventV2Bridge.node, Database.node, SessionStore.node, CrossSpawnSpawner.node]),
    [[Database.node, Database.layerFromPath(":memory:")]],
  ),
)
const timestamp = DateTime.makeUnsafe(1_800_000_000_000)

it.live("forwards located live deltas without loading missing or large session metadata", () =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const database = yield* Database.Service
    const sessions = yield* SessionStore.Service
    const session = yield* seedSession()
    const received = yield* collect()
    const location = new Location.Info({
      directory: AbsolutePath.make(path.join(session.directory, "event-origin")),
      workspaceID: WorkspaceV2.ID.make("wrk_event_origin"),
      project: { id: Project.ID.make("prj_event_origin"), directory: session.directory },
    })

    // A large, unreadable fork snapshot makes any accidental full-row read observable.
    // This isolated in-memory corruption fixture bypasses the JSON expression
    // index, which would otherwise reject the damaged bytes before publication.
    yield* database.db.run(sql`DROP INDEX session_task_isolation_directory_idx`)
    yield* database.db.run(
      sql`UPDATE session SET metadata = ${'{"forkTranscript":"' + "x".repeat(260_000)} WHERE id = ${session.id}`,
    )
    expect(Exit.isFailure(yield* sessions.get(session.id).pipe(Effect.exit))).toBe(true)

    for (const sessionID of [session.id, SessionSchema.ID.make("ses_bridge_missing")]) {
      const published = yield* events.publish(
        SessionEvent.Tool.Input.Delta,
        {
          sessionID,
          assistantMessageID: SessionMessage.ID.make("msg_bridge_located"),
          callID: "call_bridge_located",
          timestamp,
          delta: "patch fragment",
        },
        { location },
      )
      expect(received.at(-1)).toMatchObject({
        directory: location.directory,
        workspace: location.workspaceID,
        payload: {
          id: published.id,
          type: SessionEvent.Tool.Input.Delta.type,
          properties: { sessionID, delta: "patch fragment", timestamp: DateTime.toEpochMillis(timestamp) },
        },
      })
    }
    expect(received).toHaveLength(2)
  }),
)

it.live("recovers missing event locations from persisted session placement for live and durable events", () =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const session = yield* seedSession()
    const received = yield* collect()
    const input = {
      sessionID: session.id,
      assistantMessageID: SessionMessage.ID.make("msg_bridge_unlocated"),
      timestamp,
    }
    const live = yield* events.publish(SessionEvent.Tool.Input.Delta, {
      ...input,
      callID: "call_bridge_unlocated",
      delta: "patch fragment",
    })
    const durable = yield* events.publish(SessionEvent.Text.Ended, {
      ...input,
      textID: "text_bridge_unlocated",
      text: "complete",
    })
    expect(live.location).toBeUndefined()
    expect(durable.location).toBeUndefined()
    expect(received).toHaveLength(3)
    expect(received.map((event) => event.payload.type)).toEqual([
      SessionEvent.Tool.Input.Delta.type,
      SessionEvent.Text.Ended.type,
      "sync",
    ])
    for (const event of received) {
      expect(event.directory).toBe(session.directory)
      expect(event.workspace).toBe(session.workspaceID)
    }
    expect(received[2]?.payload.syncEvent).toMatchObject({
      id: durable.id,
      aggregateID: session.id,
      data: { text: "complete", timestamp: DateTime.toEpochMillis(timestamp) },
    })
  }),
)

it.live("preserves forwarding of global events without session or location", () =>
  Effect.gen(function* () {
    const events = yield* EventV2Bridge.Service
    const received = yield* collect()
    const published = yield* events.publish(ServerEvent.Connected, {})
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      payload: { id: published.id, type: ServerEvent.Connected.type, properties: {} },
    })
    expect(received[0]?.directory).toBeUndefined()
    expect(received[0]?.workspace).toBeUndefined()
  }),
)

function seedSession() {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const directory = AbsolutePath.make(yield* tmpdirScoped())
    const projectID = Project.ID.make("prj_bridge_test")
    const id = SessionSchema.ID.make("ses_bridge_test")
    const workspaceID = WorkspaceV2.ID.make("wrk_bridge_test")
    yield* database.db.insert(ProjectTable).values({ id: projectID, worktree: directory, sandboxes: [] }).run()
    yield* database.db
      .insert(SessionTable)
      .values({
        id,
        project_id: projectID,
        workspace_id: workspaceID,
        directory,
        slug: "bridge-test",
        title: "Bridge test",
        version: "test",
        metadata: { forkTranscript: "x".repeat(260_000) },
      })
      .run()
    return { id, directory, workspaceID }
  })
}

function collect() {
  return Effect.gen(function* () {
    const received: GlobalEvent[] = []
    const listener = (event: GlobalEvent) => {
      received.push(event)
    }
    GlobalBus.on("event", listener)
    yield* Effect.addFinalizer(() => Effect.sync(() => GlobalBus.off("event", listener)))
    return received
  })
}
