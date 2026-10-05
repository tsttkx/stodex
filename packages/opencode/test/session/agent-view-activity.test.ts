import { expect } from "bun:test"
import path from "node:path"
import { existsSync } from "node:fs"
import { Database } from "bun:sqlite"
import { DateTime, Deferred, Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { BackgroundJob } from "@opencode-ai/core/background-job"
import { EventV2 } from "@opencode-ai/core/event"
import { Global } from "@opencode-ai/core/global"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { AgentHost } from "@opencode-ai/core/session/agent-host"
import { AgentView } from "@opencode-ai/core/session/agent-view"
import { SessionEvent } from "@opencode-ai/core/session/event"
import { SessionExecution } from "@opencode-ai/core/session/execution"
import { SessionMessage } from "@opencode-ai/core/session/message"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { Service, ExistingJobs, node, existingNode } from "@/background/job"
import { InstanceRef } from "@/effect/instance-ref"
import { disposeInstance } from "@/effect/instance-registry"
import { AgentViewActivity } from "@/session/agent-view-activity"
import { createCoordinatorExecution, bindCoordinatorSession } from "@/tool/coordinator-state"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([node, existingNode])))

it.instance(
  "Agent View keeps a completed root working for legacy Static jobs without replacing its Core registry",
  () =>
    Effect.gen(function* () {
      const fixture = yield* TestInstance
      const legacy = yield* Service
      const existing = yield* ExistingJobs
      const config = path.join(fixture.directory, "config")
      yield* Effect.promise(() =>
        Bun.write(
          path.join(config, "stodex.json"),
          JSON.stringify({ autoMemoryEnabled: false, autoDreamEnabled: false }),
        ),
      )
      yield* Effect.gen(function* () {
        const sessions = yield* SessionV2.Service
        const events = yield* EventV2.Service
        const view = yield* AgentView.Service
        const coreJobs = yield* BackgroundJob.Service
        const root = yield* sessions.create({
          location: { directory: AbsolutePath.make(fixture.directory) },
          metadata: {
            agentView: { background: true, sourceDirectory: fixture.directory, createdAt: 1, pinned: false },
          },
        })
        const child = yield* sessions.create({
          location: root.location,
          parentID: root.id,
          metadata: { staticWorkflow: { status: "running" } },
        })
        const assistantMessageID = SessionMessage.ID.create()
        yield* events.publish(SessionEvent.Step.Started, {
          sessionID: root.id,
          assistantMessageID,
          agent: "general",
          model: { providerID: ProviderV2.ID.make("controlled"), id: ModelV2.ID.make("no-model-called") },
          timestamp: yield* DateTime.now,
        })
        yield* events.publish(SessionEvent.Step.Ended, {
          sessionID: root.id,
          assistantMessageID,
          finish: "stop",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          timestamp: yield* DateTime.now,
        })
        expect((yield* view.status(root.id)).status).toBe("completed")
        const execution = createCoordinatorExecution({ project_directory: fixture.directory, session_id: root.id, mode: "new" })
        const database = new Database(path.join(fixture.directory, ".stodex/local/coordinator.sqlite"))
        try {
          database.query("UPDATE coordinator_execution SET status='paused' WHERE id=?").run(execution.id)
          const release = yield* Deferred.make<void>()
          const job = yield* legacy.start({
            type: "agent",
            metadata: { sessionId: child.id, parentSessionId: root.id, coordinator_execution: execution.id },
            run: Deferred.await(release).pipe(Effect.as("planned")),
          })
          expect(yield* coreJobs.list()).toEqual([])
          expect((yield* view.status(root.id)).status).toBe("working")
          expect((yield* view.list()).find((item) => item.sessionID === root.id)?.status).toBe("idle")
          expect((yield* view.peek(root.id)).info.preview).toContain("Static Workflow is paused")
          yield* Deferred.succeed(release, undefined)
          expect((yield* legacy.wait({ id: job.id })).info?.status).toBe("completed")
          expect((yield* view.status(root.id)).status).toBe("idle")
          database.query("UPDATE coordinator_execution SET status='active' WHERE id=?").run(execution.id)
          expect((yield* view.status(root.id)).status).toBe("working")
          database.query("UPDATE coordinator_execution SET status='completed' WHERE id=?").run(execution.id)
          expect((yield* view.status(root.id)).status).toBe("completed")
        } finally {
          database.close()
        }
      }).pipe(
        Effect.provide(
          AppNodeBuilder.build(LayerNode.group([AgentView.node, SessionV2.node, EventV2.node, BackgroundJob.node]), [
            [Global.node, Global.layerWith({ config, data: path.join(fixture.directory, "data") })],
            [AgentHost.node, Layer.mock(AgentHost.Service, { list: () => Effect.succeed([]) })],
            [SessionExecution.node, SessionExecution.noopLayer],
            [AgentView.activityNode, AgentViewActivity.node(existing)],
          ]),
        ),
      )
    }),
  30_000,
)

it.effect("Agent View reads empty legacy registries without requiring or creating an Instance", () =>
  Effect.gen(function* () {
    const existing = yield* ExistingJobs
    expect(yield* existing.list()).toEqual([])
    expect(yield* existing.list()).toEqual([])
  }),
)

it.instance("existing job snapshots share multiple Instance registries and drop disposed scopes", () =>
  Effect.gen(function* () {
    const context = yield* InstanceRef
    if (!context) return yield* Effect.die("Test Instance was not provided")
    const jobs = yield* Service
    const existing = yield* ExistingJobs
    const first = yield* jobs.start({ type: "agent", run: Effect.never })
    const secondDirectory = path.join(context.directory, "isolated-child")
    const second = yield* jobs
      .start({ type: "agent", run: Effect.never })
      .pipe(Effect.provideService(InstanceRef, { ...context, directory: secondDirectory }))
    expect((yield* existing.list()).map((job) => job.id).sort()).toEqual([first.id, second.id].sort())
    yield* Effect.promise(() => disposeInstance(secondDirectory))
    expect((yield* existing.list()).map((job) => job.id)).toEqual([first.id])
    expect((yield* jobs.get(first.id))?.status).toBe("running")
    expect(existsSync(secondDirectory)).toBe(false)
    yield* jobs.cancel(first.id)
  }),
)

it.instance(
  "Agent View observes actual legacy planning jobs while paused and isolates other sessions and offline reads",
  () =>
    Effect.gen(function* () {
      const fixture = yield* TestInstance
      const jobs = yield* Service
      const existing = yield* ExistingJobs
      const sessionID = SessionSchema.ID.create()
      const childID = SessionSchema.ID.create()
      const unrelated = SessionSchema.ID.create()
      const execution = createCoordinatorExecution({
        project_directory: fixture.directory,
        session_id: sessionID,
        mode: "new",
        label: "planning-test",
      })
      const database = new Database(path.join(fixture.directory, ".stodex/local/coordinator.sqlite"))
      database.query("UPDATE coordinator_execution SET status = 'paused' WHERE id = ?").run(execution.id)
      database.close()
      const release = yield* Deferred.make<void>()
      const job = yield* jobs.start({
        type: "agent",
        metadata: {
          parentSessionId: childID,
          sessionId: SessionSchema.ID.create(),
          coordinator_execution: execution.id,
        },
        run: Deferred.await(release).pipe(Effect.as("finished")),
      })
      yield* Effect.gen(function* () {
        const activity = yield* AgentView.Activity
        const input = {
          sessionID,
          directory: fixture.directory,
          connected: true,
          descendants: new Set([sessionID, childID]),
        }
        expect(yield* activity.read(input)).toEqual({ status: "working", preview: "Static Workflow is running" })
        expect(
          yield* activity.read({ ...input, sessionID: unrelated, descendants: new Set([unrelated]) }),
        ).toBeUndefined()
        expect(yield* activity.read({ ...input, connected: false })).toEqual({
          status: "idle",
          preview: "Static Workflow is paused; its host is unavailable",
        })
        expect(yield* activity.read({ ...input, descendants: undefined })).toEqual({
          status: "idle",
          preview: "Static Workflow is paused",
        })
        yield* Deferred.succeed(release, undefined)
        expect((yield* jobs.wait({ id: job.id })).info?.status).toBe("completed")
        expect(yield* activity.read(input)).toEqual({ status: "idle", preview: "Static Workflow is paused" })
      }).pipe(Effect.provide(LayerNode.compile(AgentViewActivity.node(existing))))
    }),
)

it.instance(
  "Agent View keeps unfinished executions visible between jobs without migrating or crossing session ownership",
  () =>
    Effect.gen(function* () {
      const fixture = yield* TestInstance
      const existing = yield* ExistingJobs
      const sessionID = SessionSchema.ID.create()
      const attached = SessionSchema.ID.create()
      const unrelated = SessionSchema.ID.create()
      const execution = createCoordinatorExecution({ project_directory: fixture.directory, session_id: sessionID, mode: "new" })
      bindCoordinatorSession(execution, attached)
      const database = new Database(path.join(fixture.directory, ".stodex/local/coordinator.sqlite"))
      try {
        yield* Effect.gen(function* () {
          const activity = yield* AgentView.Activity
          const input = { sessionID, directory: fixture.directory, connected: true, descendants: new Set([sessionID]) }
          const sequences = database.query("SELECT * FROM sqlite_sequence ORDER BY name").all()
          for (const status of ["active", "pausing", "cancelling"]) {
            database.query("UPDATE coordinator_execution SET status = ? WHERE id = ?").run(status, execution.id)
            expect((yield* activity.read(input))?.status).toBe("working")
            expect(
              (yield* activity.read({ ...input, sessionID: attached, descendants: new Set([attached]) }))?.status,
            ).toBe("working")
            expect((yield* activity.read({ ...input, connected: false }))?.status).toBe("idle")
            expect(yield* activity.read({ ...input, sessionID: unrelated })).toBeUndefined()
          }
          for (const status of ["completed", "cancelled"]) {
            database.query("UPDATE coordinator_execution SET status = ? WHERE id = ?").run(status, execution.id)
            expect(yield* activity.read(input)).toBeUndefined()
          }
          expect(database.query("SELECT * FROM sqlite_sequence ORDER BY name").all()).toEqual(sequences)
          // Older databases can have current bindings before history backfill has run.
          database.exec("DROP TABLE coordinator_session_execution_history")
          database.query("UPDATE coordinator_execution SET status = 'paused' WHERE id = ?").run(execution.id)
          expect((yield* activity.read({ ...input, sessionID: attached }))?.status).toBe("idle")
          expect(
            database.query("SELECT name FROM sqlite_master WHERE name='coordinator_session_execution_history'").get(),
          ).toBeNull()
        }).pipe(Effect.provide(LayerNode.compile(AgentViewActivity.node(existing))))
      } finally {
        database.close()
      }
    }),
)

it.instance("Agent View does not create missing coordinator databases or hide corrupt storage behind completed", () =>
  Effect.gen(function* () {
    const fixture = yield* TestInstance
    const existing = yield* ExistingJobs
    const filename = path.join(fixture.directory, ".stodex/local/coordinator.sqlite")
    yield* Effect.gen(function* () {
      const activity = yield* AgentView.Activity
      const input = { sessionID: SessionSchema.ID.create(), directory: fixture.directory, connected: true }
      expect(yield* activity.read(input)).toBeUndefined()
      expect(existsSync(filename)).toBe(false)
      yield* Effect.promise(() => Bun.write(filename, "INVALID_SQLITE"))
      const failure = yield* activity.read(input).pipe(Effect.flip)
      expect(failure.message).toContain(input.sessionID)
      expect(failure.message).toContain("file is not a database")
    }).pipe(Effect.provide(LayerNode.compile(AgentViewActivity.node(existing))))
  }),
)

it.instance("Agent View retries temporary SQLite locks without blocking other host work or changing durable status", () =>
  Effect.gen(function* () {
    const fixture = yield* TestInstance
    const existing = yield* ExistingJobs
    const sessionID = SessionSchema.ID.create()
    const execution = createCoordinatorExecution({ project_directory: fixture.directory, session_id: sessionID, mode: "new" })
    const database = new Database(path.join(fixture.directory, ".stodex/local/coordinator.sqlite"))
    database.exec("PRAGMA journal_mode=DELETE")
    database.exec("BEGIN EXCLUSIVE")
    database.query("UPDATE coordinator_execution SET status='paused' WHERE id=?").run(execution.id)
    const released = { value: false }
    try {
      yield* Effect.gen(function* () {
        const activity = yield* AgentView.Activity
        const timer = setTimeout(() => {
          database.exec("COMMIT")
          released.value = true
        }, 50)
        try {
          expect(yield* activity.read({ sessionID, directory: fixture.directory, connected: false })).toEqual({
            status: "idle", preview: "Static Workflow is paused; its host is unavailable",
          })
        } finally {
          clearTimeout(timer)
        }
        expect(released.value).toBe(true)
        expect(database.query("SELECT status FROM coordinator_execution WHERE id=?").get(execution.id)).toEqual({ status: "paused" })
        database.exec("BEGIN EXCLUSIVE")
        const failure = yield* activity.read({ sessionID, directory: fixture.directory, connected: false }).pipe(Effect.flip)
        expect(failure.message).toContain(sessionID)
        expect(failure.message).toContain("database is locked")
        database.exec("ROLLBACK")
        expect((yield* activity.read({ sessionID, directory: fixture.directory, connected: false }))?.status).toBe("idle")
      }).pipe(Effect.provide(LayerNode.compile(AgentViewActivity.node(existing))))
    } finally {
      if (database.inTransaction) database.exec("ROLLBACK")
      database.close()
    }
  }),
)
