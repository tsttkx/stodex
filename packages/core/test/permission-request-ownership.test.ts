import { expect } from "bun:test"
import { Cause, Deferred, Effect, Exit, Fiber } from "effect"
import { AgentV2 } from "@opencode-ai/core/agent"
import { Database } from "@opencode-ai/core/database/database"
import { Config } from "@opencode-ai/core/config"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventV2 } from "@opencode-ai/core/event"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Location } from "@opencode-ai/core/location"
import { LocationMutation } from "@opencode-ai/core/location-mutation"
import { PermissionV2 } from "@opencode-ai/core/permission"
import { PermissionSaved } from "@opencode-ai/core/permission/saved"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionV2 } from "@opencode-ai/core/session"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionStore } from "@opencode-ai/core/session/store"
import { tempLocationLayer } from "./fixture/location"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      FSUtil.node,
      Global.node,
      Config.node,
      EventV2.node,
      SessionStore.node,
      PermissionSaved.node,
      AgentV2.node,
      Location.node,
      LocationMutation.node,
      PermissionV2.node,
    ]),
    [[Location.node, tempLocationLayer]],
  ),
)

const prepare = Effect.gen(function* () {
  const database = yield* Database.Service
  yield* database.db
    .insert(ProjectTable)
    .values({
      id: Project.ID.global,
      worktree: AbsolutePath.make("/project"),
      sandboxes: [],
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* database.db
    .insert(SessionTable)
    .values({
      id: SessionV2.ID.make("ses_ownership"),
      project_id: Project.ID.global,
      slug: "ownership",
      directory: "/project",
      title: "ownership",
      version: "test",
      agent: "test",
    })
    .run()
    .pipe(Effect.orDie)
  const agents = yield* AgentV2.Service
  yield* agents.transform((editor) =>
    editor.update(AgentV2.ID.make("test"), (agent) => {
      agent.permissions = []
    }),
  )
  return {
    id: PermissionV2.ID.create("per_ownership"),
    sessionID: SessionV2.ID.make("ses_ownership"),
    action: "read",
    resources: ["src/original.ts"],
    save: ["src/*"],
  }
})

it.live("V2 withdrawal cleanup retains a replacement request with the same ID", () =>
  Effect.gen(function* () {
    const input = yield* prepare
    const permission = yield* PermissionV2.Service
    const events = yield* EventV2.Service
    const asked = yield* Deferred.make<void>()
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const unsubscribe = yield* events.listen((event) => {
      if (event.type === PermissionV2.Event.Asked.type) return Deferred.succeed(asked, undefined).pipe(Effect.asVoid)
      if (event.type === PermissionV2.Event.Replied.type)
        return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
      return Effect.void
    })
    yield* Effect.addFinalizer(() => unsubscribe)
    yield* Effect.gen(function* () {
      const original = yield* permission.assert(input).pipe(Effect.forkScoped)
      yield* Deferred.await(asked).pipe(Effect.timeout("2 seconds"))
      const interruption = yield* Fiber.interrupt(original).pipe(Effect.forkScoped)
      yield* Deferred.await(entered).pipe(Effect.timeout("2 seconds"))
      expect(yield* permission.ask({ ...input, resources: ["src/replacement.ts"] })).toMatchObject({ effect: "ask" })
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(interruption).pipe(Effect.timeout("2 seconds"))
      expect(yield* permission.get(input.id)).toMatchObject({ resources: ["src/replacement.ts"] })
      yield* permission.reply({ requestID: input.id, reply: "once" })
      expect(yield* permission.list()).toEqual([])
      const saved = yield* PermissionSaved.Service
      expect(yield* saved.list()).toEqual([])
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
  }),
)

it.live("V2 stale replies cannot save grants or remove a replacement request", () =>
  Effect.gen(function* () {
    const input = yield* prepare
    const permission = yield* PermissionV2.Service
    const events = yield* EventV2.Service
    const asked = yield* Deferred.make<void>()
    const entered = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const held = { first: true }
    const unsubscribe = yield* events.listen((event) => {
      if (event.type === PermissionV2.Event.Asked.type) return Deferred.succeed(asked, undefined).pipe(Effect.asVoid)
      if (event.type !== PermissionV2.Event.Replied.type || !held.first) return Effect.void
      held.first = false
      return Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
    })
    yield* Effect.addFinalizer(() => unsubscribe)
    yield* Effect.gen(function* () {
      const original = yield* permission.assert(input).pipe(Effect.forkScoped)
      yield* Deferred.await(asked).pipe(Effect.timeout("2 seconds"))
      const replying = yield* permission
        .reply({ requestID: input.id, reply: "always" })
        .pipe(Effect.exit, Effect.forkScoped)
      yield* Deferred.await(entered).pipe(Effect.timeout("2 seconds"))
      yield* Fiber.interrupt(original)
      expect(yield* permission.ask({ ...input, resources: ["src/replacement.ts"] })).toMatchObject({ effect: "ask" })
      yield* Deferred.succeed(release, undefined)
      const exit = yield* Fiber.join(replying).pipe(Effect.timeout("2 seconds"))
      const saved = yield* PermissionSaved.Service
      expect(yield* saved.list()).toEqual([])
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(PermissionV2.NotFoundError)
      expect(yield* permission.get(input.id)).toMatchObject({ resources: ["src/replacement.ts"] })
      yield* permission.reply({ requestID: input.id, reply: "once" })
      expect(yield* permission.list()).toEqual([])
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
  }),
)
